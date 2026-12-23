// fix2016 (HB-676 addendum 221): viewStatus judged only a
// false/null sendNode ack — a primitive/array ack resolved
// the view receipt as handed off. Only a void or non-array
// object ack is lawful now. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const INPUT = { id: 'STATUS1', author: '628111@s.whatsapp.net', timestampSeconds: 1700000000 }
const label = (ack) => (Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`)

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2016: a sendNode ack of ${label(ack)} refuses send-failed`, async () => {
		const interactor = makeUserStatusInteractor({ sendNode: async () => ack })
		await assert.rejects(interactor.viewStatus(INPUT), (err) => err.code === 'status-interactions/send-failed')
	})
}

test('fix2016 control: void and object sendNode acks still resolve the receipt', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const sent = []
		const interactor = makeUserStatusInteractor({
			sendNode: (node) => {
				sent.push(node)
				return ack
			}
		})
		const node = await interactor.viewStatus(INPUT)
		assert.equal(node.tag, 'receipt')
		assert.deepEqual(sent, [node])
	}
})
