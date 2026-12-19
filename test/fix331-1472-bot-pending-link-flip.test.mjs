// fix1472 (HB-1038 addendum 16): the bot-pending witness keyed its
// slot by the sender spelling of the pending commit. When the
// durable pending flag had been overwritten by another participant
// under the same id and the LID<->PN link was learned between the
// pending commit and the redelivery, the redelivery's witness
// lookup missed — the payload was declined as a duplicate and the
// bot answer was lost. The witness is now read and written across
// every name form of the sender.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const PEER_LID = '987654321@lid'
const PEER_B = '628333@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const pub = (fill) => {
	const o = new Uint8Array(33)
	o[0] = 5
	o.fill(fill, 1)
	return o
}
const goodBundle = () => ({ signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) }, preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }] })

const makeSvc = (identity, store, botMessageSecret) => {
	const bus = new TypedBus()
	const events = { upserts: [], metaAi: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p.message))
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
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity,
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, store, botMessageSecret })
	svc.start()
	const inject = async (stanza) => {
		let r
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) {
			r = await h(stanza)
		}

		return r
	}
	return { svc, events, sent, inject }
}
const groupStanza = (id, participant, extra = []) => ({ tag: 'message', attrs: { from: GROUP, participant, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([9]) }, ...extra] })

const botKeyBytes = new Uint8Array(32).fill(7)
const wrongKeyBytes = new Uint8Array(32).fill(9)
const msmsgChild = (id) => ({
	tag: 'msmsg',
	attrs: {},
	content: encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: 'bot says hi' }),
		secret: botKeyBytes,
		iv: new Uint8Array(12).fill(3),
		messageId: id,
		targetJid: ME
	})
})

const runK2 = async (flipLink) => {
	const link = { linked: false }
	const identity = {
		pnFor: (j) => (link.linked && j === PEER_LID ? PEER : undefined),
		lidFor: (j) => (link.linked && j === PEER ? PEER_LID : undefined),
		linkAltClaim: () => false
	}
	const secretRef = { current: wrongKeyBytes }
	const store = new MemoryMessageStore()
	const h = makeSvc(identity, store, () => secretRef.current)
	await h.inject(groupStanza('K2-MSG', PEER_LID, [msmsgChild('K2-MSG')]))
	assert.equal((await store.getInbound(GROUP, 'K2-MSG'))?.botMsmsgPending, true, 'payload pends under the wrong secret')
	await h.inject(groupStanza('K2-MSG', PEER_B))
	assert.equal((await store.getInbound(GROUP, 'K2-MSG'))?.from, PEER_B, 'the durable slot was overwritten by another participant')
	if (flipLink) {
		link.linked = true
	}

	secretRef.current = botKeyBytes
	await h.inject(groupStanza('K2-MSG', PEER_LID, [msmsgChild('K2-MSG')]))
	const metaAi = h.events.metaAi.length
	h.svc.dispose()
	return metaAi
}

test('the payload lands when the link is learned mid-pending', async () => {
	assert.equal(await runK2(true), 1)
})

test('control: without a link flip the payload lands too', async () => {
	assert.equal(await runK2(false), 1)
})
