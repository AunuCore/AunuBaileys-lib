// fix332-fix1655 — batch 3.0.32 item 87 (HB-609 addendum 145,
// run-3080): a store refusing one record's commit
// deterministically cycled forever — decrypt success reset
// the recovery stamp series every cycle, the commit failed
// again, the redelivery drew another recovery receipt, with
// no dead letter and no ack settle. The primary-commit
// failure is now counted per message; at the retry cap the
// stanza retires recorded (dedup + dead letter + closing
// receipt + ack). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const err = (suffix) => new SignalError(suffix, suffix)
const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeSvc = (signal, opts = {}) => {
	const bus = new TypedBus()
	const events = { upserts: [], commitFailed: [], deadLetter: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.commit-failed', (p) => events.commitFailed.push(p))
	bus.on('messages.dead-letter', (p) => events.deadLetter.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) },
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, ...(opts.service ?? {}) })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, inject }
}

const baseSignal = (over) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({
		signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
		preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
	}),
	identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
	registrationId: async () => 42,
	peerSessionInfo: async () => undefined,
	...over
})

const msgStanza = (id) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([9]) }] })
const ackOf = (r) => (r === ACK_DECLINED ? 'DECLINED' : 'ACKED')
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry').length

test('fix1655: a deterministically refused commit retires at the cap instead of cycling', async () => {
	let decryptCalls = 0
	const signal = baseSignal({
		decryptFromPeer: async () => {
			decryptCalls += 1
			if (decryptCalls % 2 === 0) throw err('replayed-message')
			return buildMessageProto({ text: 'halo' })
		}
	})
	const failingStore = {
		upsert: async () => { throw new Error('record rejected: size') },
		get: async () => undefined
	}
	const h = makeSvc(signal, { service: { store: failingStore } })
	try {
		const acks = []
		for (let cycle = 0; cycle < 8; cycle++) {
			acks.push(ackOf(await h.inject(msgStanza('F1655-A'))))
			acks.push(ackOf(await h.inject(msgStanza('F1655-A'))))
		}
		assert.equal(h.events.commitFailed.length, 5, 'commit failures stop at the retry cap')
		assert.equal(h.svc.deadLetters().length, 1)
		assert.equal(h.svc.deadLetters()[0].errorCode, 'messages/commit-failure-limit')
		assert.ok(retryReceipts(h.sent) <= 5, `recovery receipts stay bounded, got ${retryReceipts(h.sent)}`)
		assert.ok(acks.slice(-4).every((ack) => ack === 'ACKED'), 'the ack settles once the cap retires the stanza')
	} finally {
		h.svc.dispose()
	}
})

test('fix1655 control: a healthy store commits once with no recovery traffic', async () => {
	const h = makeSvc(baseSignal({}))
	try {
		const ack = ackOf(await h.inject(msgStanza('F1655-B')))
		assert.equal(ack, 'ACKED')
		assert.equal(h.events.upserts.length, 1)
		assert.equal(h.events.commitFailed.length, 0)
		assert.equal(retryReceipts(h.sent), 0)
		assert.equal(h.svc.deadLetters().length, 0)
	} finally {
		h.svc.dispose()
	}
})
