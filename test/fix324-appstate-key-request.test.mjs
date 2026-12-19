// fix324-appstate-key-request.test.mjs — HB-1035 addendum 26.
//
// Field evidence (15 Dec 2026, npm 3.0.23 diag): a registered
// session received success and every housekeeping query
// resolved, yet the server never sent dirty/offline_preview/
// key-share, no w:sync:app:state iq ever left, ping went
// unanswered and the server closed at 55 s. The resync was
// keys-gated end to end (triggerAppStateResync ->
// appStateKeysAvailable; fetchCollections requireKeys threw
// before any wire traffic) and no appStateSyncKeyRequest
// existed in the tree, so a fresh companion holding no
// app-state keys could never start the syncd chain.
//
// The fetch now runs keyless: collections naming an unheld
// key report its keyId in missingKeyIds, the core hands those
// ids to the messages service once per id per session, and
// the service sends an appStateSyncKeyRequest protocol
// message (type 7, field 8) to the primary. The share landing
// re-fires the resync, which then adopts. Fully offline: the
// rig plays the sync server with the same independent oracle
// as fix322-syncd-resync-trigger.

import assert from 'node:assert/strict'
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { ProtoWriter, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { APP_STATE_COLLECTIONS, AppStatePatcher } from '../dist/esm/services/appstate.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const KEY_ID = Buffer.from('appstate-key-1', 'utf8')
const KEY_DATA = Buffer.from(Array.from({ length: 32 }, (_, i) => (0x2a + i * 13) & 0xff))
const HASH_WIDTH = 128

// ---- oracle (same recorded constructions as fix322) --------------------------

const derived = Buffer.from(hkdfSync('sha256', KEY_DATA, Buffer.alloc(32), Buffer.from('WhatsApp Mutation Keys', 'utf8'), 160))
const oracleKeys = {
	indexKey: derived.subarray(0, 32),
	valueEncryptionKey: derived.subarray(32, 64),
	valueMacKey: derived.subarray(64, 96),
	snapshotMacKey: derived.subarray(96, 128),
	patchMacKey: derived.subarray(128, 160)
}

const hmac256 = (key, data) => createHmac('sha256', key).update(data).digest()
const hmac512Trunc32 = (key, data) => createHmac('sha512', key).update(data).digest().subarray(0, 32)

const versionBytes = (version) => {
	const out = Buffer.alloc(8)
	out.writeUInt32BE(version >>> 0, 4)
	return out
}

const valueMacFor = (operationByte, encValue) => {
	const keyDataMac = Buffer.concat([Buffer.from([operationByte]), KEY_ID])
	const trailer = Buffer.alloc(8)
	trailer.writeBigUInt64BE(BigInt(keyDataMac.length))
	return hmac512Trunc32(oracleKeys.valueMacKey, Buffer.concat([keyDataMac, encValue, trailer]))
}

const expandMac = (valueMac) => Buffer.from(hkdfSync('sha256', valueMac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), HASH_WIDTH))

const mixHash = (hash, expanded, sign) => {
	const out = Buffer.alloc(HASH_WIDTH)
	for (let limb = 0; limb < HASH_WIDTH / 2; limb += 1) {
		const value = (hash.readUInt16LE(limb * 2) + sign * expanded.readUInt16LE(limb * 2)) & 0xffff
		out.writeUInt16LE(value, limb * 2)
	}

	return out
}

const keyIdMessage = () => new ProtoWriter().bytesField(1, KEY_ID).finish()
const versionMessage = (version) => new ProtoWriter().varintField(1, version).finish()

const recordFor = (indexParts, actionField, timestampMs) => {
	const indexBytes = Buffer.from(JSON.stringify(indexParts), 'utf8')
	const indexMac = hmac256(oracleKeys.indexKey, indexBytes)
	const actionInner = new ProtoWriter().boolField(1, true).finish()
	const actionValue = new ProtoWriter().varintField(1, timestampMs).bytesField(actionField, actionInner).finish()
	const syncActionData = new ProtoWriter().bytesField(1, indexBytes).bytesField(2, actionValue).finish()
	const iv = Buffer.alloc(16, 0x11)
	const cipher = createCipheriv('aes-256-cbc', oracleKeys.valueEncryptionKey, iv)
	const encValue = Buffer.concat([iv, cipher.update(syncActionData), cipher.final()])
	const valueMac = valueMacFor(0x01, encValue)
	const bytes = new ProtoWriter()
		.bytesField(1, new ProtoWriter().bytesField(1, indexMac).finish())
		.bytesField(2, new ProtoWriter().bytesField(1, Buffer.concat([encValue, valueMac])).finish())
		.bytesField(3, keyIdMessage())
		.finish()
	return { bytes, indexMac, valueMac }
}

const seededServerState = (indexParts) => {
	const state = { version: 0, hash: Buffer.alloc(HASH_WIDTH), map: new Map(), records: [] }
	const record = recordFor(indexParts, 5, 1765000000000)
	const mapKey = record.indexMac.toString('base64')
	state.hash = mixHash(state.hash, expandMac(record.valueMac), 1)
	state.map.set(mapKey, record.valueMac)
	state.records.push(record)
	state.version = 1
	return state
}

const snapshotBytesFor = (name, state) => {
	const mac = hmac256(oracleKeys.snapshotMacKey, Buffer.concat([state.hash, versionBytes(state.version), Buffer.from(name, 'utf8')]))
	const writer = new ProtoWriter().bytesField(1, versionMessage(state.version))
	for (const record of state.records) {
		writer.bytesField(2, record.bytes)
	}

	return writer.bytesField(3, mac).bytesField(4, keyIdMessage()).finish()
}

const seededServer = () => {
	const server = new Map()
	for (const name of APP_STATE_COLLECTIONS) {
		server.set(name, seededServerState(['mute', '628111@s.whatsapp.net']))
	}

	return server
}

const u32be = (value) => {
	const out = new Uint8Array(4)
	new DataView(out.buffer).setUint32(0, value)
	return out
}

const u24be = (value) => Uint8Array.of((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff)

const rawKey = (key) => (key.length === 33 && key[0] === 0x05 ? key.subarray(1) : key)

const bundleFor = async (provider) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(1, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const bundleReply = (node, jid, bundle) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' },
	content: [
		{
			tag: 'list',
			attrs: {},
			content: [
				{
					tag: 'user',
					attrs: { jid },
					content: [
						{ tag: 'registration', attrs: {}, content: u32be(bundle.registrationId) },
						{ tag: 'type', attrs: {}, content: Uint8Array.of(5) },
						{ tag: 'identity', attrs: {}, content: rawKey(bundle.identityKey) },
						{
							tag: 'skey',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(bundle.signedPreKey.keyId) },
								{ tag: 'value', attrs: {}, content: rawKey(bundle.signedPreKey.publicKey) },
								{ tag: 'signature', attrs: {}, content: bundle.signedPreKey.signature }
							]
						},
						{
							tag: 'key',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(bundle.oneTimePreKey.keyId) },
								{ tag: 'value', attrs: {}, content: rawKey(bundle.oneTimePreKey.publicKey) }
							]
						}
					]
				}
			]
		}
	]
})

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const makeRigScript = (server, phoneBundle) => (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	// The key request is a 1:1 send to the primary device; the
	// send path fetches its bundle over the encrypt iq first.
	if (node.attrs?.xmlns === 'encrypt') {
		const keyNode = Array.isArray(node.content) ? node.content.find((child) => child.tag === 'key') : undefined
		if (keyNode?.attrs?.jid === '628111@s.whatsapp.net') {
			return bundleReply(node, keyNode.attrs.jid, phoneBundle)
		}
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

	if (node.attrs?.xmlns === 'w:sync:app:state') {
		const requested = node.content[0].content ?? []
		const collections = requested.map((entry) => {
			const name = entry.attrs.name
			const state = server.get(name)
			return {
				tag: 'collection',
				attrs: { name, version: String(state.version) },
				content: [{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(name, state) }]
			}
		})
		return replyIq(node, [{ tag: 'sync', attrs: {}, content: collections }])
	}

	return replyIq(node)
}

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

const syncIqs = (rig) => rig.receivedNodes.filter((node) => node.tag === 'iq' && node.attrs?.xmlns === 'w:sync:app:state')
const outboundMessages = (rig) => rig.receivedNodes.filter((node) => node.tag === 'message')

// ---- tests -------------------------------------------------------------------

test('HB-1035 add.26: appStateSyncKeyRequest encodes as protocol type 7 field 8 and parses back', () => {
	const bytes = buildMessageProto({ appStateSyncKeyRequest: { keyIds: [KEY_ID] } })
	const parsed = parseMessageProto(bytes)
	assert.deepEqual(parsed.content.appStateSyncKeyRequest.keyIds.map((id) => Buffer.from(id).toString('utf8')), ['appstate-key-1'])
	assert.throws(() => buildMessageProto({ appStateSyncKeyRequest: { keyIds: [] } }), /keyIds/)
})

test('HB-1035 add.26: a keyless fetch still sends the iq and reports the missing keyId', async () => {
	const server = seededServer()
	let queries = 0
	const port = {
		query: async (node) => {
			queries += 1
			const requested = node.content[0].content ?? []
			return {
				tag: 'iq',
				attrs: { id: node.attrs.id, type: 'result' },
				content: [
					{
						tag: 'sync',
						attrs: {},
						content: requested.map((entry) => ({
							tag: 'collection',
							attrs: { name: entry.attrs.name, version: '1' },
							content: [{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(entry.attrs.name, server.get(entry.attrs.name)) }]
						}))
					}
				]
			}
		}
	}
	const patcher = new AppStatePatcher(port)
	const result = await patcher.fetchCollections(['regular_low'])
	assert.equal(queries, 1, 'the fetch iq left despite zero keys')
	assert.deepEqual(result.missingKeyIds.map((id) => Buffer.from(id).toString('utf8')), ['appstate-key-1'])
	assert.deepEqual(result.failed, ['regular_low'])
	assert.equal(result.collections[0].snapshotApplied, false, 'nothing adopted without the key')
	patcher.dispose()
})

test('HB-1035 add.26: keyless login fetches, requests the key once, and adopts after the share', async () => {
	const server = seededServer()
	const phone = new EngineSignalProvider()
	const phoneBundle = await bundleFor(phone)
	const rig = await startFakeServer({ script: makeRigScript(server, phoneBundle) })
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '628111:1@s.whatsapp.net', name: 'Rig User' },
			lastAccountSyncTimestamp: 111
		},
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const service = new MessagesService(client.session, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: async () => {}
	})
	service.start()
	try {
		const clientIdentity = await client.session.signal.identityKeyPair()
		const signed = await client.session.signal.generateSignedPreKey(1)
		const preKeys = await client.session.signal.generatePreKeys(1001, 1) // HB-976 add.4: the first bundle now publishes the absent-SPK mint at connect, issuing pre-keys 1..N; the rig bundle starts above the issued range.
		await phone.processPeerBundle('628111.1', {
			registrationId: await client.session.signal.registrationId(),
			identityKey: clientIdentity.publicKey,
			signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
			oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
		})
		// The companion holds no session with the primary yet:
		// the key-request send establishes one through the
		// bundle fetch the rig answers above.

		// The keyless resync fetches and reports the missing
		// key; the service sends exactly one request message
		// to the primary naming it. HB-1035 addendum 59: the
		// fetch rides the server's dirty mark, not login.
		rig.sendNode({
			tag: 'ib',
			attrs: {},
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }]
		})
		await waitFor(() => syncIqs(rig).length >= 1, 'the keyless resync iq')
		await waitFor(() => outboundMessages(rig).length >= 1, 'the key request message')
		const requestNode = outboundMessages(rig)[0]
		assert.equal(requestNode.attrs.to, '628111@s.whatsapp.net', 'request addressed to the primary')
		const enc = requestNode.content.find((child) => child.tag === 'enc')
		const plaintext = await phone.decryptFromPeer('628111.1', enc.attrs.type, enc.content)
		const parsed = parseMessageProto(plaintext)
		assert.deepEqual(
			parsed.content.appStateSyncKeyRequest.keyIds.map((id) => Buffer.from(id).toString('utf8')),
			['appstate-key-1'],
			'the request names the missing key'
		)

		// A second resync trigger does not re-request the
		// same id this session.
		rig.sendNode({
			tag: 'ib',
			attrs: {},
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '333' } }]
		})
		await waitFor(() => syncIqs(rig).length >= 2, 'the second resync iq')
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.equal(outboundMessages(rig).length, 1, 'one request per keyId per session')

		// The primary answers with the share; the resync
		// re-fires and adopts the snapshot.
		const keyIdMsg = new ProtoWriter().bytesField(1, KEY_ID).finish()
		const keyDataMsg = new ProtoWriter().bytesField(1, KEY_DATA).varintField(3, 1765000000).finish()
		const key = new ProtoWriter().bytesField(1, keyIdMsg).bytesField(2, keyDataMsg).finish()
		const share = new ProtoWriter().bytesField(1, key).finish()
		const protocol = new ProtoWriter().varintField(2, 6).bytesField(7, share).finish()
		const shareProto = new ProtoWriter().bytesField(12, protocol).finish()
		const encrypted = await phone.encryptForPeer('628111.1', shareProto)
		rig.sendNode({
			tag: 'message',
			attrs: { from: '628111:0@s.whatsapp.net', id: 'SHARE-324-1' },
			content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
		})
		await waitFor(() => client.creds()?.appStateCollections?.regular?.version === 1, 'snapshot adopted after the share')
		for (const name of APP_STATE_COLLECTIONS) {
			assert.equal(client.creds().appStateCollections[name].version, 1, `${name} adopted at version 1`)
		}
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})
