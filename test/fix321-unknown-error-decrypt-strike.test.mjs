// Fix 3.0.21 regression tests — HB-609 addendum 68: an
// unclassified provider throw (a raw Error from a host-supplied
// SignalProvider, surfaced as messages/unknown-error) counted as a
// decrypt strike. Three raw host failures reset a healthy session
// and discarded its TOFU pin — the exact infrastructure-failure
// hazard HB-660 addendum 1 excluded for signal/store-failed. The
// unknown-error class is now non-strike: surfaced, never counted,
// never reset. Genuine classified decrypt failures still strike.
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
const GROUP = '120363001@g.us'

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

test('HB-609 add. 68: three raw provider throws surface but never strike or reset', async () => {
	let resets = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new Error('host provider exploded')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	for (const id of ['U1', 'U2', 'U3', 'U4']) {
		s.port.inject(encNode({ from: PEER, id }))
		await settle()
	}

	assert.equal(s.ev.decryptFail.length, 4, 'every failure still surfaces')
	assert.ok(s.ev.decryptFail.every((event) => event.code === 'messages/unknown-error'))
	assert.equal(s.ev.escalation.length, 0, 'no escalation from unclassified throws')
	assert.equal(resets, 0, 'the healthy session and its pin survive')
	assert.equal(retryReceipts(s.port).length, 0, 'no recovery receipt for a host failure')
	s.service.dispose()
})

test('HB-609 add. 68: raw group throws are non-strike too', async () => {
	const s = makeService({
		signal: {
			decryptFromGroup: async () => {
				throw new Error('host provider exploded')
			}
		}
	})
	for (const id of ['U1', 'U2', 'U3']) {
		s.port.inject(encNode({ from: GROUP, participant: PEER, id }))
		await settle()
	}

	assert.equal(s.ev.escalation.length, 0)
	s.service.dispose()
})

test('HB-609 add. 68 control: classified decrypt failures still strike and recover', async () => {
	let resets = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('decrypt-failed', 'genuine')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	for (const id of ['U1', 'U2', 'U3']) {
		s.port.inject(encNode({ from: PEER, id }))
		await settle()
	}

	assert.equal(s.ev.escalation.length, 1, 'the genuine failure run still escalates')
	assert.equal(resets, 1)
	s.service.dispose()
})
