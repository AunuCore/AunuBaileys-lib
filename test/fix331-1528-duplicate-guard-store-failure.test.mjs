// fix1528 (HB-737 addendum 12): the duplicate-id guard treated a
// failed store lookup as "no committed message" — when the store's
// get threw, the guard waved the send through and the wire carried
// a second frame for an id that was already committed, overwriting
// its record. A lookup failure with no in-memory fallback to judge
// from now fails closed with messages/store-lookup-failed (and
// never dead-letters: the send may simply be retried once the store
// heals).
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const pub = (fill) => {
	const o = new Uint8Array(33)
	o[0] = 5
	o.fill(fill, 1)
	return o
}
const goodBundle = () => ({ signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) }, preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }] })

class FlakyStore extends MemoryMessageStore {
	constructor() {
		super()
		this.flaky = false
	}

	get(chatId, id) {
		if (this.flaky) {
			throw new Error('store down')
		}

		return super.get(chatId, id)
	}
}

const makeSvc = (store) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([2]), keyId: 8 }),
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
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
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
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, { store, sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	return { svc, sent }
}
const messageFrames = (sent) => sent.filter((n) => n.tag === 'message')

test('a failed store lookup refuses the re-send instead of duplicating the frame', async () => {
	const store = new FlakyStore()
	const h = makeSvc(store)
	await h.svc.send(PEER, { text: 'satu' }, { messageId: 'M1' })
	assert.equal(messageFrames(h.sent).length, 1)
	store.flaky = true
	await assert.rejects(
		() => h.svc.send(PEER, { text: 'dua' }, { messageId: 'M1' }),
		(err) => err?.code === 'messages/store-lookup-failed'
	)
	assert.equal(messageFrames(h.sent).length, 1, 'no second wire frame went out')
	assert.equal(h.svc.deadLetters().length, 0, 'a store outage is not dead-lettered')
	// Fail-closed is total while the store is down: even the
	// identical-content re-send is refused, because the guard
	// cannot prove it identical without the lookup.
	await assert.rejects(
		() => h.svc.send(PEER, { text: 'satu' }, { messageId: 'M1' }),
		(err) => err?.code === 'messages/store-lookup-failed'
	)
	store.flaky = false
	const record = await store.get(PEER, 'M1')
	assert.equal(record?.content?.text, 'satu', 'the committed record was not overwritten')
	// Once the store heals, the identical re-send resolves as the
	// idempotent retry it is, and the conflicting one is refused
	// as the duplicate it always was.
	await h.svc.send(PEER, { text: 'satu' }, { messageId: 'M1' })
	await assert.rejects(
		() => h.svc.send(PEER, { text: 'dua' }, { messageId: 'M1' }),
		(err) => err?.code === 'messages/duplicate-message-id'
	)
	h.svc.dispose()
})
