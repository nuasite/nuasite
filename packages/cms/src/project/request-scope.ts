import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * One request a host serves. Some runtimes (workerd) bind pending I/O to the request that started it
 * and drop it when that request is cut off, so work another request left behind may never settle.
 */
type RequestScope = object

const current = new AsyncLocalStorage<RequestScope>()

/** Runs `run` as one request: work in flight it starts is joined only by code of the same request. */
export function runInRequestScope<T>(run: () => T): T {
	return current.run({}, run)
}

/**
 * Work in flight by key, so concurrent callers share one run. Inside {@link runInRequestScope}, a caller
 * joins only the work its own request started, and starts its own otherwise; outside any request (the
 * Astro dev server), every caller joins. What the work leaves behind once settled is shared either way.
 */
export class InFlight<K, V> {
	private readonly unscoped = new Map<K, Promise<V>>()
	private readonly byRequest = new WeakMap<RequestScope, Map<K, Promise<V>>>()

	/** The work of `key` the current request has in flight, or `start()`, recorded until it settles. */
	join(key: K, start: () => Promise<V>): Promise<V> {
		const pending = this.pending()
		const inFlight = pending.get(key)
		if (inFlight) return inFlight
		const work = start()
		pending.set(key, work)
		const forget = () => {
			if (pending.get(key) === work) pending.delete(key)
		}
		work.then(forget, forget)
		return work
	}

	private pending(): Map<K, Promise<V>> {
		const request = current.getStore()
		if (request === undefined) return this.unscoped
		let pending = this.byRequest.get(request)
		if (pending === undefined) {
			pending = new Map()
			this.byRequest.set(request, pending)
		}
		return pending
	}
}

/** The request the code running now serves, if a host entered one. */
export function currentRequestScope(): RequestScope | undefined {
	return current.getStore()
}
