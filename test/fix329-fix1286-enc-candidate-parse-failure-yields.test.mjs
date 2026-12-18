// fix1286 (HB-609 addendum 128): a candidate that
// decrypted but whose plaintext failed the message
// proto parse ended the stanza — a genuine second
// candidate was never tried, although a garbage first
// plaintext is exactly the shadow the enc-candidate
// iteration exists to see past. The parse now runs
// inside the candidate trial; a parse failure yields,
// and its accounting stands only when no candidate
// produced a message.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const err = (suffix) => new SignalError(suffix, suffix, {})

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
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
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined,
	...over
})

const msgStanza = (id, content) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content })
const enc = (type, body, extra = {}) => ({ tag: 'enc', attrs: { type, ...extra }, content: body })

test('fix1286: a garbage-plaintext candidate yields to the genuine candidate behind it', async () => {
	const bodies = []
	const signal = baseSignal({
		decryptFromPeer: async (_p, _t, body) => {
			bodies.push(body[0])
			// body 1 decrypts to bytes the proto parser refuses; body 2 is genuine
			if (body[0] === 1) return new Uint8Array([0xff, 0xff, 0xff])
			return buildMessageProto({ text: 'halo' })
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(msgStanza('F1286T', [enc('msg', new Uint8Array([1])), enc('msg', new Uint8Array([2]))]))
		assert.deepEqual(bodies, [1, 2], 'the second candidate must be tried after the first parses to garbage')
		assert.equal(h.events.upserts.length, 1)
		assert.equal(h.events.decryptFailure.length, 0, 'a yielded parse failure leaves no verdict once a candidate commits')
	} finally {
		h.svc.dispose()
	}
})

test('fix1286: a lone garbage-plaintext candidate still takes the parse verdict', async () => {
	const signal = baseSignal({
		decryptFromPeer: async () => new Uint8Array([0xff, 0xff, 0xff])
	})
	const h = makeSvc(signal)
	try {
		await h.inject(msgStanza('F1286C', [enc('msg', new Uint8Array([1]))]))
		assert.equal(h.events.upserts.length, 0)
		assert.ok(
			h.events.decryptFailure.some((e) => e.code === 'session/bad-protobuf'),
			`expected the parse verdict, saw ${JSON.stringify(h.events.decryptFailure.map((e) => e.code))}`
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1286: garbage plus a failing ciphertext keeps the parse verdict (a candidate did decrypt)', async () => {
	const signal = baseSignal({
		decryptFromPeer: async (_p, _t, body) => {
			if (body[0] === 1) return new Uint8Array([0xff, 0xff, 0xff])
			throw err('no-session')
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(msgStanza('F1286C2', [enc('msg', new Uint8Array([1])), enc('msg', new Uint8Array([2]))]))
		assert.equal(h.events.upserts.length, 0)
		assert.ok(
			h.events.decryptFailure.some((e) => e.code === 'session/bad-protobuf'),
			`expected the parse verdict to stand, saw ${JSON.stringify(h.events.decryptFailure.map((e) => e.code))}`
		)
	} finally {
		h.svc.dispose()
	}
})
