// fix1362-skdm-deterministic-verdict-acks.test.mjs —
// HB-736 addendum 2 (batch 3.0.29 item 95): every
// processGroupDistribution failure in the SKDM branch
// declined the ack, including deterministic engine
// verdicts (signal/distribution-stale,
// signal/distribution-mismatch) whose identical bytes can
// never be accepted on redelivery — decline → redelivery
// decrypt-fails as replayed → recovery receipt → the same
// stale distribution re-sent → stale again. A deterministic
// verdict now acks away recorded (one dead letter, dedup +
// closing receipt); a transient failure still declines.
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

const distributionProto = buildMessageProto({
	senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([9, 9, 9]) }
})

const makeService = (distributionImpl) => {
	const state = { distributionCalls: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => distributionProto,
		decryptFromGroup: async () => distributionProto,
		processGroupDistribution: async (...args) => {
			state.distributionCalls += 1
			return distributionImpl(...args)
		},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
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
	const ev = { decryptFail: [], deadLetters: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.dead-letter', (event) => ev.deadLetters.push(event.entry))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service, state }
}

const stanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)

test('fix1362: a stale distribution acks away with one dead letter and never cycles', async () => {
	const s = makeService(async () => {
		throw new SignalError('distribution-stale', 'group distribution iteration is behind the stored chain')
	})
	try {
		const [first] = s.port.inject(stanza('SKDM-STALE-1'))
		const outcome = await first
		assert.notEqual(outcome, ACK_DECLINED, 'a deterministic verdict does not decline the ack')
		assert.equal(s.state.distributionCalls, 1)
		assert.equal(s.ev.decryptFail.length, 1, 'the failure is announced once')
		assert.equal(s.ev.decryptFail[0].code, 'signal/distribution-stale')
		assert.equal(s.service.deadLetters().length, 1, 'the loss is recorded as one dead letter')
		assert.equal(s.service.deadLetters()[0].errorCode, 'signal/distribution-stale')
		assert.equal(deliveryReceipts(s.port).length, 1, 'the closing receipt retires the stanza')

		// A redelivery (should the server still offer one)
		// is plain dedup: no reprocessing, no second dead
		// letter, no second failure event, no second receipt.
		const [second] = s.port.inject(stanza('SKDM-STALE-1'))
		await second
		assert.equal(s.state.distributionCalls, 1, 'the distribution is not reprocessed')
		assert.equal(s.service.deadLetters().length, 1, 'still exactly one dead letter')
		assert.equal(s.ev.decryptFail.length, 1, 'still exactly one failure event')
		assert.equal(deliveryReceipts(s.port).length, 1, 'no duplicate receipt')
	} finally {
		s.service.dispose()
	}
})

test('fix1362: a mismatched distribution acks away recorded too', async () => {
	const s = makeService(async () => {
		throw new SignalError('distribution-mismatch', 'group distribution does not match the stored chain')
	})
	try {
		const [first] = s.port.inject(stanza('SKDM-MISMATCH-1'))
		assert.notEqual(await first, ACK_DECLINED)
		assert.equal(s.service.deadLetters().length, 1)
		assert.equal(s.service.deadLetters()[0].errorCode, 'signal/distribution-mismatch')
		assert.equal(deliveryReceipts(s.port).length, 1)
	} finally {
		s.service.dispose()
	}
})

test('fix1362: a transient distribution failure still declines and records no dead letter', async () => {
	const s = makeService(async () => {
		throw new SignalError('store-unavailable', 'the signal store is briefly unreachable')
	})
	try {
		const [first] = s.port.inject(stanza('SKDM-TRANSIENT-1'))
		assert.equal(await first, ACK_DECLINED, 'a transient failure declines for redelivery')
		assert.equal(s.service.deadLetters().length, 0, 'no dead letter for a recoverable failure')
		assert.equal(deliveryReceipts(s.port).length, 0, 'no receipt retires an unprocessed distribution')
		assert.equal(s.ev.decryptFail.length, 1)
	} finally {
		s.service.dispose()
	}
})
