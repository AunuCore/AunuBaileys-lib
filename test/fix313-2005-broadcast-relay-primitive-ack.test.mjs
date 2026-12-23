// fix2005 (HB-676 addendum 216): a primitive/array per-
// recipient ack was recorded delivered. It now records a
// certain failure; void/object acks stay lawful.

import assert from 'node:assert/strict'
import test from 'node:test'

import { broadcastJidList } from '../dist/esm/services/relay-extras.js'

const JIDS = ['111@broadcast', '222@broadcast']

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2005: a sender ack of ${String(ack)} records failures, not deliveries`, async () => {
		const result = await broadcastJidList({ send: async () => ack }, JIDS, { text: 'halo' })
		assert.deepEqual(result.delivered, [])
		assert.equal(result.failures.length, 2)
		for (const failure of result.failures) {
			assert.equal(failure.code, 'service/broadcast-send-failed')
			assert.equal(failure.mayStillDeliver, undefined)
		}
	})
}

test('fix2005 control: void and object acks still deliver', async () => {
	for (const ack of [undefined, { id: 'x' }]) {
		const result = await broadcastJidList({ send: async () => ack }, JIDS, { text: 'halo' })
		assert.deepEqual(result.delivered, JIDS)
		assert.deepEqual(result.failures, [])
	}
})
