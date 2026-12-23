// fix1937 (HB-723 addendum 12): a redelivered
// view_once_unavailable_fanout notice re-emitted and drew
// a fresh retry receipt every time — an unbounded
// amplification loop. One notice per (chat, id,
// participant) now surfaces. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

const makeSvc = (signalOver = {}, options = {}) => {
	const bus = new TypedBus()
	const events = { viewOnce: [], decryptFailure: [], escalation: [] }
	bus.on('messages.view-once-unavailable', (p) => events.viewOnce.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => undefined,
		identityKeyPair: async () => undefined,
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...signalOver
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => sent.push(node),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60, ...options })
	svc.start()
	const inject = (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = h(stanza)
		return result
	}
	const retryReceipts = () => sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry')
	return { svc, events, inject, sent, retryReceipts }
}

const notice = (from, id, participant) => ({
	tag: 'notification',
	attrs: { type: 'view_once_unavailable_fanout', from, id, ...(participant ? { participant } : {}) },
	content: []
})

test('fix1937: the same notice three times emits once and draws one retry receipt', async () => {
	const h = makeSvc({}, { viewOnceResend: true })
	try {
		for (let i = 0; i < 3; i += 1) await h.inject(notice(PEER, 'V1'))
		assert.equal(h.events.viewOnce.length, 1)
		assert.equal(h.retryReceipts().length, 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1937 control: distinct ids and participants each surface', async () => {
	const h = makeSvc({}, { viewOnceResend: true })
	try {
		await h.inject(notice(PEER, 'V1'))
		await h.inject(notice(PEER, 'V2'))
		await h.inject(notice(GROUP, 'V1', PEER))
		await h.inject(notice(GROUP, 'V1', '628333@s.whatsapp.net'))
		assert.equal(h.events.viewOnce.length, 4)
		assert.equal(h.retryReceipts().length, 4)
	} finally {
		h.svc.dispose()
	}
})
