// fix1291 (HB-1038 addendum 15): only the first
// bot msmsg candidate was ever opened — a broken first
// msmsg shadowed a genuine second one and charged the
// failed-open verdict against it. The msmsg candidates
// now iterate under a cap, like the enc candidates,
// and the failed-open charge stands only when no
// candidate opened.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const err = (suffix) => new SignalError(suffix, suffix, {})
const SECRET = new Uint8Array(32).fill(9)
const IV = new Uint8Array(12).fill(4)

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [], metaAi: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.meta-ai', (p) => events.metaAi.push(p))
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
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, botMessageSecret: () => SECRET })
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
const msmsg = (body) => ({ tag: 'msmsg', attrs: {}, content: body })

const validMsmsgFor = async (id) => {
	const unified = { response: { parts: [{ type: 'text', text: 'Jawaban bot.' }] } }
	return encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: JSON.stringify(unified) }),
		secret: SECRET,
		iv: IV,
		messageId: id,
		targetJid: ME
	})
}

test('fix1291: a broken first msmsg yields to the genuine second one', async () => {
	const valid = await validMsmsgFor('F1291T')
	const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
	const h = makeSvc(baseSignal({}))
	try {
		await h.inject(msgStanza('F1291T', [msmsg(garbage), msmsg(valid)]))
		assert.equal(h.events.metaAi.length, 1, 'the genuine second msmsg must open')
		assert.equal(
			h.events.decryptFailure.filter((e) => e.code.startsWith('meta-ai/')).length,
			0,
			'no failed-open charge stands once a candidate opened'
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1291: a lone valid msmsg opens (control)', async () => {
	const valid = await validMsmsgFor('F1291C')
	const h = makeSvc(baseSignal({}))
	try {
		await h.inject(msgStanza('F1291C', [msmsg(valid)]))
		assert.equal(h.events.metaAi.length, 1)
	} finally {
		h.svc.dispose()
	}
})

test('fix1291: a lone broken msmsg still charges the failed-open verdict (control)', async () => {
	const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
	const h = makeSvc(baseSignal({}))
	try {
		await h.inject(msgStanza('F1291C2', [msmsg(garbage)]))
		assert.equal(h.events.metaAi.length, 0)
		assert.ok(
			h.events.decryptFailure.some((e) => e.code.startsWith('meta-ai/')),
			`expected a meta-ai failed-open verdict, saw ${JSON.stringify(h.events.decryptFailure.map((e) => e.code))}`
		)
	} finally {
		h.svc.dispose()
	}
})
