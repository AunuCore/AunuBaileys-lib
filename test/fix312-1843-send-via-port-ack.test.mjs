// fix1843 (HB-676 addendum 166): sendViaPort returned the
// sender ack unjudged, so every surface riding it
// (broadcast-list distribution and send, retry, location
// card, view-once, sticker reaction) treated a false/null
// "not sent" verdict as landed. The ack is judged in the
// helper: false/null is service/sender-failed like a throw;
// void/object acks stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastListRelay, sendViewOnceText } from '../dist/esm/services/relay-extras.js'

const LIST = '123456@broadcast'
const DEVICES = ['628111@s.whatsapp.net']

for (const ack of [false, null]) {
	test(`fix1843: a distributeSenderKey ack of ${String(ack)} records a distribution failure`, async () => {
		const sender = {
			distributeSenderKey: async () => ack,
			sendSenderKey: async () => {},
			retryToDevice: async () => {}
		}
		const result = await new BroadcastListRelay(sender).relay(LIST, DEVICES, { text: 'halo' })
		assert.deepEqual(result.distributedTo, [])
		assert.equal(result.failures.length, 1)
		assert.equal(result.failures[0].code, 'service/sender-failed')
	})

	test(`fix1843: a sendSenderKey ack of ${String(ack)} refuses sender-failed`, async () => {
		const sender = {
			sendSenderKey: async () => ack,
			retryToDevice: async () => {}
		}
		await assert.rejects(
			new BroadcastListRelay(sender).relay(LIST, DEVICES, { text: 'halo' }),
			(err) => err.code === 'service/sender-failed'
		)
	})

	test(`fix1843: a view-once sender ack of ${String(ack)} refuses sender-failed`, async () => {
		await assert.rejects(
			sendViewOnceText(async () => ack, '628111@s.whatsapp.net', 'halo'),
			(err) => err.code === 'service/sender-failed'
		)
	})
}

test('fix1843 control: void acks distribute and send as before', async () => {
	const sender = {
		distributeSenderKey: async () => {},
		sendSenderKey: async () => ({ id: 'x' }),
		retryToDevice: async () => {}
	}
	const result = await new BroadcastListRelay(sender).relay(LIST, DEVICES, { text: 'halo' })
	assert.deepEqual(result.distributedTo, DEVICES)
	assert.deepEqual(result.failures, [])
	const built = await sendViewOnceText(async () => {}, '628111@s.whatsapp.net', 'halo')
	assert.ok(built.protoBytes.length > 0)
})
