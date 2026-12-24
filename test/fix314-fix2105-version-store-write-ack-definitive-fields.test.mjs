// fix2105 (HB-1015 addendum 107): a storage write result
// record carrying acknowledged:false or a non-empty error
// field read as a durable commit, clearing floorPending so
// no repair ever retried. It now leaves the floor pending
// like false/null; lawful record acks stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

const DEFINITIVE = [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'read-only' }]
]

for (const [label, ack] of DEFINITIVE) {
	test(`fix2105: a write ${label} record leaves the floor pending for repair`, async () => {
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
		const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 999] })
		assert.deepEqual(await store.resolve(), [2, 3000, 999])
		assert.equal(writes, 1)
		assert.equal(stored, undefined)
		refusing = false
		assert.deepEqual(await store.remembered(), [2, 3000, 999])
		assert.ok(writes >= 2, `the repair retried (writes=${writes})`)
		assert.ok(stored !== undefined)
	})
}

test('fix2105 control: lawful write record acks persist without repair', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { acknowledged: true, error: null }, { error: '' }, Object.defineProperty({}, 'error', { get() { throw new Error('boom') } })]) {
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
		const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 999] })
		assert.deepEqual(await store.resolve(), [2, 3000, 999])
		assert.equal(writes, 1)
		assert.deepEqual(await store.remembered(), [2, 3000, 999])
		assert.equal(writes, 1, 'no repair after a landed write')
	}
})
