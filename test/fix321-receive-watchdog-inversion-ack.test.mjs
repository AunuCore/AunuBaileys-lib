// Fix 3.0.21 regression tests — HB-540 addendum 1: the receive
// queue watchdog releases a stanza whose predecessor is still in
// flight. When that stanza then fails with an order-dependent
// absent-state code (the sender-key distribution ahead of it has
// not landed), the handler completed normally and the core ack
// went out — the ciphertext was lost permanently. A
// watchdog-proceed stanza failing that way now declines the ack,
// so the server redelivers it after the predecessor lands.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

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
	const ev = { upsert: [], decryptFail: [], watchdog: 0 }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.lock-watchdog', () => {
		ev.watchdog += 1
	})
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		lockTimeoutMs: 50
	})
	service.start()
	return { port, ev, service }
}

const groupNode = (id, body = new Uint8Array([9, 9, 9])) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: body }]
})

test('HB-540 add. 1: a watchdog-proceed stanza failing no-sender-key declines the ack and recovers on redelivery', async () => {
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	let distributionLanded = false
	const s = makeService({
		signal: {
			decryptFromGroup: async (groupId, senderId, body) => {
				if (!distributionLanded && body[0] === 9) {
					// The predecessor (the distribution stanza)
					// is held at the gate; every other decrypt
					// attempt before it lands — including the
					// alternate-form fallbacks — finds no
					// sender-key state.
					if (body[1] === 1) {
						await firstGate
						distributionLanded = true
						return buildMessageProto({ text: 'distribution landed' })
					}

					throw new SignalError('no-sender-key', 'distribution not landed yet')
				}

				return buildMessageProto({ text: 'ciphertext recovered' })
			}
		}
	})
	const [firstSettled] = s.port.inject(groupNode('D1', new Uint8Array([9, 1, 9])))
	const [secondSettled] = s.port.inject(groupNode('G1'))
	const secondAck = await secondSettled
	assert.equal(secondAck, ACK_DECLINED, 'the inverted stanza declines the core ack')
	assert.ok(s.ev.watchdog >= 1, 'the watchdog released the second stanza')
	assert.ok(
		s.ev.decryptFail.some((event) => event.code === 'signal/no-sender-key'),
		'the failure still surfaces observably'
	)
	releaseFirst()
	await firstSettled
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'D1'), 'predecessor commits')
	// The declined ack provokes the server redelivery; by now the
	// distribution has landed and the ciphertext decrypts.
	s.port.inject(groupNode('G1'))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'G1'), 'redelivered ciphertext commits')
	s.service.dispose()
})

test('HB-540 add. 1 control: without inversion the same pair commits in order', async () => {
	const s = makeService()
	s.port.inject(groupNode('D1'))
	s.port.inject(groupNode('G1'))
	await waitFor(() => s.ev.upsert.length === 2, 'both commit')
	assert.deepEqual(
		s.ev.upsert.map((message) => message.id),
		['D1', 'G1']
	)
	s.service.dispose()
})
