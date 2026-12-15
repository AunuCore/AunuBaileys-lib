// Fix batch 3.0.5 regression tests for the store / auth-state /
// migration cluster:
// - HB-730: SingleFileKeyValueStore.loadMap() cached a rejected
//   loading promise forever — one transient non-content read failure
//   (EISDIR/EMFILE/EIO) wedged the store for its whole lifetime.
// - HB-755: two SingleFileKeyValueStore instances on one path each
//   rewrote the whole file from their stale cached snapshot, silently
//   dropping the other instance's records.
// - HB-756: one auth state's dispose() closed the SHARED single-file
//   backend, killing every sibling namespace on it.
// - HB-759: eviction hooks (BoundedMap.set, adapter enforceCap) fired
//   from inside the eviction loop with no re-entrancy guard — a hook
//   that writes an evicted entry back cascaded without bound.
// - HB-365 ADDENDUM faset v3: the single-file writer used tmp+rename
//   with no fsync — an OS crash could tear or roll back the creds
//   file even though the write reported success.
// - HB-732 (store-side facet): the adapter's savePairingWindow was a
//   raw set — two fire-and-forget writes landing out of order
//   silently refunded pairing attempts after a restart. The adapter
//   now applies the same monotonic guard as the pre-key high-water
//   mark. (The client-side write chain in src/client/client.ts is
//   outside this cluster's files and is reported separately.)
// - HB-739: the migration converter did not decode the canonical
//   legacy BufferJSON shape { type: 'Buffer', data: '<base64>' }, so
//   migrating any REAL legacy directory failed outright on creds.
// - HB-725 addendum 1: concurrent saves at a collection cap trimmed
//   from overlapping snapshots — one save's trim could evict the
//   record another in-flight save had just written, and the same
//   victim was counted twice.
// - HB-695 addendum 2 (adapter facet): the auth-state adapter did
//   not implement the SignalStore's optional retired sender-key id
//   slot, so the retired-id protection was in-memory only on this
//   backend and a restart forgot every retired id.
// Fully offline; temp dirs only.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { BoundedMap, MemoryAuthKeyValueStore, SingleFileKeyValueStore, makeAuthStateFromStore, useSingleFileAuthState } from '../dist/esm/store/index.js'

const execFileAsync = promisify(execFile)
const FIXTURE_DIR = new URL('./fixtures/migration/legacy-auth/', import.meta.url)
const GROUP = '120363012345678901@g.us'
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const bytes = (length, fill) => new Uint8Array(length).fill(fill)
// HB-625 addendum 19: adapter saves prove the record shape, so
// session saves below carry a genuine serialized session.
const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return sa.loadSession('628222.1')
}
const bufJson = (byteArray) => ({ type: 'Buffer', data: b64(byteArray) })

const tempDir = async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix305-store-'))
	t.after(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})
	return dir
}

const writeStoreFile = async (file, entries) => {
	await fs.writeFile(file, JSON.stringify({ version: 1, entries }), 'utf8')
}

// ---- HB-730: a rejected load is retried, not cached forever ----------------

test('HB-730: a transient non-content read failure does not wedge the store', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	// The path is momentarily a DIRECTORY: readFile fails with EISDIR,
	// a non-content failure that says nothing about the store data.
	await fs.mkdir(file)
	const store = new SingleFileKeyValueStore(file)
	// Batch 3.0.24 item 39/68 (HB-676 addendum 113): a direct-use
	// fs read failure no longer escapes as the raw EISDIR errno —
	// the store's own contract is the structured backend-failed
	// verdict on every surface. The HB-730 wedge assertion below
	// (the same instance recovers) is unchanged.
	await assert.rejects(store.get('k'), (err) => err.code === 'auth-state/backend-failed')

	// The path becomes a valid store file: the SAME instance must
	// retry the read instead of re-awaiting the rejected promise.
	await fs.rmdir(file)
	await writeStoreFile(file, { k: 'v' })
	assert.equal(await store.get('k'), 'v', 'the same instance recovers once the path is a valid file')
	await store.set('k2', 'v2')
	assert.equal(await store.get('k2'), 'v2', 'writes work on the recovered instance too')
	store.dispose()
})

test('HB-730: a corrupt file still fails every attempt, and recovers once fixed', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	await fs.writeFile(file, 'this is not json', 'utf8')
	const store = new SingleFileKeyValueStore(file)
	// Fail-loud on corrupt content is by design (F6-A) and must NOT
	// change: every attempt on the still-corrupt file rejects.
	await assert.rejects(store.get('k'), (err) => err.code === 'auth-state/corrupt-file')
	await assert.rejects(store.get('k'), (err) => err.code === 'auth-state/corrupt-file')
	// But the rejection is not cached either: fixing the file lets
	// the same instance load it.
	await writeStoreFile(file, { k: 'fixed' })
	assert.equal(await store.get('k'), 'fixed')
	store.dispose()
})

// ---- HB-755: two instances on one path keep each other's records -----------

test('HB-755: cross-instance writes on one path do not silently drop records', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	await writeStoreFile(file, { k0: 'v0' })
	const a = new SingleFileKeyValueStore(file)
	const b = new SingleFileKeyValueStore(file)
	// Both instances prime their cache from the startup file — the
	// normal shape that used to lose records.
	assert.equal(await a.get('k0'), 'v0')
	assert.equal(await b.get('k0'), 'v0')

	await a.set('k1', 'v1')
	await b.set('k2', 'v2')

	// Pre-fix the file ended up holding [k0, k2]: B rewrote the whole
	// file from its stale snapshot and k1 vanished without an error.
	const onDisk = JSON.parse(await fs.readFile(file, 'utf8'))
	assert.deepEqual(Object.keys(onDisk.entries).sort(), ['k0', 'k1', 'k2'], 'both instances\u2019 records survive on disk')
	assert.equal(onDisk.entries.k1, 'v1')
	assert.equal(onDisk.entries.k2, 'v2')

	const fresh = new SingleFileKeyValueStore(file)
	assert.equal(await fresh.get('k1'), 'v1', 'a fresh instance sees the record the other instance wrote')
	// And the stale-cache read coherence: A no longer serves a view
	// that hides B's write.
	assert.equal(await a.get('k2'), 'v2', 'instance A sees instance B\u2019s write after the file changed')
	a.dispose()
	b.dispose()
	fresh.dispose()
})

// ---- HB-756: disposing one auth state must not kill its siblings -----------

test('HB-756: dispose() of one namespace leaves sibling namespaces on the shared backend working', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	const backend = new SingleFileKeyValueStore(file)
	const stateA = makeAuthStateFromStore(backend, { namespace: 'a' })
	const stateB = makeAuthStateFromStore(backend, { namespace: 'b' })

	await stateB.signalStore.saveRegistrationId(4242)
	stateA.dispose()

	// Pre-fix stateA.dispose() disposed the shared backend, so this
	// save threw auth-state/closed even though B was never disposed.
	await stateB.signalStore.saveRegistrationId(4343)
	assert.equal(await stateB.signalStore.loadRegistrationId(), 4343, 'the sibling namespace still saves and loads')
	// The disposed state itself is closed, as documented.
	await assert.rejects(stateA.signalStore.loadRegistrationId(), (err) => err.code === 'auth-state/closed')
	stateB.dispose()
	backend.dispose()
})

test('HB-756: a factory-owned backend is still disposed with its auth state', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	const state = useSingleFileAuthState(file)
	await state.signalStore.saveRegistrationId(1111)
	state.dispose()
	// useSingleFileAuthState created the backend, so disposing the
	// auth state disposes it: raw access through state.store fails.
	await assert.rejects(state.store.get('default:registration-id'), (err) => err.code === 'auth-state/closed')
})

// ---- HB-759: eviction hooks cannot cascade ---------------------------------

test('HB-759: a BoundedMap onEvict hook that writes the evicted entry back cannot cascade', () => {
	let hookCalls = 0
	const map = new BoundedMap({
		maxEntries: 2,
		onEvict: (key, value) => {
			hookCalls += 1
			// The rescue/pin pattern: write the evicted entry back.
			map.set(key, value)
		}
	})
	map.set('a', 1)
	map.set('b', 2)
	// Pre-fix this single insert fired the hook 3792 times (until a
	// swallowed RangeError stopped it) and the inserted entry 'c'
	// was itself evicted by the cascade.
	map.set('c', 3)
	assert.equal(hookCalls, 1, 'exactly the one real eviction is notified')
	assert.equal(map.get('c'), 3, 'the just-inserted entry survives')
	assert.equal(map.size, 2, 'the map stays within its cap')
})

test('HB-759: an adapter onEvict hook that saves the evicted session back cannot loop forever', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const sessionText = await genuineSessionText()
	let hookCalls = 0
	let rescue
	const auth = makeAuthStateFromStore(backend, {
		onEvict: (eviction) => {
			hookCalls += 1
			// The hook receives the collection-prefixed inner key
			// ('session:<address>'); strip it to save the same record
			// back — the exact round-trip the ledger probe used.
			const address = eviction.key.slice('session:'.length)
			rescue = auth.signalStore.saveSession(address, sessionText)
		}
	})
	// Seed the session collection exactly to its 2000 cap directly
	// through the backend (adapter saves would trim as they go).
	const pad = (n) => `peer${String(n).padStart(4, '0')}`
	for (let i = 1; i <= 2000; i++) {
		await backend.set(`default:session:${pad(i)}`, 'blob')
	}

	// Pre-fix this save never settled: hook -> save -> evict -> hook
	// ping-ponged on microtasks forever, starving even timers.
	await auth.signalStore.saveSession('zz-new', sessionText)
	await rescue
	assert.equal(hookCalls, 1, 'the hook\u2019s own re-entrant eviction is not re-notified')
	assert.ok(await auth.signalStore.loadSession('zz-new'), 'the just-saved session survives')
	assert.ok(await auth.signalStore.loadSession(pad(1)), 'the rescued session is back')
	assert.equal(auth.evictionCounts().session, 2, 'both real evictions are counted, notified or not')
})

// ---- HB-365 ADDENDUM faset v3: the single-file writer fsyncs ---------------

test(
	'HB-365 addendum (faset v3): a single-file write fsyncs the temp file and the directory',
	{ skip: process.platform !== 'linux' && 'strace-based durability check is linux-only' },
	async (t) => {
		try {
			await execFileAsync('strace', ['-V'])
		} catch {
			t.skip('strace is not available in this environment')
			return
		}

		const dir = await tempDir(t)
		const file = path.join(dir, 'auth.json')
		const trace = path.join(dir, 'trace.log')
		const child = path.join(dir, 'child.mjs')
		await fs.writeFile(
			child,
			`import { SingleFileKeyValueStore } from ${JSON.stringify(new URL('../dist/esm/store/index.js', import.meta.url).href)}\n` +
				`const store = new SingleFileKeyValueStore(process.argv[2])\n` +
				`await store.set('k', 'v')\n` +
				`store.dispose()\n`,
			'utf8'
		)
		// One store.set in a traced child: pre-fix the trace contains
		// ZERO fsync/fdatasync calls; the fix syncs the temp file
		// before the rename and the directory after it.
		await execFileAsync('strace', ['-f', '-e', 'trace=fsync,fdatasync', '-o', trace, process.execPath, child, file], { timeout: 30000 })
		const log = await fs.readFile(trace, 'utf8')
		const syncs = log.match(/^(?:\d+\s+)?(?:fsync|fdatasync)\(/gm) ?? []
		assert.ok(syncs.length >= 2, `expected at least 2 fsync/fdatasync calls (temp file + directory), traced ${syncs.length}`)
		const onDisk = JSON.parse(await fs.readFile(file, 'utf8'))
		assert.equal(onDisk.entries.k, 'v', 'the synced write still lands as a valid store file')
	}
)

// ---- HB-732 (store facet): pairing-window writes are monotonic -------------

test('HB-732: a stale pairing-window write landing out of order does not refund attempts', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const started = 1700000000000
	// The in-order writes land REVERSED, as two fire-and-forget
	// persists on an async backend can: attempts=2 first, then the
	// stale attempts=1. Pre-fix the raw set stored attempts=1.
	await auth.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: started })
	await auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: started })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: started }, 'the stale write is ignored')

	// A write from an older window entirely is stale too.
	await auth.credsStore.savePairingWindow({ attempts: 5, windowStartedAt: started - 60000 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: started })

	// Forward progress in the same window still lands.
	await auth.credsStore.savePairingWindow({ attempts: 3, windowStartedAt: started })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 3, windowStartedAt: started })

	// A newer window (budget reset by expiry) lands, and the cleared
	// state a reset persists (windowStartedAt 0) is never treated as
	// stale — it must be able to cancel the stored window.
	await auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: started + 60000 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: started + 60000 })
	await auth.credsStore.savePairingWindow({ attempts: 0, windowStartedAt: 0 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 0, windowStartedAt: 0 }, 'the reset state lands')
	await auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: started + 120000 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: started + 120000 }, 'a fresh window after a reset lands')
})

// ---- HB-739: canonical BufferJSON base64 shape migrates --------------------

/** Rewrite one fixture byte value into the canonical legacy BufferJSON base64 shape. */
const toBufferJsonBase64 = (value) => {
	if (typeof value === 'string') {
		return { type: 'Buffer', data: value }
	}

	if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
		return { type: 'Buffer', data: Buffer.from(value.data).toString('base64') }
	}

	return value
}

const convertWithFiles = async (t, files) => {
	const dir = await tempDir(t)
	await fs.writeFile(path.join(dir, 'creds.json'), await fs.readFile(new URL('creds.json', FIXTURE_DIR), 'utf8'))
	for (const [name, content] of Object.entries(files)) {
		await fs.writeFile(path.join(dir, name), content)
	}

	return convertLegacyAuthState(dir)
}

test('HB-739: creds whose key fields are BufferJSON base64 objects migrate byte-exact', async (t) => {
	const fixture = JSON.parse(await fs.readFile(new URL('creds.json', FIXTURE_DIR), 'utf8'))
	// Exactly what the legacy writer put on disk: every byte field a
	// { type: 'Buffer', data: '<base64>' } object.
	const real = structuredClone(fixture)
	for (const pair of [real.noiseKey, real.signedIdentityKey, real.signedPreKey.keyPair, real.pairingEphemeralKeyPair]) {
		pair.public = toBufferJsonBase64(pair.public)
		pair.private = toBufferJsonBase64(pair.private)
	}

	real.signedPreKey.signature = toBufferJsonBase64(real.signedPreKey.signature)

	const control = await convertWithFiles(t, {})
	const dir = await tempDir(t)
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(real))
	// Pre-fix this threw migration/bad-creds on signedIdentityKey and
	// the WHOLE conversion failed before any component moved.
	const result = await convertLegacyAuthState(dir)
	assert.deepEqual(new Uint8Array(result.creds.identityKey.publicKey), new Uint8Array(control.creds.identityKey.publicKey))
	assert.deepEqual(new Uint8Array(result.creds.identityKey.privateKey), new Uint8Array(control.creds.identityKey.privateKey))
	assert.deepEqual(new Uint8Array(result.creds.noiseKey.publicKey), new Uint8Array(control.creds.noiseKey.publicKey))
	assert.deepEqual(new Uint8Array(result.creds.noiseKey.privateKey), new Uint8Array(control.creds.noiseKey.privateKey))
	assert.equal(result.creds.registrationId, control.creds.registrationId)
	assert.deepEqual(new Uint8Array(result.signedPreKey.keyPair.publicKey), new Uint8Array(control.signedPreKey.keyPair.publicKey))
	assert.deepEqual(new Uint8Array(result.signedPreKey.signature), new Uint8Array(control.signedPreKey.signature))
})

test('HB-739: a pre-key file in BufferJSON base64 shape migrates byte-exact', async (t) => {
	const fixture = JSON.parse(await fs.readFile(new URL('pre-key-1.json', FIXTURE_DIR), 'utf8'))
	const real = {
		keyPair: { public: toBufferJsonBase64(fixture.keyPair.public), private: toBufferJsonBase64(fixture.keyPair.private) }
	}
	const result = await convertWithFiles(t, { 'pre-key-9.json': JSON.stringify(real) })
	const entry = result.report.find((item) => item.component === 'pre-key/9')
	assert.equal(entry?.status, 'moved', 'pre-fix the file was rejected as carrying no usable key pair')
	const moved = result.preKeys.find((record) => record.keyId === 9)
	assert.ok(moved)
	// Expected bytes decoded straight from the fixture's own two
	// spellings: a plain base64 string and a numeric byte array.
	assert.deepEqual(new Uint8Array(moved.keyPair.publicKey), new Uint8Array(Buffer.from(fixture.keyPair.public, 'base64')))
	assert.deepEqual(new Uint8Array(moved.keyPair.privateKey), new Uint8Array(Buffer.from(fixture.keyPair.private.data)))
})

test('HB-739: a sender-key file with nested BufferJSON base64 material migrates', async (t) => {
	// Built the way the legacy store wrote it: the outer envelope AND
	// every nested byte field in BufferJSON base64 shape. The
	// signing pair is genuine (HB-975 addendum 61: the converter
	// proves the pair per file).
	const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const state = {
		senderKeyId: 51,
		senderChainKey: { iteration: 3, seed: bufJson(bytes(32, 0x51)) },
		senderSigningKey: { public: bufJson(signing.publicKey), private: bufJson(signing.privateKey) },
		senderMessageKeys: []
	}
	const envelope = { type: 'Buffer', data: b64(Buffer.from(JSON.stringify([state]), 'utf8')) }
	const result = await convertWithFiles(t, {
		[`sender-key-${GROUP}__628222@s.whatsapp.net.json`]: JSON.stringify(envelope)
	})
	const entry = result.report.find((item) => item.component === `sender-key/${GROUP}`)
	assert.equal(entry?.status, 'moved', 'pre-fix the nested seed failed to decode and the file was rejected')
	assert.equal(result.senderKeys.length, 1)
	assert.equal(result.senderKeys[0].state.keyId, 51)
	assert.deepEqual(new Uint8Array(result.senderKeys[0].state.chainKey), bytes(32, 0x51))
})

test('HB-725 add.1: concurrent saves at the session cap cannot evict each other\u2019s records', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const pad = (n) => `s${String(n).padStart(4, '0')}`
	for (let i = 0; i < 2000; i++) {
		await backend.set(`default:session:${pad(i)}`, 'blob')
	}

	// The ledger probe's interleaving: two concurrent saves of new
	// addresses at a full cap. Pre-fix both resolved successfully yet
	// 'a-new' was gone afterwards (the other call's trim deleted it)
	// and evictionCounts reported 4 evictions for 3 deletions.
	const sessionText = await genuineSessionText()
	await Promise.all([auth.signalStore.saveSession('a-new', sessionText), auth.signalStore.saveSession('z-new', sessionText)])
	assert.ok(await auth.signalStore.loadSession('a-new'), 'the first concurrent save\u2019s record survives')
	assert.ok(await auth.signalStore.loadSession('z-new'), 'the second concurrent save\u2019s record survives')
	assert.equal(await auth.signalStore.loadSession(pad(0)), undefined, 'the two oldest sessions are the victims')
	assert.equal(await auth.signalStore.loadSession(pad(1)), undefined)
	assert.equal(auth.evictionCounts().session, 2, 'exactly the two real evictions are counted — no double-counted victim')
	assert.equal((await backend.list('default:session:')).length, 2000, 'the collection ends exactly at its cap')
})

// ---- HB-695 addendum 2: retired sender-key ids persist via the adapter -----

test('HB-695 add.2: retired sender-key ids survive a restart over the same adapter backend', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const stateKey = '120363012345678901@g.us:628222@s.whatsapp.net'
	const before = makeAuthStateFromStore(backend)
	assert.equal(typeof before.signalStore.loadRetiredSenderKeyIds, 'function', 'the adapter implements the optional slot')
	await before.signalStore.saveRetiredSenderKeyIds(stateKey, [101, 102])
	assert.deepEqual(await before.signalStore.loadRetiredSenderKeyIds(stateKey), [101, 102])
	assert.equal(await before.signalStore.loadRetiredSenderKeyIds('120363012345678901@g.us:628999@s.whatsapp.net'), undefined, 'an unknown state key has no retired list')

	// A provider restart: a NEW auth state over the SAME backend.
	// Pre-fix the adapter had no slot at all, so the protection was
	// in-memory only and the restarted provider forgot both ids.
	const after = makeAuthStateFromStore(backend)
	assert.deepEqual(await after.signalStore.loadRetiredSenderKeyIds(stateKey), [101, 102], 'the retired ids are still loaded after the restart')

	// A later save replaces the list wholesale (the provider bounds
	// and owns the contents).
	await after.signalStore.saveRetiredSenderKeyIds(stateKey, [101, 102, 103])
	assert.deepEqual(await makeAuthStateFromStore(backend).signalStore.loadRetiredSenderKeyIds(stateKey), [101, 102, 103])
})

test('HB-695 add.2: retired sender-key ids are durable on the single-file backend', async (t) => {
	const dir = await tempDir(t)
	const file = path.join(dir, 'auth.json')
	const stateKey = '120363012345678901@g.us:628222@s.whatsapp.net'
	const first = useSingleFileAuthState(file)
	await first.signalStore.saveRetiredSenderKeyIds(stateKey, [7, 8])
	first.dispose()

	const second = makeAuthStateFromStore(new SingleFileKeyValueStore(file))
	assert.deepEqual(await second.signalStore.loadRetiredSenderKeyIds(stateKey), [7, 8], 'the ids reload from disk in a fresh store instance')
	second.dispose()
})

test('HB-695 add.2: retired sender-key id saves validate, and corrupt stored lists fail loud', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(auth.signalStore.saveRetiredSenderKeyIds('', [1]), (err) => err.code === 'auth-state/invalid-id')
	await assert.rejects(auth.signalStore.saveRetiredSenderKeyIds('k', 'nope'), (err) => err.code === 'auth-state/invalid-record')
	await assert.rejects(auth.signalStore.saveRetiredSenderKeyIds('k', [-1]), (err) => err.code === 'auth-state/invalid-id')
	await assert.rejects(auth.signalStore.saveRetiredSenderKeyIds('k', [1.5]), (err) => err.code === 'auth-state/invalid-id')
	assert.equal(await auth.signalStore.loadRetiredSenderKeyIds('k'), undefined, 'no invalid list was persisted')

	await backend.set('default:retired-sender-key-ids:bad', '["x"]')
	await assert.rejects(auth.signalStore.loadRetiredSenderKeyIds('bad'), (err) => err.code === 'auth-state/corrupt-record')
	await backend.set('default:retired-sender-key-ids:bad2', 'not json')
	await assert.rejects(auth.signalStore.loadRetiredSenderKeyIds('bad2'), (err) => err.code === 'auth-state/corrupt-record')
})

test('HB-739: a BufferJSON object whose data is not valid base64 is still rejected', async (t) => {
	const fixture = JSON.parse(await fs.readFile(new URL('creds.json', FIXTURE_DIR), 'utf8'))
	const broken = structuredClone(fixture)
	broken.noiseKey.public = { type: 'Buffer', data: '!!! not base64 !!!' }
	const dir = await tempDir(t)
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(broken))
	// The new branch validates shape like the plain-string branch:
	// malformed base64 decodes to nothing usable, never to a coercion.
	await assert.rejects(convertLegacyAuthState(dir), (err) => err.code === 'migration/bad-creds')
})
