// Fix 3.0.24 regression tests — HB-636 addendum 34:
// signal/corrupt-peer-identity sat outside
// DECRYPT_CORRUPT_KEY_CODES, so a corrupt stored identity
// pin — a deterministic load-guard failure every pre-key
// message from that peer hits identically — waited out
// the three-strike threshold and burned two more genuine
// messages before the reset that clears the pin. The
// code now escalates at the first failure, like the rest
// of the corrupt-key family. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (decryptError) => {
	const state = { resets: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			throw decryptError
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {
			state.resets += 1
		},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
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
	const ev = { escalation: [], decryptFail: [] }
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service, state }
}

const stanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([9, 9, 9]) }]
})
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

test('HB-636 add. 34: corrupt-peer-identity escalates at the first failure', async () => {
	const s = makeService(new SignalError('corrupt-peer-identity', 'stored identity pin is malformed'))
	try {
		const [settled] = s.port.inject(stanza('CPI1'))
		await settled
		assert.equal(s.ev.escalation.length, 1, 'one deterministic failure escalates immediately')
		assert.equal(s.state.resets, 1, 'the recovery reset runs at the first failure')
		assert.equal(retryReceipts(s.port).length, 1, 'the bundled recovery receipt leaves')
	} finally {
		s.service.dispose()
	}
})

test('HB-636 add. 34: an ordinary decrypt failure still waits out the threshold', async () => {
	const s = makeService(new SignalError('decrypt-failed', 'mac mismatch'))
	try {
		const [settled] = s.port.inject(stanza('CPI2'))
		await settled
		assert.equal(s.ev.escalation.length, 0, 'a non-deterministic failure does not escalate at one')
		assert.equal(s.state.resets, 0)
		// fix1758 amendment: the ordinary diverged-chain verdict
		// draws the bundled receipt at once (no escalation, no
		// reset — that core is unchanged); only the receipt
		// expectation moves 0 -> 1.
		assert.equal(retryReceipts(s.port).length, 1, 'first-failure bundled receipt (fix1758)')
	} finally {
		s.service.dispose()
	}
})
