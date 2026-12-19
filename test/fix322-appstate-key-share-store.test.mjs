// fix322-appstate-key-share-store.test.mjs — HB-1035 addendum 14,
// facet 2.
//
// Field evidence (13 Dec 2026 dive): the recorded healthy flow
// delivers the app-state mutation keys to the companion as a
// protocol message of type 7 (appStateSyncKeyShare); without
// those keys the companion can never run the app-state sync
// the server expects after login. v3 had no parse arm for the
// share and no key store at all, so the chain broke at its
// second link. The share now parses (catalog shape
// appStateSyncKeyShare, parse-only), the receive path hands
// the keys to the core key store before the commit point, and
// the records persist in the credentials
// (appStateSyncKeys / appStateCollections /
// companionEncStatic) through every store surface, surviving
// restart. A share whose key material the credentials
// boundary refuses (keyData not exactly 32 bytes) commits
// nothing and persists nothing — the redelivery re-offers
// the keys. Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, ProtoWriter, generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const ME_DEVICE_JID = '628111:1@s.whatsapp.net'
const PHONE_JID = '628111:0@s.whatsapp.net'
const KEY_ID = Buffer.from('appstate-key-1', 'utf8')
const KEY_DATA = Buffer.from(Array.from({ length: 32 }, (_, i) => (0x2a + i * 13) & 0xff))
const GOLDEN_HEX =
	'624210073a3e0a3c0a100a0e61707073746174652d6b65792d3112280a202a3744515e6b7885929facb9c6d3e0edfa0714212e3b4855626f7c8996a3b0bd18c086cfc906'

const waitFor = async (predicate, label, timeoutMs = 30000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}

	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}

	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}

	return replyIq(node)
}

/** A key-share proto: Message field 12, protocol type 7, share at field 7. */
const keyShareProtoBytes = (keyId, keyData, timestamp = 1765000000) => {
	const keyIdMessage = new ProtoWriter().bytesField(1, keyId).finish()
	const keyDataMessage = new ProtoWriter().bytesField(1, keyData).varintField(3, timestamp).finish()
	const key = new ProtoWriter().bytesField(1, keyIdMessage).bytesField(2, keyDataMessage).finish()
	const share = new ProtoWriter().bytesField(1, key).finish()
	const protocol = new ProtoWriter().varintField(2, 7).bytesField(7, share).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

/** One pre-key bundle for a provider: identity + signed pre-key + one one-time pre-key. */
const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: ME_DEVICE_JID, name: 'Rig User' }
	}
}

/**
 * A registered companion client (device 1 of 628111) with the
 * messages service started, plus a phone-side provider
 * (device 0) that can encrypt to it.
 */
const startPhoneRig = async (clientOptions = {}) => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false },
		...clientOptions
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const service = new MessagesService(client.session, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: async () => {}
	})
	service.start()
	const phone = new EngineSignalProvider()
	await phone.processPeerBundle('628111.1', await bundleFor(client.session.signal, 1001))
	return { rig, client, service, phone }
}

const pushShare = async (rig, phone, id, protoBytes) => {
	const encrypted = await phone.encryptForPeer('628111.1', protoBytes)
	rig.sendNode({
		tag: 'message',
		attrs: { from: PHONE_JID, id },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
	})
}

test('HB-1035 add.14 facet 2: the catalog golden vector parses to the key share and the shape has no encoder', () => {
	const parsed = parseMessageProto(Buffer.from(GOLDEN_HEX, 'hex'))
	const share = parsed.content.appStateSyncKeyShare
	assert.ok(share, 'the golden vector is a key share')
	assert.equal(share.keys.length, 1)
	assert.deepEqual(Buffer.from(share.keys[0].keyId), KEY_ID)
	assert.deepEqual(Buffer.from(share.keys[0].keyData), KEY_DATA)
	assert.equal(share.keys[0].timestamp, 1765000000)
	assert.throws(
		() => buildMessageProto({ appStateSyncKeyShare: { keys: [{ keyId: KEY_ID, keyData: KEY_DATA }] } }),
		(err) => err.code === 'content/unknown-shape',
		'the share is receive-only: no encoder'
	)
	// A type-7 protocol message without a usable share is an
	// unknown shape, never a silent drop.
	const emptyShare = new ProtoWriter()
		.bytesField(12, new ProtoWriter().varintField(2, 7).bytesField(7, new Uint8Array(0)).finish())
		.finish()
	assert.throws(() => parseMessageProto(emptyShare), (err) => err.code === 'content/unknown-shape')
})

test('HB-1035 add.14 facet 2: a phone key share persists into the credentials and commits its marker', async () => {
	const { rig, client, service, phone } = await startPhoneRig()
	try {
		await pushShare(rig, phone, 'SHARE-1', keyShareProtoBytes(KEY_ID, KEY_DATA))
		await waitFor(() => client.creds()?.appStateSyncKeys?.length === 1, 'key persisted in the credentials')
		const record = client.creds().appStateSyncKeys[0]
		assert.equal(record.keyId, KEY_ID.toString('base64'))
		assert.equal(record.keyData, KEY_DATA.toString('base64'))
		assert.equal(record.timestamp, 1765000000)
		const marker =
			service.messageStore.get(PHONE_JID, 'SHARE-1') ?? service.messageStore.get('628111@s.whatsapp.net', 'SHARE-1')
		assert.equal(marker?.appStateSyncKeyShare, true, 'the durable key-share marker committed')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 2: persisted keys survive a restart on the same credentials store', async () => {
	const credsStore = new MemoryCredsStore()
	const first = await startPhoneRig({ credsStore })
	try {
		await pushShare(first.rig, first.phone, 'SHARE-2', keyShareProtoBytes(KEY_ID, KEY_DATA))
		await waitFor(() => first.client.creds()?.appStateSyncKeys?.length === 1, 'key persisted before restart')
	} finally {
		first.service.dispose()
		await first.client.end().catch(() => {})
		await first.rig.close()
	}

	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.creds()?.appStateSyncKeys?.length, 1, 'the key store reloaded from persistence')
		assert.equal(client.creds().appStateSyncKeys[0].keyId, KEY_ID.toString('base64'))
		assert.equal(client.creds().appStateSyncKeys[0].keyData, KEY_DATA.toString('base64'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 2: a share with unusable key material persists nothing and the client stays live', async () => {
	const { rig, client, service, phone } = await startPhoneRig()
	try {
		// keyData of 16 bytes parses (the parse cap is 1024) but
		// the credentials boundary demands exactly 32: the
		// intake refuses structured, nothing persists, and the
		// message stays uncommitted for a redelivery.
		await pushShare(rig, phone, 'SHARE-BAD', keyShareProtoBytes(KEY_ID, Buffer.alloc(16, 0x2a)))
		await new Promise((resolve) => setTimeout(resolve, 750))
		assert.equal(client.creds()?.appStateSyncKeys, undefined, 'no key persisted from the refused share')
		assert.equal(client.session.state(), 'registered', 'the session survives the refused share')
		// A well-formed share afterwards still lands.
		await pushShare(rig, phone, 'SHARE-GOOD', keyShareProtoBytes(KEY_ID, KEY_DATA))
		await waitFor(() => client.creds()?.appStateSyncKeys?.length === 1, 'the well-formed share persists')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 2: key records, collection state and companion_enc_static round-trip every store surface', async () => {
	const creds = normalizeCredentials({
		...registeredCreds(),
		appStateSyncKeys: [{ keyId: KEY_ID.toString('base64'), keyData: KEY_DATA.toString('base64'), timestamp: 1765000000 }],
		appStateCollections: {
			regular: { version: 3, hash: Buffer.alloc(128).toString('base64'), indexValueMap: {} }
		},
		companionEncStatic: 'static-blob-1'
	})

	const memory = new MemoryCredsStore()
	await memory.save(creds)
	const memoryLoaded = await memory.load()
	assert.equal(memoryLoaded.appStateSyncKeys?.[0]?.keyData, KEY_DATA.toString('base64'))
	assert.equal(memoryLoaded.appStateCollections?.regular?.version, 3)
	assert.equal(memoryLoaded.companionEncStatic, 'static-blob-1')

	const backend = new MemoryAuthKeyValueStore()
	const first = makeAuthStateFromStore(backend)
	await first.credsStore.save(creds)
	const second = makeAuthStateFromStore(backend)
	const adapterLoaded = await second.credsStore.load()
	assert.equal(adapterLoaded.appStateSyncKeys?.[0]?.keyId, KEY_ID.toString('base64'))
	assert.equal(adapterLoaded.appStateCollections?.regular?.hash, Buffer.alloc(128).toString('base64'))
	assert.equal(adapterLoaded.companionEncStatic, 'static-blob-1')
})
