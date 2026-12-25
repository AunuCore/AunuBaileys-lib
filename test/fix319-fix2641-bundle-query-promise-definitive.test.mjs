// fix2641 (HB-1056 addendum 10): a lawful bundle iq node
// inside a port.query Promise carrying definitive failure
// fields parsed into the peer bundle although the port
// stated the query failed. The Promise is judged before
// adoption, so the fetch fails exactly like an error-only
// answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const markedPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const bundleReply = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{
		tag: 'list',
		attrs: {},
		content: [{
			tag: 'user',
			attrs: { jid: PEER },
			content: [
				{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
				{
					tag: 'keys',
					attrs: {},
					content: [
						{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
						{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
						{
							tag: 'skey',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
								{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
								{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
							]
						}
					]
				}
			]
		}]
	}]
})

const makeService = (query) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: () => {},
		sendNodeTracked: async () => {},
		creds: () => ({ me: { id: SELF } }),
		onNode: () => () => {},
		query
	}
	const bus = new TypedBus()
	const ev = { bundleFailed: [] }
	bus.on('messages.bundle-fetch-failed', (event) => ev.bundleFailed.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { service, ev }
}

test('fix2641 control: a lawful bundle answer Promise with empty refusal fields parses', async () => {
	for (const fields of LAWFUL) {
		const rig = makeService(() => markedPromise(bundleReply(), fields))
		try {
			const bundle = await rig.service.fetchPeerBundle(PEER)
			assert.equal(bundle.registrationId, 4242, JSON.stringify(fields))
			assert.equal(rig.ev.bundleFailed.length, 0)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2641: a definitive bundle answer Promise fails the fetch', async () => {
	for (const fields of DEFINITIVE) {
		const rig = makeService(() => markedPromise(bundleReply(), fields))
		try {
			await assert.rejects(
				rig.service.fetchPeerBundle(PEER),
				(err) => err.code === 'messages/bundle-fetch-failed',
				JSON.stringify(fields)
			)
			assert.equal(rig.ev.bundleFailed.length, 1)
		} finally {
			rig.service.dispose()
		}
	}
})

test('fix2641 contrast: an error-only query answer keeps the bundle-fetch-failed verdict', async () => {
	const rig = makeService(async () => ({ error: 'refused' }))
	try {
		await assert.rejects(
			rig.service.fetchPeerBundle(PEER),
			(err) => err.code === 'messages/bundle-fetch-failed'
		)
		assert.equal(rig.ev.bundleFailed.length, 1)
	} finally {
		rig.service.dispose()
	}
})
