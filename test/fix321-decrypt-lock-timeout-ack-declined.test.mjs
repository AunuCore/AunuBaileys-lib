// Fix 3.0.21 regression tests — HB-609 addendum 67: a decrypt
// that timed out (signal/lock-timeout) completed the handler
// normally, so the core ack went out while the background
// operation went on to consume the message key. The redelivery
// the addendum 42/43 recovery depends on never happened and the
// plaintext was lost. The liveness branch now declines the ack;
// the redelivery then meets the timed-out record and draws the
// recovery receipt.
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
	const ev = { decryptFail: [], escalation: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service }
}

const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
const encNode = (attrs) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type: attrs.from === GROUP ? 'skmsg' : 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-609 add. 67: a lock-timeout decrypt declines the ack and the redelivery draws the recovery receipt', async () => {
	let calls = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				calls += 1
				if (calls === 1) {
					throw new SignalError('lock-timeout', 'operation did not settle in time')
				}

				throw new SignalError('replayed-message', 'key consumed by the timed-out operation')
			}
		}
	})
	const [settled] = s.port.inject(encNode({ from: PEER, id: 'T1' }))
	assert.equal(await settled, ACK_DECLINED, 'the timed-out stanza declines the core ack')
	assert.equal(retryReceipts(s.port).length, 0, 'no receipt before the redelivery')
	// The background operation consumed the key; the redelivery the
	// declined ack provokes meets the timed-out record and the
	// peer finally gets its recovery receipt.
	s.port.inject(encNode({ from: PEER, id: 'T1' }))
	await waitFor(() => retryReceipts(s.port).length === 1, 'recovery receipt on redelivery')
	assert.equal(s.ev.escalation.length, 0, 'no strike was counted along the way')
	s.service.dispose()
})

test('HB-609 add. 67: the group liveness facet declines the ack too', async () => {
	const s = makeService({
		signal: {
			decryptFromGroup: async () => {
				throw new SignalError('lock-timeout', 'operation did not settle in time')
			}
		}
	})
	const [settled] = s.port.inject(encNode({ from: GROUP, participant: PEER, id: 'T2' }))
	assert.equal(await settled, ACK_DECLINED, 'the timed-out group stanza declines the core ack')
	assert.equal(s.ev.escalation.length, 0)
	s.service.dispose()
})

test('HB-609 add. 67 control: a successful decrypt still acks normally', async () => {
	const s = makeService()
	const [settled] = s.port.inject(encNode({ from: PEER, id: 'T3' }))
	const ackValue = await settled
	assert.notEqual(ackValue, ACK_DECLINED)
	s.service.dispose()
})
