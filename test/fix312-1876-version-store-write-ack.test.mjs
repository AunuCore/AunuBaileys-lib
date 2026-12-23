// fix1876 (HB-1015 addendum 60): VersionStore treated a
// settled storage write as persisted without judging its
// ack — a false/null "not written" answer recorded a
// durable commit and cleared the pending floor, so
// remembered() never retried the repair and a restart lost
// the handed-out floor. It is now a failed best-effort
// write, like a throw. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

for (const ack of [false, null]) {
	test(`fix1876: a write ack of ${String(ack)} leaves the floor pending for repair`, async () => {
		let stored
		let writes = 0
		let refusing = true
		const storage = {
			read: async () => stored,
			write: async (text) => {
				writes += 1
				if (refusing) return ack
				stored = text
				return undefined
			}
		}
		const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 1] })
		assert.deepEqual(await store.resolve(), [2, 3000, 1])
		assert.equal(writes, 1)
		assert.equal(stored, undefined, 'nothing persisted behind the refused ack')

		// Storage recovers: remembered() retries the repair
		// because the floor stayed pending.
		refusing = false
		assert.deepEqual(await store.remembered(), [2, 3000, 1])
		assert.ok(writes >= 2, `the repair retried (writes=${writes})`)
		assert.ok(stored !== undefined, 'the floor persisted on retry')
	})
}

test('fix1876 control: a void write ack persists without repair', async () => {
	let stored
	let writes = 0
	const storage = {
		read: async () => stored,
		write: async (text) => {
			writes += 1
			stored = text
		}
	}
	const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 1] })
	assert.deepEqual(await store.resolve(), [2, 3000, 1])
	assert.equal(writes, 1)
	assert.deepEqual(await store.remembered(), [2, 3000, 1])
	assert.equal(writes, 1, 'no repair needed after a landed write')
})
