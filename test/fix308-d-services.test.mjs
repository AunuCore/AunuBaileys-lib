// fix308-d-services.test.mjs — Batch D (3.0.8) regression tests
// whose sites sit in service files the ledger entries name.
//
// HB-672 add. 3 (src/services/notifications.ts): the group
//   <description> branch emitted groups.update { id } even when
//   the stanza carried no description at all — a change event
//   for a change that did not happen. The emit is now skipped
//   when there is no description, like its sibling branches.
// HB-765 add. 1 (src/services/newsletter.ts): reactToMessage
//   validated messageId and reaction (HB-765) but passed jid
//   through raw — a non-string jid produced an untargeted
//   reaction stanza that still resolved and emitted as a
//   success. The jid is validated with the same guard, first.
// HB-884 (src/services/photo-reactions.ts): NO source change in
//   this batch — the null-opts facet was already closed by
//   Batch C1's HB-869 fix (`opts ?? {}` at the head of
//   sendStickerReaction, whose comment names this very deref).
//   The test below pins the HB-884 probe shape (a bare sticker
//   buffer, not an array) so the closure is regression-covered
//   under this number too.
//
// Fully offline, against fake SessionPorts / plain port objects.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor(responder) {
		this.queries = []
		this.sent = []
		this.handlers = new Map()
		this.responder = responder ?? null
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

// ---- HB-672 add. 3: a bare <description/> emits nothing -----------------------------

const GROUP = '120363012345678901@g.us'

const makeNotifications = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push({ name: 'groups.update', payload }))
	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

const groupNotif = (id, children) => node('notification', { from: GROUP, id, t: '1700000000', type: 'w:gp2' }, children)

test('HB-672 add. 3: a bare <description/> notification emits no groups.update', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', groupNotif('N-D1', [node('description')]))
	port.emitNode('notification', groupNotif('N-D2', [node('description', {}, [])]))
	await flush()
	assert.deepEqual(events, [])
})

test('HB-672 add. 3 control: a <description> with a body still emits its text', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', groupNotif('N-D3', [node('description', {}, [node('body', {}, 'Grup belajar')])]))
	await flush()
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GROUP, description: 'Grup belajar' }] } }])
})

// ---- HB-765 add. 1: reactToMessage validates the jid too ----------------------------

test('HB-765 add. 1: reactToMessage rejects a non-string or empty jid before sending', async () => {
	const port = new FakePort(() => iqResult([]))
	const newsletter = new NewsletterService(port)
	for (const badJid of [42, '', undefined, null]) {
		await assert.rejects(() => newsletter.reactToMessage(badJid, 'msg-1', '❤️'), isInvalidRequest)
	}

	assert.equal(port.queries.length, 0, 'nothing may be sent for an untargeted reaction')
})

test('HB-765 add. 1 control: a valid jid sends the reaction addressed to it', async () => {
	const port = new FakePort(() => iqResult([]))
	const newsletter = new NewsletterService(port)
	await newsletter.reactToMessage('120363000@newsletter', 'msg-1', '❤️')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.to, '120363000@newsletter')
})

// ---- HB-884: closed by Batch C1's HB-869 fix — regression pin ------------------------

// HB-1037 addendum 2 fixture amendment: a real VP8L container
// (a bare RIFF/WEBP header is no longer a webp sticker).
const webpBytes = () => new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))

test('HB-884: sendStickerReaction with a bare sticker buffer and null opts resolves like omitted opts', async () => {
	const sent = []
	const reactions = new PhotoReactions({
		// HB-974 + HB-1018 addendum 86: a healthy upload answer
		// carries the full descriptor (url + fileSha256 +
		// mediaKey); a bare-url answer is refused at prepare().
		upload: async (bytes) => ({ url: 'https://mmg.whatsapp.net/sticker.webp', mimetype: 'image/webp', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) }),
		send: async (chatId, content) => {
			sent.push({ chatId, content })
		}
	})
	// The HB-884 probe shape: one bare buffer (not an array) and
	// an explicit null opts — this threw a raw TypeError before
	// the HB-869 normalisation (`opts ?? {}`) closed the facet.
	assert.equal(await reactions.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'MSG1' }, webpBytes(), null), 1)
	assert.equal(sent.length, 1)
	// Control: omitted opts behaves identically.
	assert.equal(await reactions.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'MSG1' }, webpBytes()), 1)
	assert.equal(sent.length, 2)
})
