// fix1877 (HB-1038 addendum 18): the bot-msmsg candidate
// cap counted identical copies — sixteen copies of one
// broken payload burned the whole attempt budget and the
// genuine seventeenth never opened, ending in a declined
// decrypt-failed verdict. Identical candidates now dedupe
// before the cap. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(9)
const IV = new Uint8Array(12).fill(4)
const GARBAGE = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { decryptFailure: [], metaAi: [] }
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.meta-ai', (p) => events.metaAi.push(p))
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
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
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
	const svc = new MessagesService(port, bus, {
		sleep: async () => {},
		now: () => 1700000000000,
		botMessageSecret: () => SECRET
	})
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, inject }
}

const validMsmsgFor = async (id) =>
	encryptMsmsgBotMessage({
		plaintext: buildMessageProto({
			text: JSON.stringify({ response: { parts: [{ type: 'text', text: 'Jawaban bot.' }] } })
		}),
		secret: SECRET,
		iv: IV,
		messageId: id,
		targetJid: ME
	})
const msmsg = (body) => ({ tag: 'msmsg', attrs: {}, content: body })
const stanza = (id, content) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content })

test('fix1877: sixteen identical broken copies do not shadow the genuine payload', async () => {
	const valid = await validMsmsgFor('F1877T')
	const h = makeSvc()
	try {
		await h.inject(stanza('F1877T', [...Array.from({ length: 16 }, () => msmsg(GARBAGE)), msmsg(valid)]))
		assert.equal(h.events.metaAi.length, 1, 'the genuine payload opens past the duplicates')
		assert.equal(
			h.events.decryptFailure.filter((e) => e.code.startsWith('meta-ai/')).length,
			0,
			'no failed-open charge stands'
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1877 control: fifteen copies plus the genuine payload open as before', async () => {
	const valid = await validMsmsgFor('F1877C')
	const h = makeSvc()
	try {
		await h.inject(stanza('F1877C', [...Array.from({ length: 15 }, () => msmsg(GARBAGE)), msmsg(valid)]))
		assert.equal(h.events.metaAi.length, 1)
	} finally {
		h.svc.dispose()
	}
})
