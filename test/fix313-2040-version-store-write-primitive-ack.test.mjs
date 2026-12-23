// fix2040 (HB-1015 addendum 102): a primitive/array storage
// write ack read as persisted, clearing the pending floor so
// no repair ever retried. It is now a failed write like
// false/null; void/object acks stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2040: a write ack of ${String(ack)} leaves the floor pending for repair`, async () => {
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
		assert.equal(stored, undefined)
		refusing = false
		assert.deepEqual(await store.remembered(), [2, 3000, 1])
		assert.ok(writes >= 2, `the repair retried (writes=${writes})`)
		assert.ok(stored !== undefined)
	})
}

test('fix2040 control: void and object write acks persist without repair', async () => {
	for (const ack of [undefined, { id: 'x' }]) {
		let stored
		let writes = 0
		const storage = {
			read: async () => stored,
			write: async (text) => {
				writes += 1
				stored = text
				return ack
			}
		}
		const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 1] })
		assert.deepEqual(await store.resolve(), [2, 3000, 1])
		assert.equal(writes, 1)
		assert.deepEqual(await store.remembered(), [2, 3000, 1])
		assert.equal(writes, 1, 'no repair after a landed write')
	}
})
