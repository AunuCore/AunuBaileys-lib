// Fix 3.0.25 regression tests — HB-540 addenda 2/3 and
// HB-609 addendum 83: the receive-queue watchdog
// releases a stanza whose predecessor is still in
// flight. Three order-dependent failure classes were
// mishandled on that path: a MAC failure was counted
// into the MAC run and acked (the distribution ahead
// of it had not landed — the ciphertext was lost), a
// corrupt-sender-key-state failure was absent from the
// order-dependent set entirely, and group load-phase
// failures had no run accounting (every stanza declined
// or none did, with no escalation shape). Inverted
// MAC/corrupt failures now decline for redelivery
// without touching their runs, and group load failures
// escalate on a run: corrupt at once, no-sender-key at
// every third consecutive failure, reset by a success.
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
	const ev = { upsert: [], decryptFail: [], validation: [], escalations: [], watchdog: 0 }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalations.push(event))
	bus.on('messages.validation-failure', (event) => ev.validation.push(event))
	bus.on('messages.lock-watchdog', () => {
		ev.watchdog += 1
	})
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, ev, service }
}

const groupNode = (id, body = new Uint8Array([9, 9, 9])) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: body }]
})

const peerNode = (id, body = new Uint8Array([9, 9])) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: body }]
})

const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

// Hold the first stanza at a gate so the watchdog releases
// the second one inverted; the second fails with `error`
// until the gate opens.
const invertedPair = async (error, nodeOf) => {
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	let landed = false
	const s = makeService({
		signal: {
			decryptFromPeer: async (peerId, body) => {
				if (body[0] === 7) {
					await firstGate
					landed = true
					return buildMessageProto({ text: 'predecessor' })
				}

				if (!landed) {
					throw error
				}

				return buildMessageProto({ text: 'recovered' })
			},
			decryptFromGroup: async (groupId, senderId, body) => {
				if (body[0] === 7) {
					await firstGate
					landed = true
					return buildMessageProto({ text: 'predecessor' })
				}

				if (!landed) {
					throw error
				}

				return buildMessageProto({ text: 'recovered' })
			}
		}
	})
	const [firstSettled] = s.port.inject(nodeOf('D1', new Uint8Array([7, 7])))
	const [secondSettled] = s.port.inject(nodeOf('G1'))
	const secondAck = await secondSettled
	releaseFirst()
	await firstSettled
	return { s, secondAck }
}

test('HB-540 add. 3: an inverted MAC failure declines the ack and sends no retry receipt', async () => {
	const mac = new SignalError('invalid-ciphertext', 'ciphertext fails its MAC check')
	const { s, secondAck } = await invertedPair(mac, groupNode)
	assert.equal(secondAck, ACK_DECLINED)
	assert.ok(s.ev.watchdog >= 1)
	assert.equal(retryReceipts(s.port).length, 0)
	// Redelivery after the predecessor lands recovers it.
	s.port.inject(groupNode('G1'))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'G1'), 'redelivered ciphertext commits')
	s.service.dispose()
})

test('HB-540 add. 2: an inverted corrupt-sender-key-state failure declines the ack', async () => {
	const corrupt = new SignalError('corrupt-sender-key-state', 'sender key state record is corrupt')
	const { s, secondAck } = await invertedPair(corrupt, groupNode)
	assert.equal(secondAck, ACK_DECLINED)
	assert.ok(s.ev.watchdog >= 1)
	s.port.inject(groupNode('G1'))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'G1'), 'redelivered ciphertext commits')
	s.service.dispose()
})

test('HB-609 add. 83: group no-sender-key failures escalate on the third consecutive failure', async () => {
	let mode = 'fail'
	const s = makeService({
		signal: {
			decryptFromGroup: async () => {
				if (mode === 'fail') {
					throw new SignalError('no-sender-key', 'distribution not landed yet')
				}

				return buildMessageProto({ text: 'ok' })
			}
		}
	})
	for (const id of ['G1', 'G2']) {
		const [settled] = s.port.inject(groupNode(id))
		await settled
	}

	assert.equal(s.ev.escalations.length, 0)
	const [third] = s.port.inject(groupNode('G3'))
	await third
	assert.equal(s.ev.escalations.length, 1)
	assert.equal(s.ev.escalations[0].code, 'signal/no-sender-key')
	assert.equal(s.ev.escalations[0].failures, 3)
	// A success resets the run: the next failures count from one again.
	mode = 'ok'
	s.port.inject(groupNode('G4'))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'G4'), 'success commits')
	mode = 'fail'
	const [fifth] = s.port.inject(groupNode('G5'))
	await fifth
	assert.equal(s.ev.escalations.length, 1)
	s.service.dispose()
})

test('HB-609 add. 83: a group corrupt-sender-key-state failure escalates at once', async () => {
	const s = makeService({
		signal: {
			decryptFromGroup: async () => {
				throw new SignalError('corrupt-sender-key-state', 'sender key state record is corrupt')
			}
		}
	})
	const [settled] = s.port.inject(groupNode('G1'))
	await settled
	assert.equal(s.ev.escalations.length, 1)
	assert.equal(s.ev.escalations[0].code, 'signal/corrupt-sender-key-state')
	assert.equal(s.ev.escalations[0].failures, 1)
	s.service.dispose()
})
