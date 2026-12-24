// fix2167 (HB-1056 addendum 8): an iq result node carrying
// the definitive failure fields beside lawful bundle
// material was processed into a session although the port
// stated the answer failed, while the type:'error'
// spelling refused. requireIqResult now refuses it as no
// usable response, so the bundle fetch fails without
// processing. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { requireIqResult } from '../dist/esm/services/iq.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const u32be = (value) => {
	const out = new Uint8Array(4)
	new DataView(out.buffer).setUint32(0, value)
	return out
}
const u24be = (value) => Uint8Array.of((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff)

const bundleReply = (fields = {}) => ({
	tag: 'iq',
	attrs: { id: 'q1', type: 'result', from: 's.whatsapp.net' },
	content: [
		{
			tag: 'list',
			attrs: {},
			content: [
				{
					tag: 'user',
					attrs: { jid: PEER },
					content: [
						{ tag: 'registration', attrs: {}, content: u32be(4242) },
						{ tag: 'type', attrs: {}, content: Uint8Array.of(5) },
						{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(3) },
						{
							tag: 'skey',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(1) },
								{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(4) },
								{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(5) }
							]
						},
						{
							tag: 'key',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(2) },
								{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(6) }
							]
						}
					]
				}
			]
		}
	],
	...fields
})

const makeService = (reply) => {
	let established = false
	let processed = 0
	const signal = {
		encryptForPeer: async () => {
			if (!established) {
				throw new SignalError('no-session', 'no session for the peer yet')
			}
			return { kind: 'pkmsg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {
			processed += 1
			established = true
		},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const sent = []
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) },
		sendNodeTracked: async (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		query: async () => reply
	}
	const bus = new TypedBus()
	const fetchFailures = []
	bus.on('messages.bundle-fetch-failed', (event) => fetchFailures.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { service, sent, fetchFailures, processedCount: () => processed }
}

test('fix2167 control: a lawful iq result passes the gate and establishes the session', async () => {
	assert.equal(requireIqResult(bundleReply(), 'peer-bundle-fetch').tag, 'iq')
	const rig = makeService(bundleReply())
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'IQ2167-C' })
		assert.equal(rig.processedCount(), 1)
		assert.equal(rig.sent.filter((node) => node.tag === 'message').length, 1)
		assert.equal(rig.fetchFailures.length, 0)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, fields] of [
	['an error field', { error: 'bundle fetch failed' }],
	['acknowledged false', { acknowledged: false }]
]) {
	test(`fix2167: an iq result with ${label} is refused and never processed`, async () => {
		assert.throws(
			() => requireIqResult(bundleReply(fields), 'peer-bundle-fetch'),
			(err) => err.code === 'iq/invalid-response'
		)
		const rig = makeService(bundleReply(fields))
		try {
			await assert.rejects(rig.service.send(PEER, { text: 'halo' }, { messageId: 'IQ2167-T' }))
			assert.equal(rig.processedCount(), 0)
			assert.equal(rig.sent.filter((node) => node.tag === 'message').length, 0)
			assert.ok(rig.fetchFailures.length >= 1, 'the fetch failure was announced')
			assert.equal(rig.fetchFailures[0].code, 'iq/invalid-response')
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2167 contrast: an iq type error answer refuses the same fetch', async () => {
	const reply = bundleReply()
	reply.attrs = { id: 'q1', type: 'error', from: 's.whatsapp.net' }
	assert.throws(() => requireIqResult(reply, 'peer-bundle-fetch'), (err) => err.code === 'iq/error')
	const rig = makeService(reply)
	try {
		await assert.rejects(rig.service.send(PEER, { text: 'halo' }, { messageId: 'IQ2167-X' }))
		assert.equal(rig.processedCount(), 0)
		assert.equal(rig.sent.filter((node) => node.tag === 'message').length, 0)
	} finally {
		rig.service.dispose()
	}
})
