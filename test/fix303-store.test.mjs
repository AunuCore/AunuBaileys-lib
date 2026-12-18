// Fix batch 3.0.3 regression tests for the store / migration /
// identity cluster:
// - HB-663: app-state-sync-key keyIds whose base64 contains `/` were
//   mis-decoded through the filename escape (`/` written as `__`),
//   losing or silently corrupting the key.
// - HB-670: migrated TOFU peer pins for device-0 / bare identifiers
//   landed under the bare name, a key the provider never queries.
// - HB-674: the sender-key converter took the OLDEST generation
//   (`_senderKeyStates[0]`) instead of the newest.
// - HB-680: the converter rejected every real 2.x sender-key file
//   (BufferJSON envelope shape) outright.
// - HB-711: SqlKeyValueStore cached a rejected CREATE TABLE promise
//   forever, wedging the store after one transient failure.
// - HB-717: the auth-state adapter accepted zero-length key material
//   at save and then threw corrupt-record at load.
// - HB-717 add. 1: InMemorySignalStore accepted the same zero-length
//   key material at save, diverging from the adapter (a stored 0-byte
//   TOFU pin fails every trust check for that peer).
// - HB-645 / SCAN-T4: the codec decoder had a depth cap but no cap on
//   the TOTAL node count of a frame.
// - HB-646 / SCAN-S2: SingleFileKeyValueStore wrote the auth file
//   without mode 0o600.
// - HB-649 / SCAN-I1: an unverified participant_alt claim could
//   displace an established LID<->PN mapping (identity swap).
// - HB-651 / SCAN-I3: IdentityMap.link() did not validate the shape
//   of the user parts it keyed on.
// - HB-652 / SCAN-X3: BlackBox shapes had no width cap and the byte
//   estimator understated real entry size several-fold.
// HB-650 / SCAN-I2 is NOT covered here: its site is the iq response
// routing in src/client/client.ts (pending-query table + routeNode),
// outside this cluster's file ownership — reported BLOCKED.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { BlackBoxRecorder } from '../dist/esm/diagnostics/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { decodeNode, encodeNode, MAX_TOTAL_NODES } from '../dist/esm/kernel/codec/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, SingleFileKeyValueStore, SqlKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
const GROUP = '120363012345678901@g.us'
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const prefixedPub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 0x05
	out.fill(fill, 1)
	return out
}

// HB-625 addendum 19 / HB-1004 addendum 150: save and migration
// boundaries prove pair consistency, so fixtures carry genuine
// pairs minted by a live provider.
const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuineProvider.identityKeyPair()
const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const throwsWithCode = (fn, code) => {
	assert.throws(fn, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

/** Run a conversion over a temp dir pre-filled with the fixture creds plus the given extra files. */
const convertWithFiles = async (files) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix303-store-'))
	try {
		await fs.writeFile(path.join(dir, 'creds.json'), await fs.readFile(FIXTURE_CREDS, 'utf8'))
		for (const [name, content] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), content)
		}

		return await convertLegacyAuthState(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

// ---- HB-663: app-state-sync-key keyId filename escaping ---------------------

test('HB-663: a keyId with one slash in its base64 migrates byte-exact', async () => {
	const keyIdBytes = new Uint8Array([0xeb, 0x05, 0x51, 0xfd, 0x26, 0xf4])
	assert.equal(b64(keyIdBytes), '6wVR/Sb0', 'fixture sanity: the base64 really contains a slash')
	const keyData = bytes(32, 0x42)
	const result = await convertWithFiles({
		'app-state-sync-key-6wVR__Sb0.json': JSON.stringify({ keyData: b64(keyData) })
	})
	const entry = result.report.find((item) => item.component.startsWith('app-state-sync-key/'))
	assert.equal(entry?.status, 'moved')
	assert.equal(result.appStateSyncKeys.length, 1)
	assert.deepEqual(new Uint8Array(result.appStateSyncKeys[0].keyIdBytes), keyIdBytes)
	assert.equal(result.appStateSyncKeys[0].keyId, '6wVR/Sb0', 'stored keyId is the true base64, not the escaped stem')
	assert.deepEqual(new Uint8Array(result.appStateSyncKeys[0].keyData), keyData)
})

test('HB-663: a keyId with four slashes migrates byte-exact, not silently corrupted', async () => {
	const keyIdBytes = new Uint8Array([0x05, 0x2e, 0xaa, 0xff, 0x5f, 0xf8, 0x2c, 0xf2, 0x7f, 0xfc, 0xdf, 0x17])
	assert.equal(b64(keyIdBytes), 'BS6q/1/4LPJ//N8X', 'fixture sanity: the base64 really contains four slashes')
	const result = await convertWithFiles({
		'app-state-sync-key-BS6q__1__4LPJ____N8X.json': JSON.stringify({ keyData: b64(bytes(32, 0x07)) })
	})
	const entry = result.report.find((item) => item.component.startsWith('app-state-sync-key/'))
	assert.equal(entry?.status, 'moved')
	assert.equal(result.appStateSyncKeys.length, 1)
	assert.deepEqual(new Uint8Array(result.appStateSyncKeys[0].keyIdBytes), keyIdBytes)
	assert.equal(result.appStateSyncKeys[0].keyId, 'BS6q/1/4LPJ//N8X')
})

test('HB-663: a base64url, unpadded keyId spelling is also accepted', async () => {
	const keyIdBytes = new Uint8Array([0xfb, 0xff, 0xfe, 0x01])
	const urlSpelling = Buffer.from(keyIdBytes).toString('base64url')
	assert.ok(!urlSpelling.includes('='), 'fixture sanity: unpadded')
	const result = await convertWithFiles({
		[`app-state-sync-key-${urlSpelling}.json`]: JSON.stringify({ keyData: b64(bytes(32, 0x09)) })
	})
	assert.equal(result.appStateSyncKeys.length, 1)
	assert.deepEqual(new Uint8Array(result.appStateSyncKeys[0].keyIdBytes), keyIdBytes)
})

// ---- HB-670: migrated peer pins land under the provider key -----------------

test('HB-670: device-0 and bare peer pins migrate to the canonical name.device key', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix303-store-'))
	try {
		const creds = JSON.parse(await fs.readFile(FIXTURE_CREDS, 'utf8'))
		creds.signedIdentityKey = {
			public: { type: 'Buffer', data: [...genuineIdentity.publicKey.slice(1)] },
			private: { type: 'Buffer', data: [...genuineIdentity.privateKey] }
		}
		creds.noiseKey = {
			public: { type: 'Buffer', data: [...genuineNoise.publicKey.slice(1)] },
			private: { type: 'Buffer', data: [...genuineNoise.privateKey] }
		}
		creds.signedPreKey = {
			keyId: genuineBundle.signedPreKey.keyId,
			keyPair: {
				public: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.publicKey.slice(1)] },
				private: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.privateKey] }
			},
			signature: { type: 'Buffer', data: [...genuineBundle.signedPreKey.signature] }
		}
		// HB-609 addendum 91: the save boundary refuses
		// non-canonical curve points — pin a genuine key.
		const key = { type: 'Buffer', data: [...genuineIdentity.publicKey] }
		creds.signalIdentities = [
			{ identifier: { name: '628333', deviceId: 0 }, identifierKey: key },
			{ identifier: '628444', identityKey: key },
			{ identifier: { name: '628222', deviceId: 5 }, identifierKey: key }
		]
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(
			result.peerIdentities.map((entry) => entry.identifier).sort(),
			['628222.5', '628333.0', '628444.0'],
			'device-0 keeps .0, a bare name defaults to .0 (HB-1027 add.10), device 5 is preserved'
		)

		const signalStore = new InMemorySignalStore()
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore })
		assert.ok(await signalStore.loadPeerIdentity('628333.0'), 'pin stored under the key the provider queries for device 0')
		assert.ok(await signalStore.loadPeerIdentity('628444.0'), 'pin stored under the key the provider queries for a bare identifier')
		assert.equal(await signalStore.loadPeerIdentity('628333'), undefined, 'no orphaned bare-name pin')
		assert.equal(await signalStore.loadPeerIdentity('628444'), undefined, 'no orphaned bare-name pin')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-674 + HB-680: sender-key generation choice and real file shape ------

// HB-975 addendum 61: the converter proves the signing pair
// per file, so the legacy states carry a genuine pair.
const genuineSigning = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const senderState = (keyId, fill) => ({
	senderKeyId: keyId,
	senderChainKey: { iteration: 3, seed: b64(bytes(32, fill)) },
	senderSigningKey: { public: b64(genuineSigning.publicKey), private: b64(genuineSigning.privateKey) },
	senderMessageKeys: []
})

test('HB-674: the converter migrates the NEWEST sender-key generation, not the oldest', async () => {
	const record = { _senderKeyStates: [senderState(11, 0x11), senderState(22, 0x22)] }
	const result = await convertWithFiles({
		[`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: JSON.stringify(record)
	})
	const entry = result.report.find((item) => item.component === `sender-key/${GROUP}`)
	assert.equal(entry?.status, 'moved')
	assert.equal(result.senderKeys.length, 1)
	assert.equal(result.senderKeys[0].state.keyId, 22, 'the tail generation is the current one')
	assert.deepEqual(new Uint8Array(result.senderKeys[0].state.chainKey), bytes(32, 0x22))
})

test('HB-680: a real 2.x BufferJSON-envelope sender-key file migrates (base64 data)', async () => {
	const states = [senderState(31, 0x31), senderState(32, 0x32)]
	const envelope = { type: 'Buffer', data: Buffer.from(JSON.stringify(states), 'utf8').toString('base64') }
	const result = await convertWithFiles({
		[`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: JSON.stringify(envelope)
	})
	const entry = result.report.find((item) => item.component === `sender-key/${GROUP}`)
	assert.equal(entry?.status, 'moved')
	assert.equal(result.senderKeys.length, 1)
	assert.equal(result.senderKeys[0].state.keyId, 32, 'the envelope decodes and the newest generation wins')
	assert.deepEqual(new Uint8Array(result.senderKeys[0].state.chainKey), bytes(32, 0x32))
})

test('HB-680: a BufferJSON envelope with numeric-array data also migrates', async () => {
	const states = [senderState(41, 0x41)]
	const envelope = { type: 'Buffer', data: [...Buffer.from(JSON.stringify(states), 'utf8')] }
	const result = await convertWithFiles({
		[`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: JSON.stringify(envelope)
	})
	const entry = result.report.find((item) => item.component === `sender-key/${GROUP}`)
	assert.equal(entry?.status, 'moved')
	assert.equal(result.senderKeys.length, 1)
	assert.equal(result.senderKeys[0].state.keyId, 41)
})

test('HB-680: a Buffer envelope whose payload is not JSON is still rejected, not moved', async () => {
	const envelope = { type: 'Buffer', data: Buffer.from('this is not json', 'utf8').toString('base64') }
	const result = await convertWithFiles({
		[`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: JSON.stringify(envelope)
	})
	const entry = result.report.find((item) => item.component === `sender-key/${GROUP}`)
	assert.equal(entry?.status, 'rejected')
	assert.equal(result.senderKeys.length, 0)
})

// ---- HB-711: SQL store retries CREATE TABLE after a transient failure -------

test('HB-711: SqlKeyValueStore retries table creation after one transient failure', async () => {
	let executes = 0
	const client = {
		async execute() {
			executes += 1
			if (executes === 1) {
				throw new Error('transient db down')
			}
		},
		async query() {
			return [{ k: 'a', v: '1' }]
		}
	}
	const store = new SqlKeyValueStore(client, 'sqlite')
	await assert.rejects(store.get('a'), /transient db down/)
	assert.equal(await store.get('a'), '1', 'the second operation retries the CREATE TABLE and succeeds')
	assert.equal(executes, 2, 'exactly one retry happened')
	await store.set('b', '2')
	assert.equal(executes, 3, 'once ready, no further CREATE TABLE is issued per operation')
})

// ---- HB-717: zero-length key material rejected at the save boundary ---------

test('HB-717: the adapter rejects zero-length key material at save', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const code = 'auth-state/invalid-record'
	const empty = new Uint8Array(0)

	await rejectsWithCode(auth.signalStore.savePeerIdentity('628111', empty), code)
	await rejectsWithCode(auth.signalStore.saveIdentity({ publicKey: empty, privateKey: bytes(32, 1) }), code)
	await rejectsWithCode(auth.signalStore.saveIdentity({ publicKey: prefixedPub(1), privateKey: empty }), code)
	await rejectsWithCode(auth.signalStore.savePreKey({ keyId: 1, keyPair: { publicKey: empty, privateKey: bytes(32, 1) } }), code)
	await rejectsWithCode(
		auth.signalStore.saveSignedPreKey({ keyId: 1, keyPair: { publicKey: prefixedPub(1), privateKey: bytes(32, 1) }, signature: empty }),
		code
	)

	assert.equal(await auth.signalStore.loadPeerIdentity('628111'), undefined, 'no poisoned empty pin was persisted')
	assert.equal(await auth.signalStore.loadIdentity(), undefined, 'no poisoned empty identity was persisted')

	// Control: well-formed material still round-trips.
	await auth.signalStore.savePeerIdentity('628111', prefixedPub(7))
	assert.deepEqual(new Uint8Array(await auth.signalStore.loadPeerIdentity('628111')), prefixedPub(7))
})

// ---- HB-717 addendum 1 ------------------------------------------------------

test('HB-717 add.1: InMemorySignalStore rejects zero-length key material on every save path', async () => {
	const store = new InMemorySignalStore()
	const code = 'signal/invalid-record'
	const empty = new Uint8Array(0)

	// Pre-fix all four saved, and the 0-byte values loaded back
	// (loadPreKey returning a 0-byte key; the 0-byte TOFU pin then
	// failing every trust check for the peer).
	await rejectsWithCode(store.saveIdentity({ publicKey: empty, privateKey: empty }), code)
	await rejectsWithCode(
		store.savePreKey({ keyId: 7, keyPair: { publicKey: empty, privateKey: bytes(32, 1) } }),
		code
	)
	await rejectsWithCode(
		store.saveSignedPreKey({
			keyId: 7,
			keyPair: { publicKey: bytes(33, 5), privateKey: bytes(32, 1) },
			signature: empty
		}),
		code
	)
	await rejectsWithCode(store.savePeerIdentity('peer@s.whatsapp.net', empty), code)

	assert.equal(await store.loadIdentity(), undefined, 'no poisoned empty identity was persisted')
	assert.equal(await store.loadPreKey(7), undefined, 'no poisoned empty pre-key was persisted')
	assert.equal(await store.loadSignedPreKey(7), undefined, 'no poisoned empty signed pre-key was persisted')
	assert.equal(await store.loadPeerIdentity('peer@s.whatsapp.net'), undefined, 'no poisoned empty pin was persisted')

	// Control: well-formed material still round-trips on all four
	// paths. Public keys carry the 33-byte prefixed form the
	// provider validates (HB-625 addendum 7 exact lengths), and
	// pairs are genuine (HB-625 addendum 19 consistency proof).
	await store.saveIdentity(genuineIdentity)
	assert.equal((await store.loadIdentity())?.publicKey.length, 33)
	await store.savePreKey({ keyId: 7, keyPair: genuineIdentity })
	assert.equal((await store.loadPreKey(7))?.keyPair.publicKey.length, 33)
	await store.saveSignedPreKey({
		keyId: 7,
		keyPair: genuineBundle.signedPreKey.keyPair,
		signature: genuineBundle.signedPreKey.signature
	})
	assert.equal((await store.loadSignedPreKey(7))?.signature.length, 64)
	await store.savePeerIdentity('peer@s.whatsapp.net', bytes(33, 5))
	assert.equal((await store.loadPeerIdentity('peer@s.whatsapp.net'))?.length, 33)
})

// ---- HB-645 / SCAN-T4: total node cap in the codec decoder ------------------

test('HB-645: a frame with more than MAX_TOTAL_NODES nodes is rejected with a structured error', () => {
	// Nested breadth: one node cannot declare 100k children (the wire
	// list header is 16-bit), so the total is built as 400 parents of
	// 300 children each — shallow depth, >100k nodes in total.
	const wide = {
		tag: 'iq',
		attrs: {},
		content: Array.from({ length: 400 }, () => ({
			tag: 'p',
			attrs: {},
			content: Array.from({ length: 300 }, () => ({ tag: 'x', attrs: {} }))
		}))
	}
	const frame = encodeNode(wide)
	throwsWithCode(() => decodeNode(frame), 'codec/node-count-exceeded')
})

test('HB-645: a broad but legitimate frame below the cap still decodes', () => {
	const node = { tag: 'iq', attrs: {}, content: Array.from({ length: 500 }, (_, i) => ({ tag: 'participant', attrs: { jid: `${i}@s.whatsapp.net` } })) }
	const decoded = decodeNode(encodeNode(node))
	assert.equal(decoded.content.length, 500)
})

// ---- HB-646 / SCAN-S2: single-file auth store writes with mode 0o600 --------

test('HB-646: the single-file auth store creates its file with mode 0o600', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix303-store-'))
	try {
		const file = path.join(dir, 'auth.json')
		const store = new SingleFileKeyValueStore(file)
		await store.set('k', 'v')
		const stat = await fs.stat(file)
		assert.equal(stat.mode & 0o777, 0o600, `auth file mode is ${(stat.mode & 0o777).toString(8)}, expected 600`)
		store.dispose()
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-646: a pre-existing loose-permission auth file is tightened on write', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix303-store-'))
	try {
		const file = path.join(dir, 'auth.json')
		await fs.writeFile(file, JSON.stringify({ version: 1, entries: {} }), { mode: 0o644 })
		await fs.chmod(file, 0o644)
		const store = new SingleFileKeyValueStore(file)
		await store.set('k', 'v')
		const stat = await fs.stat(file)
		assert.equal(stat.mode & 0o777, 0o600, `auth file mode is ${(stat.mode & 0o777).toString(8)}, expected 600`)
		store.dispose()
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-649 / SCAN-I1 + HB-651 / SCAN-I3: IdentityMap link discipline -------

test('HB-649: an unverified alt claim cannot displace an established mapping', () => {
	const map = new IdentityMap()
	map.link('628111@s.whatsapp.net', '628111@lid')
	assert.equal(map.linkAltClaim('628111@s.whatsapp.net', '628999@lid'), false, 'conflicting claim on the PN side is refused')
	assert.equal(map.linkAltClaim('628222@s.whatsapp.net', '628111@lid'), false, 'conflicting claim on the LID side is refused')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '628111@lid', 'the established mapping survives')
	assert.equal(map.pnFor('628111@lid'), '628111@s.whatsapp.net')
	assert.equal(map.pnFor('628999@lid'), undefined, 'the attacker LID was never linked')
})

test('HB-649: an alt claim records a fresh pair, and a later verified link can replace it', () => {
	const map = new IdentityMap()
	assert.equal(map.linkAltClaim('628333@s.whatsapp.net', '628333@lid'), true)
	assert.equal(map.lidFor('628333@s.whatsapp.net'), '628333@lid')
	// A second conflicting unverified claim still cannot displace the first.
	assert.equal(map.linkAltClaim('628333@s.whatsapp.net', '628444@lid'), false)
	// But a verified link outranks the unverified claim.
	map.link('628333@s.whatsapp.net', '628444@lid')
	assert.equal(map.lidFor('628333@s.whatsapp.net'), '628444@lid')
	assert.equal(map.pnFor('628333@lid'), undefined)
})

test('HB-651: link() rejects non-decimal user parts on either side', () => {
	const map = new IdentityMap()
	const code = 'identity/invalid-link'
	throwsWithCode(() => map.link('alice@s.whatsapp.net', '628111@lid'), code)
	throwsWithCode(() => map.link('628111@s.whatsapp.net', 'abc628123@lid'), code)
	throwsWithCode(() => map.link('111-628222@s.whatsapp.net', '628111@lid'), code)
	throwsWithCode(() => map.linkAltClaim('628111@s.whatsapp.net', 'not-a-lid@lid'), code)
	assert.equal(map.size, 0, 'no malformed mapping was stored')
	// Control: ordinary decimal users with a device suffix still link.
	map.link('628111:3@s.whatsapp.net', '628111@lid')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '628111@lid')
})

// ---- HB-652 / SCAN-X3: BlackBox shape width cap + honest byte estimator -----

test('HB-652: one entry shape is width-capped no matter how wide the payload is', () => {
	const recorder = new BlackBoxRecorder()
	const payload = {}
	for (let i = 0; i < 500; i++) {
		payload[`field${i}`] = i
	}

	const entry = recorder.record('generic', 'wide', payload)
	assert.ok(entry)
	assert.ok(Object.keys(entry.shape).length <= 64, `shape carries ${Object.keys(entry.shape).length} fields, expected at most 64`)
	recorder.dispose()
})

test('HB-652: the byte estimator no longer understates the stored entry size', () => {
	const recorder = new BlackBoxRecorder()
	const payload = {}
	for (let i = 0; i < 40; i++) {
		payload[`someFieldName${i}`] = `value-${i}`
	}

	const entry = recorder.record('generic', 'sized', payload)
	assert.ok(entry)
	const serializedSize = JSON.stringify(entry).length
	assert.ok(
		entry.byteEstimate >= serializedSize,
		`byteEstimate ${entry.byteEstimate} understates the serialized entry size ${serializedSize}`
	)
	recorder.dispose()
})

test('HB-652: the ring byte budget is honoured under the honest estimator', () => {
	const recorder = new BlackBoxRecorder({ maxBytes: 4096 })
	for (let i = 0; i < 50; i++) {
		recorder.record('generic', 'tick', { index: i, label: 'x'.repeat(20) })
	}

	const stats = recorder.stats()
	assert.ok(stats.estimatedBytes <= 4096, `estimatedBytes ${stats.estimatedBytes} exceeds the 4096 budget`)
	assert.ok(stats.evicted > 0, 'the budget actually evicted entries')
	recorder.dispose()
})
