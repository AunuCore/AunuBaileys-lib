// fix2096 (HB-676 addendum 239): relay surfaces judged
// only primitive/array acks, so a record answering
// acknowledged:false or a non-empty error read as
// delivered/applied. It now refuses like false/null on
// the broadcast, view-once and keep arms. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { broadcastJidList, keepInChat, sendViewOnceText } from '../dist/esm/services/relay-extras.js'

const JIDS = ['111@broadcast', '222@broadcast']
const PEER = '628111@s.whatsapp.net'

const throwingAck = {}
Object.defineProperty(throwingAck, 'error', {
	get() {
		throw new Error('boom')
	}
})

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['throwing-error-getter', throwingAck]
]) {
	test(`fix2096: a broadcast ack of ${label} records failures, not deliveries`, async () => {
		const result = await broadcastJidList({ send: async () => ack }, JIDS, { text: 'halo' })
		assert.deepEqual(result.delivered, [])
		assert.equal(result.failures.length, 2)
		for (const failure of result.failures) {
			assert.equal(failure.code, 'service/broadcast-send-failed')
		}
	})

	test(`fix2096: a view-once ack of ${label} refuses sender-failed`, async () => {
		await assert.rejects(
			sendViewOnceText(async () => ack, PEER, 'halo'),
			(err) => err.code === 'service/sender-failed'
		)
	})

	test(`fix2096: a keep ack of ${label} refuses keep-in-chat-port-failed`, async () => {
		await assert.rejects(
			keepInChat({ setKept: async () => ack }, { chat: PEER, id: 'M1' }),
			(err) => err.code === 'service/keep-in-chat-port-failed'
		)
	})
}

test('fix2096 control: void, plain-object, acknowledged-true and empty-error acks stay lawful', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { error: '' }]) {
		const result = await broadcastJidList({ send: async () => ack }, JIDS, { text: 'halo' })
		assert.deepEqual(result.delivered, JIDS)
		assert.deepEqual(result.failures, [])
		const built = await sendViewOnceText(async () => ack, PEER, 'halo')
		assert.ok(built.protoBytes.length > 0)
		const kept = await keepInChat({ setKept: async () => ack }, { chat: PEER, id: 'M1' })
		assert.equal(kept.keep, true)
	}
})
