// fix315-i-recv.test.mjs — 3.0.15 regression tests (heartbeat
// run-2560, messages-recv focus):
// - HB-1018: whitespace identities/ids passed the receive and
//   receipt paths — a ghost peer named ' ' was committed,
//   decrypted, escalated and receipted.
// - HB-1019: a huge wire timestamp `t` was stored as Infinity
//   (newsletter) and emitted out of epoch range (view-once).
// - HB-698 add. 19: the bare-form mirror commit and the async
//   receipt-failed emit ran after dispose().
// Fully offline: fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { classifyAddress } from '../dist/esm/identity/identity.js'
import { parseJid } from '../dist/esm/kernel/codec/jid.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeHarness = (options = {}, sendNodeImpl) => {
	const bus = new TypedBus()
	const events = []
	for (const name of [
		'messages.upsert',
		'messages.decrypt-failure',
		'messages.decrypt-failure-escalation',
		'messages.receipt-failed',
		'messages.retry-not-found',
		'message-receipt.update',
		'messages.media-update',
		'messages.view-once-unavailable'
	]) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}
	const sent = []
	const calls = { decryptPeer: [], decryptGroup: [], reset: [], bundle: [] }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => ({ kind: 'skmsg', body: new Uint8Array([1]) }),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async (peer) => {
			calls.bundle.push(peer)
		},
		decryptFromPeer: async (peer) => {
			calls.decryptPeer.push(peer)
			return buildMessageProto({ text: 'halo' })
		},
		decryptFromGroup: async (group, peer) => {
			calls.decryptGroup.push(peer)
			return buildMessageProto({ text: 'halo' })
		},
		resetPeer: async (peer) => {
			calls.reset.push(peer)
		},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => {
			throw new Error('unused')
		},
		identityKeyPair: async () => {
			throw new Error('unused')
		},
		registrationId: async () => 1
	}
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: sendNodeImpl ?? ((node) => { sent.push(node) }), // fix1981: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: ME } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		}
	}
	const svc = new MessagesService(port, bus, options)
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	return { svc, events, sent, inject, calls }
}

const enc = (attrs) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9]) }]
})

const emptyStore = (upsert = () => {}) => ({ get: () => undefined, getInbound: () => undefined, upsert })

test('HB-1018: parseJid and classifyAddress reject whitespace identities', () => {
	assert.equal(parseJid(' @s.whatsapp.net'), undefined)
	assert.equal(parseJid('628222@ s.whatsapp.net'), undefined)
	assert.equal(classifyAddress(' @s.whatsapp.net'), 'other')
	assert.equal(classifyAddress(' @g.us'), 'other')
	assert.equal(classifyAddress(PEER), 'user-pn')
})

test('HB-1018: whitespace from/id/participant never commit, decrypt or receipt', async () => {
	const upserts = []
	const h = makeHarness({ store: emptyStore((chat, message) => { upserts.push(`${chat}/${message.id}`) }) }) // fix1980: void ack; push() number is a refused primitive ack
	h.inject(enc({ from: ' @s.whatsapp.net', id: 'WS1' }))
	h.inject(enc({ from: ' ', id: 'WS2' }))
	h.inject({
		tag: 'message',
		attrs: { from: '120363@g.us', participant: ' @lid', id: 'WS3' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9]) }]
	})
	h.inject(enc({ from: PEER, id: ' \n' }))
	h.inject(enc({ from: PEER, id: 'OK1' }))
	await sleep(50)
	assert.deepEqual(upserts, [`${PEER}/OK1`], 'only the well-formed control commits')
	// HB-1045: the decrypt targets the sender's per-device session slot.
	assert.deepEqual(h.calls.decryptPeer, ['628222.0'])
	assert.deepEqual(h.calls.decryptGroup, [])
	assert.deepEqual(h.calls.reset, [])
	assert.equal(h.sent.filter((node) => node.tag === 'receipt').length, 1, 'only the control is receipted')
	h.svc.dispose()
})

test('HB-1018: whitespace retry/read/mediaretry receipts surface nothing', async () => {
	const h = makeHarness({ store: emptyStore() })
	h.inject({ tag: 'receipt', attrs: { from: ' @s.whatsapp.net', id: 'R1', type: 'retry' }, content: [] })
	h.inject({
		tag: 'receipt',
		attrs: { from: ' ', id: ' ', participant: ' @lid', type: 'read' },
		content: [
			{
				tag: 'participants',
				attrs: {},
				content: [{ tag: 'participant', attrs: { key: ' @lid', message_id: ' ' }, content: [] }]
			}
		]
	})
	h.inject({
		tag: 'receipt',
		attrs: { from: ' @s.whatsapp.net', id: 'M1', type: 'mediaretry', participant: ' ' },
		content: [{ tag: 'rmr', attrs: { x: ' ' }, content: new Uint8Array([1]) }]
	})
	await sleep(50)
	assert.deepEqual(h.events, [])
	assert.deepEqual(h.calls.bundle, [])
	h.svc.dispose()
})

test('HB-1019: huge wire timestamps fall back instead of storing Infinity', async () => {
	for (const t of ['1e308', '99999999999999999999']) {
		const stored = []
		const h = makeHarness({ store: emptyStore((chat, message) => { stored.push(message.timestamp) }) }) // fix1980: void ack; push() number is a refused primitive ack
		h.inject({
			tag: 'message',
			attrs: { from: '120363@newsletter', id: 'T2', t },
			content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'post' }) }]
		})
		h.inject({
			tag: 'notification',
			attrs: { from: PEER, id: 'T2V', type: 'view_once_unavailable_fanout', t },
			content: []
		})
		await sleep(40)
		assert.equal(stored.length, 1)
		assert.ok(Number.isFinite(stored[0]), `stored timestamp finite for t=${t}`)
		assert.ok(stored[0] <= 4_102_444_800_000, 'stored timestamp within epoch range')
		const notice = h.events.find((event) => event.name === 'messages.view-once-unavailable')
		assert.ok(notice, 'view-once notice still surfaces')
		assert.equal(notice.payload.timestamp, undefined, 'out-of-range timestamp omitted')
		h.svc.dispose()
	}
	// Control: a normal wire timestamp is carried through exactly.
	const stored = []
	const h = makeHarness({ store: emptyStore((chat, message) => { stored.push(message.timestamp) }) }) // fix1980: void ack; push() number is a refused primitive ack
	h.inject({
		tag: 'message',
		attrs: { from: '120363@newsletter', id: 'C2', t: '1700000000' },
		content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'post' }) }]
	})
	h.inject({
		tag: 'notification',
		attrs: { from: PEER, id: 'C2V', type: 'view_once_unavailable_fanout', t: '1700000000' },
		content: []
	})
	await sleep(40)
	assert.deepEqual(stored, [1_700_000_000_000])
	const notice = h.events.find((event) => event.name === 'messages.view-once-unavailable')
	assert.equal(notice.payload.timestamp, 1_700_000_000)
	h.svc.dispose()
})

test('HB-698 add. 19: mirror commit does not land after dispose', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((resolve) => {
			release = resolve
		})
		const upserts = []
		let first = true
		const store = emptyStore((chat) => {
			upserts.push(chat)
			if (first) {
				first = false
				return gate
			}
			return undefined
		})
		const h = makeHarness({ store })
		h.inject(enc({ from: '628222:5@s.whatsapp.net', id: 'D1' }))
		await sleep(20)
		if (disposeMid) {
			h.svc.dispose()
		}
		release()
		await sleep(40)
		if (disposeMid) {
			assert.deepEqual(upserts, ['628222:5@s.whatsapp.net'], 'no bare-form mirror after dispose')
			assert.equal(h.sent.filter((node) => node.tag === 'receipt').length, 0)
		} else {
			assert.deepEqual(upserts, ['628222:5@s.whatsapp.net', PEER], 'control mirrors normally')
		}
		h.svc.dispose()
	}
})

test('HB-698 add. 19: receipt-failed is not emitted after dispose', async () => {
	for (const disposeMid of [false, true]) {
		let rejectGate
		const gate = new Promise((resolve, reject) => {
			rejectGate = reject
		})
		const h = makeHarness({ store: emptyStore() }, () => gate)
		h.inject(enc({ from: PEER, id: 'D2' }))
		await sleep(30)
		if (disposeMid) {
			h.svc.dispose()
		}
		rejectGate(Object.assign(new Error('down'), { code: 'transport/down' }))
		await sleep(30)
		const failed = h.events.filter((event) => event.name === 'messages.receipt-failed')
		assert.equal(failed.length, disposeMid ? 0 : 1)
		h.svc.dispose()
	}
})
