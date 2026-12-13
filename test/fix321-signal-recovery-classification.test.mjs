// Fix 3.0.21 regression tests — coordinator completion of items
// 68 and 70 (HB-627 addendum 7, HB-570 addendum 2): the provider
// now answers signal/corrupt-skipped-key for a MAC failure on a
// present skipped-key slot and signal/identity-changed for a TOFU
// bundle refusal. This layer must classify both:
// corrupt-skipped-key joins the load-phase receipt family (receipt,
// no strike), and identity-changed joins the same family —
// receipt at the first failure, no strike, and NO automatic
// reset: resetPeer is the host's deliberate recovery past a TOFU
// refusal (HB-570), and resetting on wire evidence alone would
// let any stanza claiming a new identity wipe the pin the
// refusal protects (HB-1039 addendum 1).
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
	const ev = { decryptFail: [], escalation: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service }
}

const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
const encNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-627 add. 7 completion: corrupt-skipped-key draws the recovery receipt without a strike', async () => {
	let resets = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('corrupt-skipped-key', 'slot present, MAC failed')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	s.port.inject(encNode('C1'))
	await waitFor(() => retryReceipts(s.port).length === 1, 'recovery receipt leaves at the first failure')
	assert.ok(s.ev.decryptFail.some((event) => event.code === 'signal/corrupt-skipped-key'), 'the failure surfaces')
	s.port.inject(encNode('C2'))
	await settle()
	s.port.inject(encNode('C3'))
	await settle()
	assert.equal(s.ev.escalation.length, 0, 'no strike accumulates')
	assert.equal(resets, 0, 'the session is not reset over a corrupt slot')
	s.service.dispose()
})

test('HB-570 add. 2 completion: identity-changed receipts at the first failure without resetting the peer', async () => {
	let resets = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('identity-changed', 'peer identity changed; resetPeer required')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	s.port.inject(encNode('I1'))
	await waitFor(() => retryReceipts(s.port).length === 1, 'retry receipt leaves at the first failure')
	assert.equal(resets, 0, 'the pin stands: resetPeer is the host recovery, never automatic on wire evidence')
	assert.ok(s.ev.decryptFail.some((event) => event.code === 'signal/identity-changed'), 'the refusal surfaces distinctly for the host')
	assert.equal(s.ev.escalation.length, 0, 'identity-changed is not a generic strike')
	s.service.dispose()
})

test('HB-570 add. 2 completion: identity-changed does not pollute the genuine failure run', async () => {
	let mode = 'identity'
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				if (mode === 'identity') {
					throw new SignalError('identity-changed', 'peer identity changed')
				}

				throw new SignalError('decrypt-failed', 'genuine')
			}
		}
	})
	s.port.inject(encNode('I1'))
	await waitFor(() => retryReceipts(s.port).length === 1, 'identity recovery receipt')
	mode = 'genuine'
	s.port.inject(encNode('I2'))
	await settle()
	s.port.inject(encNode('I3'))
	await settle()
	assert.equal(s.ev.escalation.length, 0, 'two genuine failures after the refusal do not escalate')
	s.port.inject(encNode('I4'))
	await settle()
	assert.equal(s.ev.escalation.length, 1, 'the third genuine failure escalates on its own run')
	s.service.dispose()
})
