// fix1285 (HB-1064 addendum 2): the hidden mark was
// computed once from the FIRST enc candidate while the
// verdict came from the LAST candidate — a visible
// first enc beside a hidden failing last enc committed
// a public verdict the stanza asked to hide, and the
// mirror hid a public one. The mark now rides the
// candidate that determines the verdict.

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

test('fix1285: the verdict carries the failing candidate\u2019s hidden mark', async () => {
	const signal = baseSignal({
		decryptFromPeer: async (_p, _t, body) => {
			throw err(body[0] === 1 ? 'mac-failed' : 'no-session')
		}
	})
	const h = makeSvc(signal)
	try {
		// visible first candidate fails retryably, hidden last candidate determines the verdict
		await h.inject(msgStanza('F1285A', [enc('msg', new Uint8Array([1])), enc('msg', new Uint8Array([2]), { 'decrypt-fail': 'hide' })]))
		const verdictA = h.events.decryptFailure.at(-1)
		assert.equal(verdictA?.hidden, true, `the hidden failing candidate's verdict must be hidden, saw ${JSON.stringify(verdictA)}`)
		// mirror: hidden first, visible last — the verdict must be public
		await h.inject(msgStanza('F1285B', [enc('msg', new Uint8Array([1]), { 'decrypt-fail': 'hide' }), enc('msg', new Uint8Array([2]))]))
		const verdictB = h.events.decryptFailure.at(-1)
		assert.equal(verdictB?.hidden, false, `the visible failing candidate's verdict must be public, saw ${JSON.stringify(verdictB)}`)
	} finally {
		h.svc.dispose()
	}
})

test('fix1285: a single hidden candidate still hides its verdict (control)', async () => {
	const signal = baseSignal({
		decryptFromPeer: async () => {
			throw err('no-session')
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(msgStanza('F1285C', [enc('msg', new Uint8Array([2]), { 'decrypt-fail': 'hide' })]))
		assert.equal(h.events.decryptFailure.at(-1)?.hidden, true)
		await h.inject(msgStanza('F1285D', [enc('msg', new Uint8Array([2]))]))
		assert.equal(h.events.decryptFailure.at(-1)?.hidden, false)
	} finally {
		h.svc.dispose()
	}
})
