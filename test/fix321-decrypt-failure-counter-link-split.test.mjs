// Fix 3.0.21 regression tests — HB-630 addendum 2: the decrypt
// failure counter was keyed by the peer form canonical at stanza
// arrival and never migrated. Two failures under the LID form before
// the LID<->PN link was learned plus a third under the PN form after
// it did not escalate — escalation waited for the fifth overall
// failure. The counter now reads and writes across every linked
// form, canonicalising the other forms' entries on write, and a
// success clears every form.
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
const PEER_LID = '100000000000001@lid'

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
		identity: opts.identity ?? new IdentityMap(),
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
	const ev = { decryptFail: [], escalation: [], upsert: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service }
}

const encNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-630 add. 2: failures split across a mid-run link still escalate at the third', async () => {
	const identity = new IdentityMap()
	let resets = 0
	const s = makeService({
		identity,
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('decrypt-failed', 'nope')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	s.port.inject(encNode(PEER_LID, 'F1'))
	await settle()
	s.port.inject(encNode(PEER_LID, 'F2'))
	await settle()
	assert.equal(s.ev.escalation.length, 0, 'two pre-link failures do not escalate')
	identity.link(PEER, PEER_LID)
	s.port.inject(encNode(PEER, 'F3'))
	await settle()
	assert.equal(s.ev.escalation.length, 1, 'the third consecutive failure escalates across the link')
	assert.equal(resets, 1, 'the escalation recovery resets the peer session')
	s.service.dispose()
})

test('HB-630 add. 2: a success under one form breaks the run recorded under the other', async () => {
	const identity = new IdentityMap()
	identity.link(PEER, PEER_LID)
	let failNext = true
	const s = makeService({
		identity,
		signal: {
			decryptFromPeer: async () => {
				if (failNext) {
					throw new SignalError('decrypt-failed', 'nope')
				}

				return buildMessageProto({ text: 'ok' })
			}
		}
	})
	s.port.inject(encNode(PEER_LID, 'G1'))
	await settle()
	s.port.inject(encNode(PEER_LID, 'G2'))
	await settle()
	failNext = false
	s.port.inject(encNode(PEER, 'G3'))
	await settle()
	assert.equal(s.ev.upsert.length, 1, 'the success commits')
	failNext = true
	s.port.inject(encNode(PEER_LID, 'G4'))
	await settle()
	s.port.inject(encNode(PEER_LID, 'G5'))
	await settle()
	assert.equal(s.ev.escalation.length, 0, 'two post-success failures do not escalate: the run was broken')
	s.port.inject(encNode(PEER, 'G6'))
	await settle()
	assert.equal(s.ev.escalation.length, 1, 'the third post-success failure escalates')
	s.service.dispose()
})
