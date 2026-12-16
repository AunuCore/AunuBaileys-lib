// fix308-c1-services.test.mjs — Batch C1 regression tests for
// release 3.0.8 (presence / photo-reactions / notifications):
// - HB-867: presenceSubscribe had no jid guard at all and the
//   sendPresenceUpdate chatstate guard caught only falsy values —
//   a truthy non-string jid lost its `to` attribute in the encoder
//   and the untargeted stanza departed while the call resolved.
// - HB-868: PhotoReactions.prepare let upload/converter port
//   rejections escape as raw Errors with no code (a malformed
//   upload RESULT was already guarded, and buildSticker wraps its
//   upload rejection as 'service/sticker-upload-failed').
// - HB-869: sendStickerReaction(opts = null) threw a raw TypeError
//   reading 'count' — the {} default covers only undefined.
// - HB-874: three notification parse sites collapsed garbage
//   numbers to a fabricated 0 through sanitizeInt (ephemeral
//   "off", view count 0, spurious onPreKeyCountLow(0)).
// - HB-875: parseDevicesNotification trusted the first child's
//   tag as the change action — an <error> child carrying <device>
//   elements fired onDevicesUpdate with action 'error'.
//
// Fully offline, against fake SessionPorts / plain port functions.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'
const PEER = '628111@s.whatsapp.net'

// ---- HB-867: presence jid guards ------------------------------------------------

test('HB-867: presenceSubscribe refuses non-string and empty jids before anything is sent', async () => {
	const port = new FakePort()
	const presence = new PresenceService(port, new TypedBus())
	for (const bad of [42, '', null, undefined, {}, true]) {
		await assert.rejects(() => presence.presenceSubscribe(bad), isInvalidRequest, `jid ${String(bad)} must be refused`)
	}

	assert.equal(port.sent.length, 0, 'no subscribe stanza departed for a refused jid')
	// Control: a valid jid subscribes exactly as before.
	await presence.presenceSubscribe(PEER)
	assert.deepEqual(port.sent, [{ tag: 'presence', attrs: { to: PEER, type: 'subscribe' } }])
})

test('HB-867: sendPresenceUpdate chatstate refuses a non-string jid instead of sending an untargeted stanza', async () => {
	const port = new FakePort()
	const presence = new PresenceService(port, new TypedBus())
	await assert.rejects(() => presence.sendPresenceUpdate('composing', 42), isInvalidRequest)
	await assert.rejects(() => presence.sendPresenceUpdate('recording', {}), isInvalidRequest)
	await assert.rejects(() => presence.sendPresenceUpdate('paused', ''), isInvalidRequest)
	assert.equal(port.sent.length, 0, 'no chatstate departed for a refused jid')
	// Control: a valid jid sends the targeted chatstate as before.
	await presence.sendPresenceUpdate('composing', PEER)
	assert.equal(port.sent.length, 1)
	assert.equal(port.sent[0].tag, 'chatstate')
	assert.equal(port.sent[0].attrs.to, PEER)
})

// ---- HB-868 / HB-869: photo reactions -------------------------------------------

// HB-1037 addendum 2 fixture amendment: a real VP8L container
// (a bare RIFF/WEBP header is no longer a webp sticker).
const webpBytes = () => new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))

const notWebpBytes = () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])

const KEY = { chat: PEER, id: 'MSG1' }

const makeReactions = (overrides = {}) => {
	const sent = []
	const reactions = new PhotoReactions({
		// HB-974 + HB-1018 addendum 86: a healthy upload answer
		// carries the full descriptor (url + fileSha256 +
		// mediaKey); a bare-url answer is refused at prepare().
		upload: async (bytes) => ({ url: 'https://mmg.whatsapp.net/sticker.webp', mimetype: 'image/webp', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) }),
		send: async (chatId, content) => {
			sent.push({ chatId, content })
		},
		...overrides
	})
	return { reactions, sent }
}

test('HB-868: an upload port rejection surfaces as service/sticker-upload-failed, not a raw Error', async () => {
	const { reactions, sent } = makeReactions({
		upload: async () => {
			throw new Error('boom-upload')
		}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction(KEY, [webpBytes()]),
		(err) => {
			assert.ok(err instanceof KernelError, 'the rejection is a structured error')
			assert.equal(err.code, 'service/sticker-upload-failed')
			assert.equal(err.context.reason, 'boom-upload')
			return true
		}
	)
	assert.equal(sent.length, 0)
})

test('HB-868: a converter port rejection surfaces as service/sticker-conversion-failed', async () => {
	const { reactions, sent } = makeReactions({
		convertToSticker: async () => {
			throw new Error('boom-convert')
		}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction(KEY, [notWebpBytes()]),
		(err) => err instanceof KernelError && err.code === 'service/sticker-conversion-failed' && err.context.reason === 'boom-convert'
	)
	assert.equal(sent.length, 0)
})

test('HB-868 control: healthy ports still send, and a malformed upload result keeps its existing guard', async () => {
	const healthy = makeReactions({
		convertToSticker: async () => webpBytes()
	})
	assert.equal(await healthy.reactions.sendStickerReaction(KEY, [notWebpBytes()]), 1)
	assert.equal(healthy.sent.length, 1)

	const malformed = makeReactions({ upload: async () => ({}) })
	await assert.rejects(
		() => malformed.reactions.sendStickerReaction(KEY, [webpBytes()]),
		(err) => err instanceof KernelError && err.code === 'runtime/photo-reaction-invalid-upload'
	)
})

test('HB-869: sendStickerReaction treats an explicit null opts as the default options', async () => {
	const { reactions, sent } = makeReactions()
	assert.equal(await reactions.sendStickerReaction(KEY, [webpBytes()], null), 1, 'null opts resolves like omitted opts, not a raw TypeError')
	assert.equal(sent.length, 1)
	// Controls: omitted opts and an explicit count behave as before.
	assert.equal(await reactions.sendStickerReaction(KEY, [webpBytes()]), 1)
	assert.equal(await reactions.sendStickerReaction(KEY, [webpBytes()], { count: 2 }), 2)
})

// ---- HB-874 / HB-875: notifications ----------------------------------------------

const GROUP = '120363012345678901@g.us'
const CHANNEL = '120363999999999999@newsletter'

const makeNotifications = (options) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['groups.update', 'newsletter.view']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus, options)
	service.start()
	return { port, events, service }
}

const notif = (id, from, type, content) => node('notification', { from, id, t: '1700000000', type }, content)

test('HB-874: a garbage group ephemeral expiration emits no fabricated ephemeralDuration 0', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-E1', GROUP, 'w:gp2', [node('ephemeral', { expiration: 'garbage' })]))
	await flush()
	assert.deepEqual(events, [], 'a garbage expiration states no duration — nothing is emitted')
	// Controls: a real duration still reports, and not_ephemeral still reports a genuine 0.
	port.emitNode('notification', notif('N-E2', GROUP, 'w:gp2', [node('ephemeral', { expiration: '86400' })]))
	port.emitNode('notification', notif('N-E3', GROUP, 'w:gp2', [node('not_ephemeral', {}, [])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 86400 }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, ephemeralDuration: 0 }] } }
	])
})

test('HB-874: a garbage newsletter view count is reported without a count, never as 0', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('N-V1', CHANNEL, 'newsletter', [node('view', {}, 'garbage')]))
	await flush()
	assert.deepEqual(events, [{ name: 'newsletter.view', payload: { jid: CHANNEL } }], 'the view is reported, the fabricated count is not')
	// Control: a real count still reports as a number.
	port.emitNode('notification', notif('N-V2', CHANNEL, 'newsletter', [node('view', {}, '42')]))
	await flush()
	assert.deepEqual(events[1], { name: 'newsletter.view', payload: { jid: CHANNEL, count: 42 } })
})

test('HB-874: a garbage pre-key count never fires onPreKeyCountLow', async () => {
	const lows = []
	const { port } = makeNotifications({ onPreKeyCountLow: (count) => lows.push(count) })
	port.emitNode('notification', notif('N-K1', 's.whatsapp.net', 'encrypt', [node('count', { value: 'garbage' })]))
	await flush()
	assert.deepEqual(lows, [], 'a garbage count is not a low count of 0')
	// Controls: a real low count fires; a healthy count does not.
	port.emitNode('notification', notif('N-K2', 's.whatsapp.net', 'encrypt', [node('count', { value: '3' })]))
	port.emitNode('notification', notif('N-K3', 's.whatsapp.net', 'encrypt', [node('count', { value: '10' })]))
	await flush()
	assert.deepEqual(lows, [3])
})

test('HB-875: a devices notification whose first child is not a device change fires no callback', async () => {
	const updates = []
	const { port } = makeNotifications({ onDevicesUpdate: (update) => updates.push(update) })
	port.emitNode(
		'notification',
		notif('N-D1', PEER, 'devices', [node('error', { code: '500' }, [node('device', { jid: '628111@s.whatsapp.net:1' })])])
	)
	await flush()
	assert.deepEqual(updates, [], "an <error> child is not a device change — no callback with a fabricated 'error' action")
	// Controls: the recorded change tags still route their deltas.
	// (HB-657 addendum 8: device JIDs use the canonical
	// user:device@server spelling the domain binding accepts.)
	port.emitNode('notification', notif('N-D2', PEER, 'devices', [node('add', {}, [node('device', { jid: '628111:1@s.whatsapp.net' })])]))
	port.emitNode('notification', notif('N-D3', PEER, 'devices', [node('update', { device_hash: 'x' }, [node('device', { jid: '628111:2@s.whatsapp.net' })])]))
	await flush()
	assert.deepEqual(updates, [
		{ user: PEER, action: 'add', devices: ['628111:1@s.whatsapp.net'] },
		{ user: PEER, action: 'update', devices: ['628111:2@s.whatsapp.net'] }
	])
})
