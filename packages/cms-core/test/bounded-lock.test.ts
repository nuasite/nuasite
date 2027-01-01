import { describe, expect, test } from 'bun:test'
import { BoundedLock } from '../src/handlers/bounded-lock.ts'

describe('a bounded lock', () => {
	test('has one holder at a time', async () => {
		const lock = new BoundedLock()
		const order: string[] = []
		await Promise.all(['a', 'b', 'c'].map(async name => {
			const release = await lock.acquire()
			order.push(`${name} in`)
			await Bun.sleep(1)
			order.push(`${name} out`)
			release!()
		}))
		expect(order).toEqual(['a in', 'a out', 'b in', 'b out', 'c in', 'c out'])
	})

	test('is taken from a holder that never releases it: who waited gives up, the next one gets it', async () => {
		const lock = new BoundedLock(20)
		const abandoned = await lock.acquire()
		expect(await lock.acquire()).toBeNull()
		const release = await lock.acquire()
		expect(release).not.toBeNull()
		// The holder that lost it does not release it for the one that has it now.
		abandoned!()
		expect(await lock.acquire()).toBeNull()
	})
})
