// fix322-syncd-resync-trigger.test.mjs — HB-1035 addendum 14,
// facet 3.
//
// Field evidence (13 Dec 2026 dive + Tenka stanza inventory):
// the healthy flow starts the app-state sync once the offline
// drain completes (and whenever fresh key material lands);
// v3 never fired the w:sync:app:state fetch at all, and its
// account_sync dirty-clean vouched for a sync that had never
// run. The core now fires the resync on registration, on ib
// offline (drain complete), on a landed key share and on a
// committed history chunk; applies snapshots/patches through
// the AppStatePatcher receive fold with full MAC
// verification; persists the adopted collection state in the
// credentials; and answers an account_sync dirty mark with
// the clean iq only after the resync succeeds (with no keys
// the legacy clean path stands, since no sync is possible).
//
// The rig plays the sync server with an independent oracle:
// HKDF key derivation (cross-checked against the exported
// deriveAppStateKeyMaterial), value/snapshot/patch MACs and
// the LT-hash fold reimplemented here from the recorded
// constructions with node:crypto, so a client that folds
// wrong fails verification exactly like a real server's
// payload would. Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { ProtoWriter, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { APP_STATE_COLLECTIONS, deriveAppStateKeyMaterial } from '../dist/esm/services/appstate.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const KEY_ID = Buffer.from('appstate-key-1', 'utf8')
const KEY_DATA = Buffer.from(Array.from({ length: 32 }, (_, i) => (0x2a + i * 13) & 0xff))
const HASH_WIDTH = 128

// ---- oracle: recorded constructions, reimplemented --------------------------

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

/** One sync record (SET) for an index, built the recorded way. */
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

const foldRecord = (state, record) => {
	const mapKey = record.indexMac.toString('base64')
	const previous = state.map.get(mapKey)
	let hash = state.hash
	if (previous) {
		hash = mixHash(hash, expandMac(previous), -1)
	}

	hash = mixHash(hash, expandMac(record.valueMac), 1)
	state.map.set(mapKey, record.valueMac)
	state.hash = hash
}

const freshServerState = () => ({ version: 0, hash: Buffer.alloc(HASH_WIDTH), map: new Map(), records: [] })

/** Server-side collection state: version 1 with one record, ready to snapshot. */
const seededServerState = (indexParts) => {
	const state = freshServerState()
	const record = recordFor(indexParts, 5, 1765000000000)
	foldRecord(state, record)
	state.records.push(record)
	state.version = 1
	return state
}

const snapshotBytesFor = (name, state, tamperMac = false) => {
	const mac = hmac256(oracleKeys.snapshotMacKey, Buffer.concat([state.hash, versionBytes(state.version), Buffer.from(name, 'utf8')]))
	if (tamperMac) {
		mac[0] ^= 0xff
	}

	const writer = new ProtoWriter().bytesField(1, versionMessage(state.version))
	for (const record of state.records) {
		writer.bytesField(2, record.bytes)
	}

	return writer.bytesField(3, mac).bytesField(4, keyIdMessage()).finish()
}

/** A patch carrying `records` onto `state`, advancing it to version + 1. */
const patchBytesFor = (name, state, records) => {
	const next = { version: state.version + 1, hash: Buffer.from(state.hash), map: new Map(state.map), records: [...state.records] }
	for (const record of records) {
		foldRecord(next, record)
		next.records.push(record)
	}

	const snapshotMac = hmac256(
		oracleKeys.snapshotMacKey,
		Buffer.concat([next.hash, versionBytes(next.version), Buffer.from(name, 'utf8')])
	)
	const patchMac = hmac256(
		oracleKeys.patchMacKey,
		Buffer.concat([snapshotMac, ...records.map((record) => record.valueMac), versionBytes(next.version), Buffer.from(name, 'utf8')])
	)
	const writer = new ProtoWriter().bytesField(1, versionMessage(next.version))
	for (const record of records) {
		writer.bytesField(2, new ProtoWriter().varintField(1, 0).bytesField(2, record.bytes).finish())
	}

	const bytes = writer.bytesField(4, snapshotMac).bytesField(5, patchMac).bytesField(6, keyIdMessage()).finish()
	return { bytes, next }
}

// ---- rig ---------------------------------------------------------------------

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

/**
 * The sync server: answers w:sync:app:state from the oracle
 * state. `server` maps collection name -> server state;
 * `behaviour` switches the failure legs.
 */
const makeRigScript = (server, behaviour = {}) => (node) => {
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

	if (node.attrs?.xmlns === 'w:sync:app:state') {
		if (behaviour.syncError) {
			return {
				tag: 'iq',
				attrs: { id: node.attrs.id, type: 'error', from: node.attrs.to ?? '@s.whatsapp.net' },
				content: [{ tag: 'error', attrs: { code: '500' } }]
			}
		}

		const requested = node.content[0].content ?? []
		const collections = requested.map((entry) => {
			const name = entry.attrs.name
			const state = server.get(name)
			const clientVersion = Number(entry.attrs.version ?? '0')
			if (entry.attrs.return_snapshot === 'true' || clientVersion === 0) {
				return {
					tag: 'collection',
					attrs: { name, version: String(state.version) },
					content: [{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(name, state, behaviour.tamperMac === true) }]
				}
			}

			if (clientVersion < state.version) {
				const delta = state.records.slice(1)
				const patch = patchBytesFor(name, { ...state, version: clientVersion, records: state.records.slice(0, 1) }, delta)
				return {
					tag: 'collection',
					attrs: { name, version: String(state.version) },
					content: [{ tag: 'patches', attrs: {}, content: [{ tag: 'patch', attrs: {}, content: patch.bytes }] }]
				}
			}

			return {
				tag: 'collection',
				attrs: { name, version: String(state.version) },
				content: [{ tag: 'patches', attrs: {}, content: [] }]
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

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 30000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

const seededServer = () => new Map(APP_STATE_COLLECTIONS.map((name) => [name, seededServerState(['archive', '628222'])]))

const keyRecord = () => ({
	keyId: KEY_ID.toString('base64'),
	keyData: KEY_DATA.toString('base64'),
	timestamp: 1765000000
})

const registeredCreds = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		...extra
	}
}

const startClient = async (server, behaviour, credsExtra = {}) => {
	const rig = await startFakeServer({ script: makeRigScript(server, behaviour) })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(credsExtra),
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	return { rig, client }
}

const syncIqs = (rig) => rig.receivedNodes.filter((node) => node.tag === 'iq' && node.attrs?.xmlns === 'w:sync:app:state')

const cleanIq = (rig, type = 'account_sync') =>
	rig.receivedNodes.find(
		(node) =>
			node.tag === 'iq' &&
			node.attrs?.xmlns === 'urn:xmpp:whatsapp:dirty' &&
			node.content?.[0]?.tag === 'clean' &&
			node.content[0].attrs?.type === type
	)

const pushDirty = (rig, timestamp) =>
	pushNode(rig, { tag: 'ib', attrs: {}, content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: String(timestamp) } }] })

test('HB-1035 add.14 facet 3: the oracle derivation matches the exported core derivation', () => {
	const material = deriveAppStateKeyMaterial(KEY_ID, KEY_DATA)
	assert.deepEqual(Buffer.from(material.indexKey), oracleKeys.indexKey)
	assert.deepEqual(Buffer.from(material.valueEncryptionKey), oracleKeys.valueEncryptionKey)
	assert.deepEqual(Buffer.from(material.valueMacKey), oracleKeys.valueMacKey)
	assert.deepEqual(Buffer.from(material.snapshotMacKey), oracleKeys.snapshotMacKey)
	assert.deepEqual(Buffer.from(material.patchMacKey), oracleKeys.patchMacKey)
})

test('HB-1035 add.14 facet 3: a landed key share fires the resync; the snapshot adopts and the dirty clean follows the sync', async () => {
	const server = seededServer()
	const rig = await startFakeServer({ script: makeRigScript(server) })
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
			// Batch 3.0.26 amendment (item 61, HB-974 add. 60):
			// companion device 1 in plain uint16 form.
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
		const phone = new EngineSignalProvider()
		const clientIdentity = await client.session.signal.identityKeyPair()
		const signed = await client.session.signal.generateSignedPreKey(1)
		const preKeys = await client.session.signal.generatePreKeys(1001, 1) // HB-976 add.4: the first bundle now publishes the absent-SPK mint at connect, issuing pre-keys 1..N; the rig bundle starts above the issued range.
		await phone.processPeerBundle('628111.1', {
			registrationId: await client.session.signal.registrationId(),
			identityKey: clientIdentity.publicKey,
			signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
			oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
		})
		const keyIdMessage = new ProtoWriter().bytesField(1, KEY_ID).finish()
		const keyDataMessage = new ProtoWriter().bytesField(1, KEY_DATA).varintField(3, 1765000000).finish()
		const key = new ProtoWriter().bytesField(1, keyIdMessage).bytesField(2, keyDataMessage).finish()
		const share = new ProtoWriter().bytesField(1, key).finish()
		const protocol = new ProtoWriter().varintField(2, 7).bytesField(7, share).finish()
		const shareProto = new ProtoWriter().bytesField(12, protocol).finish()
		const encrypted = await phone.encryptForPeer('628111.1', shareProto)
		rig.sendNode({
			tag: 'message',
			attrs: { from: '628111:0@s.whatsapp.net', id: 'SHARE-SYNC-1' },
			content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
		})

		await waitFor(() => syncIqs(rig).length >= 1, 'the resync iq after the key share')
		const firstSync = syncIqs(rig)[0]
		assert.equal(firstSync.attrs.type, 'set')
		const requested = firstSync.content[0].content
		assert.deepEqual(
			requested.map((entry) => entry.attrs.name),
			[...APP_STATE_COLLECTIONS],
			'all five collections requested'
		)
		for (const entry of requested) {
			assert.equal(entry.attrs.version, '0')
			assert.equal(entry.attrs.return_snapshot, 'true', 'version 0 asks for a snapshot')
		}

		await waitFor(() => client.creds()?.appStateCollections?.regular?.version === 1, 'snapshot adopted and persisted')
		for (const name of APP_STATE_COLLECTIONS) {
			assert.equal(client.creds().appStateCollections[name].version, 1, `${name} adopted at version 1`)
			assert.equal(
				client.creds().appStateCollections[name].hash,
				server.get(name).hash.toString('base64'),
				`${name} hash matches the oracle fold`
			)
		}

		// The dirty clean now vouches for a sync that ran: it
		// leaves after the sync iq, carrying the previous mark.
		await pushDirty(rig, 222)
		await waitFor(() => cleanIq(rig) !== undefined, 'the account_sync clean')
		assert.equal(cleanIq(rig).content[0].attrs.timestamp, '111', 'clean carries the previous persisted mark')
		const syncIndex = rig.receivedNodes.indexOf(firstSync)
		const cleanIndex = rig.receivedNodes.indexOf(cleanIq(rig))
		assert.ok(cleanIndex > syncIndex, 'the clean follows the resync it vouches for')
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 222, 'the new mark persisted')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 3: ib offline (drain complete) fires the resync from the persisted version', async () => {
	// HB-1035 addendum 60 (fix1739) restored the
	// registration resync trigger addendum 59 had
	// removed; drain completion alone still fires none.
	// The resync resumes from the persisted version.
	const server = seededServer()
	const { rig, client } = await startClient(server, {}, { appStateSyncKeys: [keyRecord()] })
	try {
		await pushDirty(rig, 222)
		await waitFor(() => client.creds()?.appStateCollections?.regular?.version === 1, 'dirty resync adopted')
		// Settle the dirty handling (its resync queue drained,
		// mark persisted) before the baseline: the restored
		// registration trigger can queue a second resync pass
		// behind the first, and that pass must not land inside
		// the drain window below.
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 222, 'dirty mark 222 handled')
		const before = syncIqs(rig).length
		await pushNode(rig, { tag: 'ib', attrs: {}, content: [{ tag: 'offline' }] })
		await new Promise((resolve) => setTimeout(resolve, 1000))
		assert.equal(syncIqs(rig).length, before, 'drain completion alone fires no resync')
		await pushDirty(rig, 333)
		await waitFor(() => syncIqs(rig).length > before, 'a resync iq after the dirty mark')
		const latest = syncIqs(rig).at(-1)
		for (const entry of latest.content[0].content) {
			assert.equal(entry.attrs.version, '1', 'the fetch resumes from the persisted version')
			assert.equal(entry.attrs.return_snapshot, 'false')
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 3: a failed resync withholds the account_sync clean and the mark', async () => {
	const server = seededServer()
	const { rig, client } = await startClient(server, { syncError: true }, {
		appStateSyncKeys: [keyRecord()],
		lastAccountSyncTimestamp: 111
	})
	try {
		await pushDirty(rig, 222)
		await waitFor(() => syncIqs(rig).length >= 1, 'the resync attempt')
		await new Promise((resolve) => setTimeout(resolve, 1000))
		assert.equal(cleanIq(rig), undefined, 'no clean vouches for a sync that failed')
		assert.equal(client.creds()?.lastAccountSyncTimestamp, 111, 'the mark is not persisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 3: without keys the fetch still leaves and the legacy clean stands (add.26)', async () => {
	// Addendum 26 superseded the keyless no-fetch gate: a
	// companion holding no app-state key must still send the
	// sync iq so the snapshot can name the key it needs (the
	// key request itself is fix324's coverage). Adoption
	// stays impossible without the key, and the dirty clean
	// keeps its legacy keyless behavior.
	const server = seededServer()
	const { rig, client } = await startClient(server, {}, { lastAccountSyncTimestamp: 111 })
	try {
		await pushNode(rig, { tag: 'ib', attrs: {}, content: [{ tag: 'offline' }] })
		await pushDirty(rig, 222)
		await waitFor(() => cleanIq(rig) !== undefined, 'the legacy clean')
		assert.ok(syncIqs(rig).length >= 1, 'the sync iq leaves even without key material')
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 222, 'the mark persisted')
		assert.equal(client.creds()?.appStateCollections?.regular_low, undefined, 'nothing adopted without the key')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 3: patches fold onto the persisted state and surface their actions', async () => {
	const server = seededServer()
	const { rig, client } = await startClient(server, {}, { appStateSyncKeys: [keyRecord()], lastAccountSyncTimestamp: 111 })
	try {
		// HB-1035 addendum 60 (fix1739): registration fires
		// a resync again; the dirty handling below still
		// draws its own clean once settled.
		await pushDirty(rig, 222)
		await waitFor(() => client.creds()?.appStateCollections?.regular?.version === 1, 'snapshot adopted')
		// Settle the first dirty's handling before the second
		// mark: marks fold onto one handling while a resync
		// is in flight, and a folded 333 would draw a single
		// clean instead of the two asserted below.
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 222, 'first dirty handled')
		// The server advances every collection to version 2
		// with a second record.
		for (const name of APP_STATE_COLLECTIONS) {
			const state = server.get(name)
			const patch = patchBytesFor(name, state, [recordFor(['mute', '628222'], 6, 1765000100000)])
			server.set(name, patch.next)
		}

		const events = []
		client.events.on('appstate-sync', (payload) => events.push(payload))
		await pushDirty(rig, 333)
		await waitFor(() => client.creds()?.appStateCollections?.regular?.version === 2, 'patch adopted at version 2')
		assert.equal(client.creds().appStateCollections.regular.hash, server.get('regular').hash.toString('base64'))
		const synced = events.find((payload) => payload.status === 'synced')
		assert.ok(synced, 'an appstate-sync event fired')
		const regular = synced.collections.find((entry) => entry.name === 'regular')
		assert.equal(regular.version, 2)
		assert.ok(
			regular.actions.some((action) => action.index[0] === 'mute' && action.index[1] === '628222'),
			'the patch action surfaced'
		)
		// The first dirty's clean carries 111; the patch sync's
		// clean (the second one) carries the mark persisted by
		// the first sync, 222.
		const cleans = () =>
			rig.receivedNodes.filter(
				(node) => node.tag === 'iq' && node.attrs?.xmlns === 'urn:xmpp:whatsapp:dirty' && node.content?.[0]?.tag === 'clean'
			)
		await waitFor(() => cleans().length >= 2, 'the clean after the patch resync')
		assert.equal(cleans().at(-1).content[0].attrs.timestamp, '222')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 3: a tampered snapshot MAC adopts nothing and withholds the clean', async () => {
	const server = seededServer()
	const { rig, client } = await startClient(server, { tamperMac: true }, {
		appStateSyncKeys: [keyRecord()],
		lastAccountSyncTimestamp: 111
	})
	try {
		await pushDirty(rig, 222)
		await waitFor(() => syncIqs(rig).length >= 2, 'the snapshot retry round')
		await new Promise((resolve) => setTimeout(resolve, 1000))
		assert.equal(cleanIq(rig), undefined, 'no clean for an unverifiable snapshot')
		assert.equal(client.creds()?.appStateCollections, undefined, 'nothing adopted from a tampered snapshot')
		assert.equal(client.creds()?.lastAccountSyncTimestamp, 111, 'the mark is not persisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
