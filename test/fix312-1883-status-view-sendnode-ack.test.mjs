// fix1883 (HB-676 addendum 176): viewStatus discarded the
// sendNode ack, so a port answering false/null (its
// definitive "not sent" verdict) resolved the view receipt
// as handed off. A false/null ack now takes the throw path
// (status-interactions/send-failed); a void ack stays
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const INPUT = { id: 'STATUS1', author: '628111@s.whatsapp.net', timestampSeconds: 1700000000 }

for (const ack of [false, null]) {
	test(`fix1883: a sendNode ack of ${String(ack)} refuses send-failed`, async () => {
		const interactor = makeUserStatusInteractor({ sendNode: async () => ack })
		await assert.rejects(interactor.viewStatus(INPUT), (err) => err.code === 'status-interactions/send-failed')
	})
}

test('fix1883 control: a void sendNode ack still resolves the receipt', async () => {
	const sent = []
	const interactor = makeUserStatusInteractor({
		sendNode: (node) => {
			sent.push(node)
		}
	})
	const node = await interactor.viewStatus(INPUT)
	assert.equal(node.tag, 'receipt')
	assert.deepEqual(sent, [node])
})
