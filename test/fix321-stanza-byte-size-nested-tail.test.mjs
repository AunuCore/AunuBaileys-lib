// Fix 3.0.21 regression tests — HB-742 addendum 4: stanzaByteSize
// sampled the tail past the examined bound by DIRECT body only, so
// a tail of children whose fat bodies sat one level deeper (array
// content) sampled as zero and every unsampled tail child charged
// the flat 128 bytes — roughly 16 MiB of retained stanza rode an
// 8 MiB queue budget. The tail sample now measures the sampled
// child's subtree (bounded) and charges unsampled children at the
// largest sampled subtree weight.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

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

const makeService = (opts = {}) => {
	const plaintext = buildMessageProto({ text: 'hi' })
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
	const port = {
		signal,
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
	const ev = { overflow: [] }
	bus.on('messages.receive-queue-overflow', (event) => ev.overflow.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service }
}

const EXAMINED_BOUND = 8192
const TAIL_CHILDREN = 800
const BODY_BYTES = 20_480

const fatStanza = (id, nested) => {
	const children = [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
	for (let i = 0; i < EXAMINED_BOUND; i++) {
		children.push({ tag: 'x', attrs: {}, content: new Uint8Array(4) })
	}

	for (let i = 0; i < TAIL_CHILDREN; i++) {
		children.push(
			nested
				? { tag: 'x', attrs: {}, content: [{ tag: 'y', attrs: {}, content: new Uint8Array(BODY_BYTES) }] }
				: { tag: 'x', attrs: {}, content: new Uint8Array(BODY_BYTES) }
		)
	}

	return { tag: 'message', attrs: { from: PEER, id }, content: children }
}

const gatedService = () => {
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let calls = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				calls += 1
				if (calls === 1) {
					await gate
				}

				return buildMessageProto({ text: 'hi' })
			}
		}
	})
	return { ...s, release: () => release() }
}

const firstNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-742 add. 4: a nested-fat tail charges its real weight and overflows the queue budget', async () => {
	const s = gatedService()
	s.port.inject(firstNode('Q1'))
	await settle(20)
	const [settled] = s.port.inject(fatStanza('Q2', true))
	assert.equal(await settled, ACK_DECLINED, 'the over-budget stanza declines the ack')
	assert.equal(s.ev.overflow.length, 1, 'the overflow is observable')
	s.release()
	await settle()
	s.service.dispose()
})

test('HB-742 add. 4 control: a direct-fat tail of the same weight overflows too', async () => {
	const s = gatedService()
	s.port.inject(firstNode('Q1'))
	await settle(20)
	const [settled] = s.port.inject(fatStanza('Q2', false))
	assert.equal(await settled, ACK_DECLINED)
	assert.equal(s.ev.overflow.length, 1)
	s.release()
	await settle()
	s.service.dispose()
})

test('HB-742 add. 4 control: a nested tail under the budget is admitted', async () => {
	const s = gatedService()
	s.port.inject(firstNode('Q1'))
	await settle(20)
	const small = fatStanza('Q2', true)
	small.content = small.content.slice(0, EXAMINED_BOUND + 101)
	const [settled] = s.port.inject(small)
	s.release()
	const ackValue = await settled
	assert.notEqual(ackValue, ACK_DECLINED, 'an in-budget stanza is processed, not dropped')
	assert.equal(s.ev.overflow.length, 0)
	s.service.dispose()
})
