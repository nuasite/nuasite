/**
 * How long a mutation may hold the lock before it counts as abandoned: a request that the runtime cut off never
 * settles, and never releases it. As long as the per-file write lock of `@nuasite/cms` waits.
 */
const WAIT_MS = 60_000

interface Hold {
	released: Promise<void>
	since: number
}

/** A lock for one holder at a time. A holder that keeps it past the bound loses it. */
export class BoundedLock {
	private held: Hold | undefined
	private readonly waitMs: number

	constructor(waitMs = WAIT_MS) {
		this.waitMs = waitMs
	}

	/**
	 * Waits for the lock and returns its release. `null` when its holder kept it past the bound: the lock is then
	 * free for the next caller, and this one should give up, since the holder may still be about to write.
	 */
	async acquire(): Promise<(() => void) | null> {
		for (let held = this.held; held; held = this.held) {
			if (await settlesWithin(held.released, held.since + this.waitMs - performance.now())) continue
			if (this.held === held) this.held = undefined
			return null
		}
		let settle!: () => void
		const hold: Hold = {
			released: new Promise<void>(resolve => {
				settle = resolve
			}),
			since: performance.now(),
		}
		this.held = hold
		return () => {
			// A lock taken away as abandoned may be another holder's by now.
			if (this.held === hold) this.held = undefined
			settle()
		}
	}
}

/** Whether `promise` settles within `ms`; the timer is cleared as soon as it does. */
async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
	if (ms <= 0) return false
	let timer: ReturnType<typeof setTimeout> | undefined
	const timedOut = new Promise<false>(resolve => {
		timer = setTimeout(() => resolve(false), ms)
	})
	try {
		return await Promise.race([promise.then(() => true), timedOut])
	} finally {
		clearTimeout(timer)
	}
}
