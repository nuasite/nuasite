/** A process of its own for the tests of the lock: takes it, writes down when it came in and went out, and ends. */
import { appendFileSync } from 'node:fs'
import { withLock } from '../../src/site/private-store.ts'

const [file = '', log = '', ms = '0'] = process.argv.slice(2)

await withLock(file, async () => {
	appendFileSync(log, 'in\n')
	await Bun.sleep(Number(ms))
	appendFileSync(log, 'out\n')
})
