// fix327-c6-relay-device-gate.test.mjs — batch 3.0.27
// cluster C6-send items 46 (HB-858 add. 20), 48 (HB-914
// add. 18), 96 (HB-1018 add. 112), 98 (HB-982 add. 163).
//
// Item 46: the relay-extras copy of the send path's digit
// chat binding never took HB-858 addendum 19 — a device
// suffix past the keyable 0..255 range, and any device
// suffix on a group address, passed the relay gate while
// the send path refuses both.
// Item 48: the sticker-reaction key-chat comparison folded
// device and leading zeros but not the hosted spelling
// class, so a reaction naming its own chat under the
// hosted/plain twin was refused as a mismatch.
// Item 96: the location button card's buttonId and display
// texts took only trim-empty + lone-surrogate checks —
// whitespace/bidi/control spellings the builder surfaces
// refuse rode out verbatim.
// Item 98: the broadcast-list retry copied protoBytes of
// any size; bytes past the tree's own message proto cap
// cannot be a build of this tree and must refuse before
// the copy.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
	BroadcastListRelay,
	buildLocationButtonCard,
	sendStickerReaction,
	validateBroadcastListDevices,
	validateKeepMessageKey
} from '../dist/esm/services/relay-extras.js'

const codeOf = (err) => (err !== null && typeof err === 'object' ? err.code : undefined)

const reactionSender = () => {
	const sent = []
	return {
		sent,
		send: async (jid, content) => {
			sent.push({ jid, content })
		}
	}
}

test('HB-858 add.20: a device suffix past 255 refuses at the relay gate', async () => {
	const sender = reactionSender()
	await assert.rejects(
		sendStickerReaction(sender, '628222:256@s.whatsapp.net', { chat: '628222:256@s.whatsapp.net', id: 'STK1' }, '🔥'),
		(err) => codeOf(err) === 'service/invalid-request'
	)
	assert.equal(sender.sent.length, 0)
})

test('HB-858 add.20: a device suffix on a group address refuses at the relay gate', async () => {
	const sender = reactionSender()
	await assert.rejects(
		sendStickerReaction(sender, '120363001:5@g.us', { chat: '120363001:5@g.us', id: 'STK1' }, '🔥'),
		(err) => codeOf(err) === 'service/invalid-request'
	)
	assert.equal(sender.sent.length, 0)
})

test('HB-858 add.20: a newsletter device suffix past 255 refuses; keyable devices pass', async () => {
	const sender = reactionSender()
	await assert.rejects(
		sendStickerReaction(sender, '120363777:300@newsletter', { chat: '120363777:300@newsletter', id: 'STK1' }, '🔥'),
		(err) => codeOf(err) === 'service/invalid-request'
	)
	await sendStickerReaction(sender, '628222:255@s.whatsapp.net', { chat: '628222@s.whatsapp.net', id: 'STK1' }, '🔥')
	await sendStickerReaction(sender, '628222:05@s.whatsapp.net', { chat: '628222:5@s.whatsapp.net', id: 'STK1' }, '🔥')
	await sendStickerReaction(sender, '120363001@g.us', { chat: '120363001@g.us', id: 'STK1' }, '🔥')
	assert.equal(sender.sent.length, 3)
})

test('HB-858 add.20: keep keys and broadcast-list devices take the same device binding', () => {
	assert.throws(
		() => validateKeepMessageKey({ chat: '628222:256@s.whatsapp.net', id: 'K1' }),
		(err) => codeOf(err) === 'service/keep-in-chat-invalid-key'
	)
	assert.throws(
		() => validateKeepMessageKey({ chat: '120363001@g.us', id: 'K1', participant: '628222:999@s.whatsapp.net' }),
		(err) => codeOf(err) === 'service/keep-in-chat-invalid-key'
	)
	assert.throws(
		() => validateBroadcastListDevices(['628222:256@s.whatsapp.net']),
		(err) => codeOf(err) === 'service/broadcast-list-invalid-devices'
	)
	assert.deepEqual(validateBroadcastListDevices(['628222:255@s.whatsapp.net']), ['628222:255@s.whatsapp.net'])
	assert.equal(validateKeepMessageKey({ chat: '628222:12@s.whatsapp.net', id: 'K1' }).chat, '628222:12@s.whatsapp.net')
})

test('HB-914 add.18: a sticker reaction under the hosted twin of its chat is accepted', async () => {
	const sender = reactionSender()
	await sendStickerReaction(sender, '628222@hosted', { chat: '628222@s.whatsapp.net', id: 'STK1' }, '🔥')
	await sendStickerReaction(sender, '628222@s.whatsapp.net', { chat: '628222@hosted', id: 'STK1' }, '🔥')
	await sendStickerReaction(sender, '628222@hosted.lid', { chat: '628222@lid', id: 'STK1' }, '🔥')
	assert.equal(sender.sent.length, 3)
})

test('HB-914 add.18 control: a reaction naming another chat still mismatches', async () => {
	const sender = reactionSender()
	await assert.rejects(
		sendStickerReaction(sender, '628222@hosted', { chat: '628333@s.whatsapp.net', id: 'STK1' }, '🔥'),
		(err) => codeOf(err) === 'content/sticker-reaction-key-chat-mismatch'
	)
	await assert.rejects(
		sendStickerReaction(sender, '628222@lid', { chat: '628222@s.whatsapp.net', id: 'STK1' }, '🔥'),
		(err) => codeOf(err) === 'content/sticker-reaction-key-chat-mismatch'
	)
	assert.equal(sender.sent.length, 0)
})

test('HB-1018 add.112: location card buttonId refuses whitespace and bidi spellings', () => {
	assert.throws(
		() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8, name: 'Monas', buttonId: 'a b\u202ec' }),
		(err) => codeOf(err) === 'content/location-card-invalid-spec'
	)
	assert.throws(
		() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8, name: 'Monas', buttonId: 'a\tb' }),
		(err) => codeOf(err) === 'content/location-card-invalid-spec'
	)
})

test('HB-1018 add.112: location card display texts refuse control and bidi spellings', () => {
	assert.throws(
		() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8, name: 'Monas\u001b[31m' }),
		(err) => codeOf(err) === 'content/location-card-invalid-spec'
	)
	assert.throws(
		() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8, address: 'Jl. Merdeka\u0007' }),
		(err) => codeOf(err) === 'content/location-card-invalid-spec'
	)
	assert.throws(
		() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8, name: 'Monas', bodyText: 'tap\u202e here' }),
		(err) => codeOf(err) === 'content/location-card-missing-text' || codeOf(err) === 'content/location-card-invalid-spec'
	)
	assert.throws(
		() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8, name: 'Monas', footerText: 'foot\u200bnote' }),
		(err) => codeOf(err) === 'content/location-card-invalid-spec'
	)
})

test('HB-1018 add.112 control: an ordinary location card still builds', () => {
	const built = buildLocationButtonCard({
		latitude: -6.2,
		longitude: 106.8,
		name: 'Monas',
		address: 'Jl. Merdeka No. 1',
		buttonId: 'open-location'
	})
	assert.ok(built.cardBytes.length > 0)
	assert.ok(built.locationBytes.length > 0)
})

test('HB-982 add.163: a broadcast-list retry past the message proto cap refuses before the port', async () => {
	let received = -1
	const relay = new BroadcastListRelay({
		sendSenderKey: async () => {},
		retryToDevice: async (_listJid, _participant, protoBytes) => {
			received = protoBytes.length
		}
	})
	await assert.rejects(
		relay.retry('120363555@broadcast', '628222@s.whatsapp.net', new Uint8Array(5 * 1024 * 1024)),
		(err) => codeOf(err) === 'service/broadcast-list-invalid-retry'
	)
	assert.equal(received, -1, 'the oversize bytes never reached the port')
	await assert.rejects(
		relay.retry('120363555@broadcast', '628222@s.whatsapp.net', new Uint8Array(2_097_153)),
		(err) => codeOf(err) === 'service/broadcast-list-invalid-retry'
	)
	assert.equal(received, -1)
})

test('HB-982 add.163 control: a retry at or under the cap still delivers', async () => {
	let received = -1
	const relay = new BroadcastListRelay({
		sendSenderKey: async () => {},
		retryToDevice: async (_listJid, _participant, protoBytes) => {
			received = protoBytes.length
		}
	})
	await relay.retry('120363555@broadcast', '628222@s.whatsapp.net', new Uint8Array([1, 2, 3]))
	assert.equal(received, 3)
	await relay.retry('120363555@broadcast', '628222@s.whatsapp.net', new Uint8Array(2_097_152))
	assert.equal(received, 2_097_152)
})
