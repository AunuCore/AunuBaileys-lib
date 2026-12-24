// fix2138 (HB-676 addendum 257): viewStatus read a
// definitive record ack ({acknowledged:false} or a
// non-empty error) from the read-receipt port as handed
// off. It now refuses status-interactions/send-failed;
// void/plain/empty-error records stay lawful and a throwing
// field getter refuses structured. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const INPUT = { id: 'STATUS1', author: '628111@s.whatsapp.net', timestampSeconds: 1700000000 }

const throwingAck = () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	return ack
}

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['error-object', { error: { code: 'x' } }],
	['throwing-acknowledged-getter', throwingAck()]
]) {
	test(`fix2138: a sendNode ack of ${label} refuses send-failed`, async () => {
		const interactor = makeUserStatusInteractor({ sendNode: async () => ack })
		await assert.rejects(interactor.viewStatus(INPUT), (err) => err.code === 'status-interactions/send-failed')
	})
}

test('fix2138 control: void, plain and empty-error sendNode acks still resolve the receipt', async () => {
	for (const ack of [undefined, {}, { id: 'M1' }, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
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
