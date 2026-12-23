// fix1842 (HB-676 addendum 165): the broadcast relay pushed
// every non-throwing recipient into `delivered`, so a sender
// answering false/null (its definitive "not sent" verdict)
// read as delivered and the host never retried. A false/null
// ack is now a certain per-recipient failure
// (service/broadcast-send-failed, no mayStillDeliver);
// void/object acks stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { broadcastJidList } from '../dist/esm/services/relay-extras.js'

const JIDS = ['111@broadcast', '222@broadcast']

for (const ack of [false, null]) {
	test(`fix1842: a sender ack of ${String(ack)} records failures, not deliveries`, async () => {
		const result = await broadcastJidList({ send: async () => ack }, JIDS, { text: 'halo' })
		assert.deepEqual(result.delivered, [])
		assert.equal(result.failures.length, 2)
		for (const failure of result.failures) {
			assert.equal(failure.code, 'service/broadcast-send-failed')
			assert.equal(failure.mayStillDeliver, undefined, 'a refused send is a certain failure')
		}
	})
}

test('fix1842: a synchronous false ack under a send timeout also fails', async () => {
	const result = await broadcastJidList({ send: () => false }, JIDS, { text: 'halo' }, { sendTimeoutMs: 1000 })
	assert.deepEqual(result.delivered, [])
	assert.equal(result.failures.length, 2)
})

test('fix1842 control: void and object acks still deliver', async () => {
	const voidResult = await broadcastJidList({ send: async () => {} }, JIDS, { text: 'halo' })
	assert.deepEqual(voidResult.delivered, JIDS)
	assert.deepEqual(voidResult.failures, [])
	const objectResult = await broadcastJidList({ send: async () => ({ id: 'x' }) }, JIDS, { text: 'halo' })
	assert.deepEqual(objectResult.delivered, JIDS)
})
