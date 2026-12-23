// Fix 3.0.21 regression tests — HB-609 addendum 69: the retry
// receipt count stamp was the peer's failure count (3, 6, 9...;
// load-phase pinned at 1), so it never carried the value 2 the
// answering peer's base-key guard snapshots on, and values above
// 2 never compared against a snapshot that was never taken. The
// stamp is now the per-message retry count: it rises by one per
// receipt for the same message id (load-phase receipts included),
// capped at the re-send bound, so a conforming peer snapshots at
// 2 and compares above 2 exactly as its guard expects.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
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
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, service }
}

const retryStamps = (port) =>
	port.sent
		.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
		.map((node) => (node.content ?? []).find((child) => child.tag === 'retry')?.attrs?.count)
const encNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-609 add. 69: load-phase receipts for one message stamp 1, 2, 3', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('no-session', 'no session')
			}
		}
	})
	for (let i = 0; i < 3; i++) {
		s.port.inject(encNode('S1'))
		await settle()
	}

	assert.deepEqual(retryStamps(s.port), ['1', '2', '3'], 'the stamp rises per receipt for the same id')
	s.service.dispose()
})

test('HB-609 add. 69: threshold recovery stamps rise per message and cap at the re-send bound', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('decrypt-failed', 'genuine')
			}
		}
	})
	// Six failures of one message. fix1758 amendment: every
	// diverged-chain failure draws a receipt (below threshold,
	// at the threshold recovery, and between multiples), so the
	// stamps run 1..5 and the sixth failure meets the shared
	// per-message cap instead of issuing a sixth receipt.
	for (let i = 0; i < 6; i++) {
		s.port.inject(encNode('S2'))
		await settle()
	}

	assert.deepEqual(retryStamps(s.port), ['1', '2', '3', '4', '5'], 'receipts stamp per-message counts up to the cap (fix1758)')
	s.service.dispose()
})

test('HB-609 add. 69: the stamp caps at 5 across a long load-phase series', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('no-session', 'no session')
			}
		}
	})
	for (let i = 0; i < 7; i++) {
		s.port.inject(encNode('S3'))
		await settle()
	}

	// Batch 3.0.26 item 148 (HB-1038 addendum 10): the
	// load-phase recovery series shares the re-send cap —
	// at 5 the series stops issuing receipts and
	// dead-letters ONCE instead of stamping 5 forever.
	assert.deepEqual(retryStamps(s.port), ['1', '2', '3', '4', '5'], 'the stamp stops at the re-send bound')
	assert.equal(s.service.deadLetters().length, 1, 'the capped series dead-letters exactly once')
	assert.equal(s.service.deadLetters()[0].errorCode, 'messages/recovery-receipt-limit')
	s.port.inject(encNode('S3'))
	await settle()
	assert.deepEqual(retryStamps(s.port), ['1', '2', '3', '4', '5'], 'no further receipt after the cap')
	assert.equal(s.service.deadLetters().length, 1, 'the cap verdict does not re-record')
	s.service.dispose()
})

test('HB-609 add. 69: a different message id starts its own stamp series', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('no-session', 'no session')
			}
		}
	})
	s.port.inject(encNode('S4'))
	await settle()
	s.port.inject(encNode('S4'))
	await settle()
	s.port.inject(encNode('S5'))
	await settle()
	assert.deepEqual(retryStamps(s.port), ['1', '2', '1'], 'the counter is per message, not per peer')
	s.service.dispose()
})
