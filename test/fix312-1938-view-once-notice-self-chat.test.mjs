// fix1938 (HB-723 addendum 13): a view-once-unavailable
// notice naming our own chat emitted a self-chat event
// and addressed the retry receipt to ourselves; ourselves
// as participant on a peer chat rode out as a member
// attribution. Fully offline.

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

test('fix1938: a self-chat notice emits nothing and draws no receipt', async () => {
	const h = makeSvc({}, { viewOnceResend: true })
	try {
		await h.inject(notice(ME, 'V1'))
		assert.equal(h.events.viewOnce.length, 0)
		assert.equal(h.retryReceipts().length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1938: a self participant on a peer chat is not attributed', async () => {
	const h = makeSvc({}, { viewOnceResend: true })
	try {
		await h.inject(notice(PEER, 'V1', ME))
		assert.equal(h.events.viewOnce.length, 1)
		assert.equal(h.events.viewOnce[0].key.chatId, PEER)
		assert.equal(h.events.viewOnce[0].key.participant, undefined)
		assert.equal(h.retryReceipts().length, 1)
		assert.equal(h.retryReceipts()[0].attrs.to, PEER)
		assert.equal(h.retryReceipts()[0].attrs.participant, undefined)
	} finally {
		h.svc.dispose()
	}
})

test('fix1938 control: a peer notice still reports and resends', async () => {
	const h = makeSvc({}, { viewOnceResend: true })
	try {
		await h.inject(notice(PEER, 'V1'))
		assert.equal(h.events.viewOnce.length, 1)
		assert.equal(h.retryReceipts().length, 1)
		assert.equal(h.retryReceipts()[0].attrs.to, PEER)
	} finally {
		h.svc.dispose()
	}
})
