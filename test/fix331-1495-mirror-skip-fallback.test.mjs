// fix1495 (HB-737 addendum 11): when the primary chat's store upsert
// raced a dispose+start, the bare-form mirror was skipped as already
// committed and the send resolved — but no duplicate-guard fallback
// was armed on the bare twin. A later send of different content
// under the same id to the bare form then went out as a second wire
// frame instead of being refused as a duplicate message id. The
// mirror-skip branch now arms the same fallbacks the failed-commit
// path arms.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_DEV = '628222:5@s.whatsapp.net'
const pub = (fill) => {
	const o = new Uint8Array(33)
	o[0] = 5
	o.fill(fill, 1)
	return o
}
const goodBundle = () => ({ signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) }, preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }] })

class FlipStore extends MemoryMessageStore {
	constructor() {
		super()
		this.service = undefined
		this.armed = false
		this.primarySeen = false
	}

	upsert(chatId, message) {
		if (this.armed && !this.primarySeen) {
			this.primarySeen = true
			// The lifecycle flips inside the primary commit's
			// await, before the write lands and before the bare
			// mirror is attempted.
			this.service.dispose()
			this.service.start()
		}

		return super.upsert(chatId, message)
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
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, { store, sleep: async () => {}, now: () => 1700000000000 })
	store.service = svc
	svc.start()
	return { svc, sent }
}
const messageFrames = (sent) => sent.filter((n) => n.tag === 'message')

test('a mirror-skip send still refuses a conflicting bare re-send', async () => {
	const store = new FlipStore()
	const h = makeSvc(store)
	store.armed = true
	const first = await h.svc.send(PEER_DEV, { text: 'satu' }, { messageId: 'M1' })
	assert.ok(first !== undefined, 'first send resolves')
	const deviceRecord = await store.get(PEER_DEV, 'M1')
	assert.ok(deviceRecord !== undefined, 'the primary record landed under the device form')
	const bareMirror = await store.get(PEER, 'M1')
	assert.equal(bareMirror, undefined, 'the bare mirror was skipped after the flip')
	assert.equal(messageFrames(h.sent).length, 1)
	await assert.rejects(
		() => h.svc.send(PEER, { text: 'dua' }, { messageId: 'M1' }),
		(err) => err?.code === 'messages/duplicate-message-id'
	)
	assert.equal(messageFrames(h.sent).length, 1, 'no second wire frame went out')
	h.svc.dispose()
})
