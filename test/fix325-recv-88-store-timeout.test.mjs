// Fix 3.0.25 regression tests — HB-1043 addendum 13:
// the receive path awaited host seams (store lookups
// and commits, signal decrypts, the bot-secret
// resolver, the key-share port, the history processor)
// with no bound at all. A hung host promise wedged the
// stanza — and, through the per-chat queue, every
// stanza behind it — forever. Each seam now races the
// service's lock-timeout bound and answers with its
// structured timeout code. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const makeService = ({ signal = {}, store } = {}) => {
	const fullSignal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'g' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...signal
	}
	const port = {
		signal: fullSignal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const ev = { decryptFail: [], validation: [], upsert: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.validation-failure', (event) => ev.validation.push(event))
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: store ?? new MemoryMessageStore(), lockTimeoutMs: 40 })
	service.start()
	return { port, ev, service }
}

const peerNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
})

const settlesWithin = async (promise, ms, label) => {
	const outcome = await Promise.race([
		Promise.resolve(promise).then(
			() => 'settled',
			() => 'settled'
		),
		settle(ms).then(() => 'pending')
	])
	assert.equal(outcome, 'settled', label)
}

test('HB-1043 add. 13: a hung store lookup settles the stanza instead of wedging it', async () => {
	const store = {
		get: () => new Promise(() => {}),
		upsert: () => {}
	}
	const s = makeService({ store })
	const [settled] = s.port.inject(peerNode('S1'))
	await settlesWithin(settled, 1500, 'stanza settles despite the hung store')
	s.service.dispose()
})

test('HB-1043 add. 13: a hung decrypt surfaces the structured lock-timeout code', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: () => new Promise(() => {})
		}
	})
	const [settled] = s.port.inject(peerNode('D1'))
	await settlesWithin(settled, 1500, 'stanza settles despite the hung decrypt')
	const codes = [...s.ev.decryptFail, ...s.ev.validation].map((event) => event.code)
	assert.ok(codes.includes('signal/lock-timeout'), `expected signal/lock-timeout, got ${codes.join(',')}`)
	s.service.dispose()
})
