// fix1449 (HB-609 addendum 141): the retry-receipt
// stamp series split when a LID<->PN link was learned
// mid-series — the cap check read the new slot's
// empty series, the wire stamp restarted at 1, and
// one message drew ten recovery receipts and two
// dead letters against a five-unit cap. The series
// now reads the maximum across linked slots and
// writes the canonical key.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PN_PEER = '628222@s.whatsapp.net'
const LID_PEER = '628222@lid'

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

const makeService = () => {
	const plaintext = buildMessageProto({ text: 'hi' })
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			throw new SignalError('no-session', 'no session')
		},
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const identity = new IdentityMap()
	const port = {
		signal,
		identity,
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) handler(node)
		}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, service, identity }
}

const retryStamps = (port) =>
	port.sent
		.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
		.map((node) => (node.content ?? []).find((child) => child.tag === 'retry')?.attrs?.count)
const encNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('fix1449: a link learned mid-series continues the stamp series instead of restarting it', async () => {
	const s = makeService()
	try {
		for (let i = 0; i < 3; i += 1) {
			s.port.inject(encNode(LID_PEER, 'F1449-1'))
			await settle()
		}
		assert.deepEqual(retryStamps(s.port), ['1', '2', '3'], 'the LID-form series stamps 1, 2, 3')

		s.identity.link(PN_PEER, LID_PEER)
		for (let i = 0; i < 3; i += 1) {
			s.port.inject(encNode(PN_PEER, 'F1449-1'))
			await settle()
		}
		assert.deepEqual(retryStamps(s.port), ['1', '2', '3', '4', '5'], 'the PN-form deliveries continue the same series to the cap')
		assert.equal(s.service.deadLetters().length, 1, 'the capped series dead-letters exactly once')
		assert.equal(s.service.deadLetters()[0].errorCode, 'messages/recovery-receipt-limit')

		s.port.inject(encNode(PN_PEER, 'F1449-1'))
		await settle()
		assert.deepEqual(retryStamps(s.port), ['1', '2', '3', '4', '5'], 'no further receipt after the cap')
		assert.equal(s.service.deadLetters().length, 1, 'the cap verdict does not re-record')
	} finally {
		s.service.dispose()
	}
})

test('fix1449 control: a peer linked from the start stamps one series under either form', async () => {
	const s = makeService()
	try {
		s.identity.link(PN_PEER, LID_PEER)
		s.port.inject(encNode(LID_PEER, 'F1449-C1'))
		await settle()
		s.port.inject(encNode(PN_PEER, 'F1449-C1'))
		await settle()
		s.port.inject(encNode(LID_PEER, 'F1449-C1'))
		await settle()
		assert.deepEqual(retryStamps(s.port), ['1', '2', '3'])
	} finally {
		s.service.dispose()
	}
})
