// fix314-g-auth.test.mjs — Batch G regression tests for release
// 3.0.14 (auth-state / store / migration cluster):
// - HB-975 add. 1: applyMigration validated only the containers;
//   null collection entries threw raw TypeErrors after partial
//   writes and a poisoned signed pre-key was stored verbatim.
// - HB-991: the migration converter did not dedup app-state sync
//   keys, so two filename spellings of one key id both moved.
// - HB-923 add. 1: a malformed signed-pre-key keyId was silently
//   fabricated as 1 and reported moved.
// - HB-995: RedisKeyValueStore.list treated the prefix as a glob.
// - HB-725 add. 3: a partial enforceCap delete failure dropped
//   the already-deleted victims from hook + counts.
// - HB-717 add. 2: 0-byte accountDetails saved but never loaded.
// - HB-1004 add. 2/9: caller records/arrays mutated while queued
//   or awaited were stored under the original key / lost silently.
// - HB-975 add. 2: applyMigration target method shapes were not
//   validated before writes.
// - HB-1008: SingleFileKeyValueStore.loadMap ignored the key/value
//   caps, wedging clearAll on one oversized file entry.
// - HB-676 add. 22: an async onEvict hook's rejection was
//   unhandled in all three stores.
// - HB-1004 add. 12/18/22/27/32/39: getters changing between a
//   validation read and a use read defeated guards across
//   BoundedMap, creds normalization/snapshot, the auth adapter,
//   backend clients, and applyMigration. Every site now reads
//   once into a local and validates + uses that local.
// Fully offline; temp dirs only.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// HB-625 addendum 19: saves prove the record shape, so valid
// saves below carry a genuine serialized session.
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
	return sa.loadSession('628222.0')
}
const SESSION_TEXT = await genuineSessionText()
import {
	BoundedMap,
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	RedisKeyValueStore,
	SingleFileKeyValueStore,
	SqlKeyValueStore,
	makeAuthStateFromStore,
	useSingleFileAuthState
} from '../dist/esm/store/index.js'

const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const b64 = (value) => Buffer.from(value).toString('base64')
// HB-625 addendum 19: save/migration boundaries prove pair
// consistency, so the fill-keyed pairs below are genuine
// pairs from a donor pool (copies — tests mutate them).
const poolDonor = new EngineSignalProvider(new InMemorySignalStore())
const genuinePool = (await poolDonor.generatePreKeys(1000, 32)).map((record) => record.keyPair)
const poolPair = (fill) => genuinePool[Math.abs(fill) % genuinePool.length]
const pair = (fill) => ({
	publicKey: new Uint8Array(poolPair(fill).publicKey.slice(1)),
	privateKey: new Uint8Array(poolPair(fill).privateKey)
})
// HB-625 add. 8: pre-key records carry 33-byte prefixed public keys.
// HB-625 add. 10: the 0x05 prefix is part of the shape now.
const pub33 = (fill) => {
	const key = bytes(33, fill)
	key[0] = 0x05
	return key
}
const pair33 = (fill) => ({
	publicKey: new Uint8Array(poolPair(fill).publicKey),
	privateKey: new Uint8Array(poolPair(fill).privateKey)
})
const rawPair = (fill) => ({
	public: new Uint8Array(poolPair(fill).publicKey.slice(1)),
	private: new Uint8Array(poolPair(fill).privateKey)
})
const creds = (fill = 1) => ({
	identityKey: pair(fill),
	noiseKey: pair(fill + 2),
	registrationId: 1234
})

/** Define a getter that answers values[0], values[1], ... then sticks at the last. */
const seqProp = (obj, name, values) => {
	let reads = 0
	Object.defineProperty(obj, name, {
		enumerable: true,
		get() {
			const value = values[Math.min(reads, values.length - 1)]
			reads += 1
			return value
		}
	})
	return obj
}

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

/** Recording applyMigration targets with every save method present. */
const recordingTargets = (hooks = {}) => {
	const calls = []
	const record = (name) => async (...args) => {
		calls.push([name, ...args])
		if (hooks[name]) {
			await hooks[name](...args)
		}
	}
	return {
		calls,
		// HB-975 addendum 60: applyMigration proves the target
		// empty before writing, so the recording targets carry
		// the load surface of an empty store.
		// fix1278 (HB-975 addendum 88): without enumeration the
		// proof probes each migrated session / peer-identity /
		// sender-key key through its per-key load, so the empty
		// store answers those too — a save-only surface now
		// refuses as unprovable instead of applying.
		credsStore: { save: record('creds'), load: async () => undefined },
		signalStore: {
			saveIdentity: record('identity'),
			saveRegistrationId: record('registrationId'),
			savePreKey: record('preKey'),
			saveSignedPreKey: record('signedPreKey'),
			saveSession: record('session'),
			savePeerIdentity: record('peerIdentity'),
			saveSenderKeyState: record('senderKey'),
			savePreKeyHighWater: record('highWater'),
			loadIdentity: async () => undefined,
			loadRegistrationId: async () => undefined,
			preKeyIds: async () => [],
			loadSignedPreKey: async () => undefined,
			loadSession: async () => undefined,
			loadPeerIdentity: async () => undefined,
			loadSenderKeyState: async () => undefined
		}
	}
}

// HB-975 addendum 59: pre-validation proves the signed
// pre-key's signature against the creds identity, so the base
// result's signed pre-key is minted under that identity.
const baseSeeded = new InMemorySignalStore()
const baseIdentity = pair(1)
const baseIdentityPublic = new Uint8Array(33)
baseIdentityPublic[0] = 0x05
baseIdentityPublic.set(baseIdentity.publicKey, 1)
await baseSeeded.saveIdentity({ publicKey: baseIdentityPublic, privateKey: baseIdentity.privateKey })
const baseSigned = await new EngineSignalProvider(baseSeeded).generateSignedPreKey(7)
const baseResult = () => ({
	creds: creds(),
	preKeys: [{ keyId: 2, keyPair: pair(10) }],
	signedPreKey: {
		keyId: 7,
		keyPair: { publicKey: new Uint8Array(baseSigned.keyPair.publicKey.slice(1)), privateKey: new Uint8Array(baseSigned.keyPair.privateKey) },
		signature: new Uint8Array(baseSigned.signature)
	},
	sessions: [{ address: '111.1', serialized: SESSION_TEXT }],
	peerIdentities: [{ identifier: '222.1', identityKey: pub33(9) }],
	senderKeys: [
		{
			stateKey: 'peer:g:111.1',
			state: {
				keyId: 3,
				iteration: 3,
				chainKey: bytes(32, 3),
				signingPublicKey: pub33(4),
				skippedMessageKeys: []
			}
		}
	],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [{ pnJid: '628111@s.whatsapp.net', lidJid: '628999@lid' }],
	report: []
})

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
const convertWithCreds = async (mutateCreds, files = {}) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix314-g-'))
	try {
		const fixture = JSON.parse(await fs.readFile(FIXTURE_CREDS, 'utf8'))
		if (mutateCreds) {
			mutateCreds(fixture)
		}

		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(fixture))
		for (const [name, content] of Object.entries(files)) {
			await fs.writeFile(path.join(dir, name), content)
		}

		return await convertLegacyAuthState(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

// ---- HB-975 add. 1 / add. 2 ------------------------------------------------

test('HB-975 add. 1: null collection entries are rejected before any write', async () => {
	for (const field of ['preKeys', 'sessions', 'peerIdentities', 'senderKeys', 'lidMappings']) {
		const targets = recordingTargets()
		const result = { ...baseResult(), [field]: [null] }
		await rejectsWithCode(applyMigration(result, targets), 'migration/bad-result')
		assert.equal(targets.calls.length, 0, `${field}: nothing was written`)
	}
})

test('HB-975 add. 1: a poisoned signed pre-key is rejected before any write', async () => {
	const targets = recordingTargets()
	const result = baseResult()
	result.signedPreKey = { keyId: 2147483652, keyPair: { publicKey: bytes(32, 1), privateKey: bytes(1, 2) }, signature: bytes(1, 3) }
	await rejectsWithCode(applyMigration(result, targets), 'migration/bad-result')
	assert.equal(targets.calls.length, 0)
})

test('HB-975 add. 2: malformed target methods are rejected before any write', async () => {
	const targets = recordingTargets()
	await rejectsWithCode(applyMigration(baseResult(), { ...targets, identityMap: {} }), 'migration/bad-targets')
	assert.equal(targets.calls.length, 0)
	const partial = recordingTargets()
	delete partial.signalStore.saveSession
	await rejectsWithCode(applyMigration(baseResult(), partial), 'migration/bad-targets')
	assert.equal(partial.calls.length, 0)
})

// ---- HB-991 / HB-923 add. 1 -------------------------------------------------

test('HB-991: two spellings of one app-state key id dedup, first wins', async () => {
	const result = await convertWithCreds(null, {
		'app-state-sync-key-QUJDRA==.json': JSON.stringify({ keyData: b64(bytes(32, 1)) }),
		'app-state-sync-key-QUJDRA.json': JSON.stringify({ keyData: b64(bytes(32, 2)) })
	})
	assert.equal(result.appStateSyncKeys.length, 1)
	assert.equal(result.appStateSyncKeys[0].keyData[0], 2, 'the first file in sorted order wins')
	const rejected = result.report.filter((entry) => entry.component.startsWith('app-state-sync-key/') && entry.status === 'rejected')
	assert.equal(rejected.length, 1)
})

test('HB-923 add. 1: a malformed signed-pre-key keyId is rejected, not fabricated as 1', async () => {
	for (const keyId of ['7', -3, 2.5, null, undefined]) {
		const result = await convertWithCreds((fixture) => {
			if (keyId === undefined) {
				delete fixture.signedPreKey.keyId
			} else {
				fixture.signedPreKey.keyId = keyId
			}
		})
		assert.equal(result.signedPreKey, undefined, `keyId ${String(keyId)} must not migrate`)
		const entry = result.report.find((item) => item.component === 'creds/signed-pre-key')
		assert.equal(entry?.status, 'rejected')
	}
	const control = await convertWithCreds((fixture) => {
		fixture.signedPreKey.keyId = 7
	})
	assert.equal(control.signedPreKey?.keyId, 7, 'control: a valid keyId still moves')
})

// ---- HB-995 -----------------------------------------------------------------

test('HB-995: Redis list treats the prefix literally, not as a glob', async () => {
	const stored = new Map([
		['auth:default:creds', 'a'],
		['auth:default:session:x', 'b'],
		['auth:other:creds', 'c']
	])
	const globToRegExp = (pattern) => {
		let source = '^'
		for (let i = 0; i < pattern.length; i += 1) {
			const char = pattern[i]
			if (char === '\\') {
				i += 1
				source += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
			} else if (char === '*') {
				source += '.*'
			} else if (char === '?') {
				source += '.'
			} else if (char === '[') {
				const end = pattern.indexOf(']', i)
				source += pattern.slice(i, end + 1)
				i = end
			} else {
				source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
			}
		}

		return new RegExp(`${source}$`)
	}
	const client = {
		get: async (key) => stored.get(key) ?? null,
		set: async () => undefined,
		del: async () => undefined,
		keys: async (pattern) => [...stored.keys()].filter((key) => globToRegExp(pattern).test(key))
	}
	const store = new RedisKeyValueStore(client)
	assert.deepEqual((await store.list('default:')).sort(), ['default:creds', 'default:session:x'])
	assert.deepEqual(await store.list('*:'), [], 'a glob prefix must not list other namespaces')
	assert.deepEqual(await store.list('defau?t:'), [])
	assert.deepEqual(await store.list('[do]efault:'), [])
})

// ---- HB-717 add. 2 ----------------------------------------------------------

test('HB-717 add. 2: 0-byte accountDetails is rejected at save, in both stores', async () => {
	assert.throws(
		() => normalizeCredentials({ identityKey: rawPair(1), noiseKey: rawPair(3), registrationId: 1, accountDetails: new Uint8Array(0) }),
		(err) => err.code === 'session/bad-credentials'
	)
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await rejectsWithCode(adapter.credsStore.save({ ...creds(), accountDetails: new Uint8Array(0) }), 'session/bad-credentials')
	const memory = new MemoryCredsStore()
	await rejectsWithCode(memory.save({ ...creds(), accountDetails: new Uint8Array(0) }), 'session/bad-credentials')
	await adapter.credsStore.save({ ...creds(), accountDetails: bytes(3, 7) })
	assert.equal((await adapter.credsStore.load()).accountDetails.length, 3, 'control: non-empty still round-trips')
})

// ---- HB-725 add. 3 / HB-676 add. 22 (adapter) --------------------------------

const prefillSessions = async (backend, count) => {
	for (let i = 0; i < count; i += 1) {
		await backend.set(`default:session:s${String(i).padStart(4, '0')}`, SESSION_TEXT)
	}
}

test('HB-725 add. 3: victims deleted before a partial failure are still notified and counted', async () => {
	const inner = new MemoryAuthKeyValueStore()
	await prefillSessions(inner, 2002)
	const backend = {
		get: (key) => inner.get(key),
		set: (key, value) => inner.set(key, value),
		list: (prefix) => inner.list(prefix),
		delete: async (key) => {
			if (key.endsWith('s0001')) {
				throw new Error('backend delete failed')
			}

			await inner.delete(key)
		}
	}
	const evicted = []
	const auth = makeAuthStateFromStore(backend, { onEvict: (eviction) => evicted.push(eviction.key) })
	await auth.signalStore.saveSession('zzzz.1', SESSION_TEXT)
	assert.deepEqual(evicted, ['session:s0000'], 'the deleted victim is surfaced despite the later failure')
	assert.equal(auth.evictionCounts().session, 1)
	assert.equal(await inner.get('default:session:s0000'), undefined)
})

test('HB-676 add. 22: an async onEvict rejection is swallowed in all three stores', async () => {
	let unhandled = 0
	const listener = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', listener)
	try {
		const bounded = new BoundedMap({
			maxEntries: 1,
			onEvict: async () => {
				throw new Error('bounded hook failed')
			}
		})
		bounded.set('a', 1)
		bounded.set('b', 2)

		const memory = new InMemorySignalStore({
			onEvict: async () => {
				throw new Error('memory hook failed')
			}
		})
		for (let i = 0; i < 2001; i += 1) {
			await memory.saveSession(`s${i}.1`, SESSION_TEXT)
		}

		const backend = new MemoryAuthKeyValueStore()
		await prefillSessions(backend, 2000)
		const adapter = makeAuthStateFromStore(backend, {
			onEvict: async () => {
				throw new Error('adapter hook failed')
			}
		})
		await adapter.signalStore.saveSession('zzzz.1', SESSION_TEXT)

		await new Promise((resolve) => setTimeout(resolve, 30))
		assert.equal(unhandled, 0, 'no hook rejection may escape unhandled')
	} finally {
		process.off('unhandledRejection', listener)
	}
})

// ---- HB-1008 ----------------------------------------------------------------

test('HB-1008: loadMap enforces the key/value caps instead of wedging clearAll', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix314-g-'))
	try {
		const file = path.join(dir, 'auth.json')
		await fs.writeFile(
			file,
			JSON.stringify({ version: 1, entries: { [`default:${'x'.repeat(2000)}`]: 'v', 'default:creds': 'c' } })
		)
		const store = new SingleFileKeyValueStore(file)
		await rejectsWithCode(store.list('default:'), 'auth-state/corrupt-file')

		await fs.writeFile(file, JSON.stringify({ version: 1, entries: { 'default:big': 'y'.repeat(8 * 1024 * 1024 + 1) } }))
		const store2 = new SingleFileKeyValueStore(file)
		await rejectsWithCode(store2.get('default:big'), 'auth-state/corrupt-file')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-1004 add. 2 / add. 9 -------------------------------------------------

test('HB-1004 add. 2: a queued pre-key save encodes the record as handed in', async () => {
	const inner = new MemoryAuthKeyValueStore()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const backend = {
		get: (key) => inner.get(key),
		list: (prefix) => inner.list(prefix),
		delete: (key) => inner.delete(key),
		set: async (key, value) => {
			if (key === 'default:pre-key:1') {
				await gate
			}

			await inner.set(key, value)
		}
	}
	const auth = makeAuthStateFromStore(backend)
	const first = auth.signalStore.savePreKey({ keyId: 1, keyPair: pair33(30) })
	const record = { keyId: 2, keyPair: pair33(40) }
	const second = auth.signalStore.savePreKey(record)
	record.keyId = 99
	record.keyPair.publicKey.fill(0xee)
	release()
	await first
	await second
	const loaded = await auth.signalStore.loadPreKey(2)
	assert.equal(loaded.keyId, 2)
	assert.deepEqual(Uint8Array.from(loaded.keyPair.publicKey), Uint8Array.from(pair33(40).publicKey), 'the queued encode must not see the mutation')
})

test('HB-1004 add. 2/9: applyMigration applies the snapshot, not mid-apply mutations', async () => {
	const result = baseResult()
	const targets = recordingTargets({
		creds: () => {
			result.sessions.length = 0
			result.lidMappings.length = 0
			result.signedPreKey.privateKey = bytes(32, 0xee)
			result.creds.registrationId = 777
		}
	})
	const linked = []
	const summary = await applyMigration(result, { ...targets, identityMap: { link: (pn, lid) => { linked.push([pn, lid]) } } }) // fix2011: void ack; push() number is a refused primitive ack
	assert.equal(summary.sessions, 1, 'truncating the caller array mid-apply must not lose the session')
	assert.equal(summary.lidMappings, 1)
	assert.equal(summary.signedPreKey, true)
	assert.equal(linked.length, 1)
	const registration = targets.calls.find(([name]) => name === 'registrationId')
	assert.equal(registration[1], 1234, 'the seeded registration id comes from the snapshot')
})

test('HB-1004 add. 9: savePairingWindow stores the validated snapshot across the guard await', async () => {
	const inner = new MemoryAuthKeyValueStore()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let gated = true
	const backend = {
		set: (key, value) => inner.set(key, value),
		list: (prefix) => inner.list(prefix),
		delete: (key) => inner.delete(key),
		get: async (key) => {
			if (gated && key === 'default:pairing-window') {
				gated = false
				await gate
			}

			return inner.get(key)
		}
	}
	const auth = makeAuthStateFromStore(backend)
	const window = { attempts: 2, windowStartedAt: 1000 }
	const saving = auth.credsStore.savePairingWindow(window)
	window.attempts = 0
	window.windowStartedAt = 999999999
	release()
	await saving
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: 1000 })
})

// ---- HB-1004 add. 12 ---------------------------------------------------------

test('HB-1004 add. 12: BoundedMap options are read once (maxEntries/onEvict/ttlMs/now)', () => {
	const options = {}
	seqProp(options, 'maxEntries', [2, Number.NaN])
	const map = new BoundedMap(options)
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	assert.equal(map.size, 2, 'the validated cap is the stored cap')

	const evicted = []
	const hookOptions = { maxEntries: 1 }
	seqProp(hookOptions, 'onEvict', [(key) => evicted.push(key), 'not-a-function'])
	const hooked = new BoundedMap(hookOptions)
	hooked.set('a', 1)
	hooked.set('b', 2)
	assert.deepEqual(evicted, ['a'])
})

// ---- HB-1004 add. 18 ---------------------------------------------------------

test('HB-1004 add. 18: normalizeCredentials/snapshotCredentials store the validated read', () => {
	const raw = { identityKey: rawPair(1), noiseKey: rawPair(3) }
	seqProp(raw, 'registrationId', [1234, 99999])
	seqProp(raw, 'accountDetails', [bytes(3, 7), 'string-bytes'])
	const normalized = normalizeCredentials(raw)
	assert.equal(normalized.registrationId, 1234)
	assert.equal(normalized.accountDetails[0], 7)

	const snapshotInput = creds()
	seqProp(snapshotInput, 'identityKey', [pair(50), { publicKey: 'string-key-material', privateKey: 'x' }])
	const snapshot = snapshotCredentials(snapshotInput)
	assert.deepEqual(Uint8Array.from(snapshot.identityKey.publicKey), Uint8Array.from(pair(50).publicKey))
	assert.equal(snapshot.identityKey.publicKey.length, 32)
})

test('HB-1004 add. 18: applyMigration reads collections/nextPreKeyId once', async () => {
	const result = baseResult()
	seqProp(result, 'preKeys', [result.preKeys, 42])
	seqProp(result, 'nextPreKeyId', [100, 9999999999])
	const targets = recordingTargets()
	const summary = await applyMigration(result, targets)
	assert.equal(summary.preKeys, 1)
	const highWater = targets.calls.find(([name]) => name === 'highWater')
	assert.equal(highWater[1], 99, 'the counter floor comes from the validated read')
})

test('HB-1004 add. 18: store/client methods are snapshotted at construction', async () => {
	const inner = new MemoryAuthKeyValueStore()
	const backend = {
		set: (key, value) => inner.set(key, value),
		delete: (key) => inner.delete(key),
		list: (prefix) => inner.list(prefix)
	}
	seqProp(backend, 'get', [(key) => inner.get(key), 'not-a-function'])
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveSession('111.1', SESSION_TEXT)
	assert.equal(await auth.signalStore.loadSession('111.1'), SESSION_TEXT)

	const rows = []
	const client = { query: async () => rows }
	seqProp(client, 'execute', [async () => undefined, 'not-a-function'])
	const sql = new SqlKeyValueStore(client, 'sqlite')
	await sql.set('k', 'v')
})

// ---- HB-1004 add. 22 ---------------------------------------------------------

test('HB-1004 add. 22: savePreKey/saveSignedPreKey store under the validated keyId', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const record = { keyPair: pair33(60) }
	seqProp(record, 'keyId', [5, 999])
	await auth.signalStore.savePreKey(record)
	assert.equal((await auth.signalStore.loadPreKey(5)).keyId, 5)
	assert.equal(await auth.signalStore.loadPreKey(999), undefined)

	const signed = { keyPair: pair33(70), signature: bytes(64, 8) }
	seqProp(signed, 'keyId', [7, 888])
	await auth.signalStore.saveSignedPreKey(signed)
	assert.equal((await auth.signalStore.loadSignedPreKey()).keyId, 7)
})

test('HB-1004 add. 22: adapter onEvict getter fn-then-non-fn still delivers', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await prefillSessions(backend, 2000)
	const evicted = []
	const options = {}
	seqProp(options, 'onEvict', [(eviction) => evicted.push(eviction.key), 'not-a-function'])
	const auth = makeAuthStateFromStore(backend, options)
	await auth.signalStore.saveSession('zzzz.1', SESSION_TEXT)
	assert.deepEqual(evicted, ['session:s0000'])
})

test('HB-1004 add. 22: pairing-window getters cannot store an unloadable window', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const window = { windowStartedAt: 1000 }
	seqProp(window, 'attempts', [2, -5])
	await auth.credsStore.savePairingWindow(window)
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: 1000 })

	const memory = new MemoryCredsStore()
	const memoryWindow = { attempts: 2 }
	seqProp(memoryWindow, 'windowStartedAt', [1000, Number.NaN])
	await memory.savePairingWindow(memoryWindow)
	assert.deepEqual(await memory.loadPairingWindow(), { attempts: 2, windowStartedAt: 1000 })
})

test('HB-1004 add. 22: raw-view identity getter pair-then-null cannot throw raw', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const input = creds()
	seqProp(input, 'identityKey', [pair(80), null])
	await auth.credsStore.save(input)
	assert.deepEqual(Uint8Array.from((await auth.credsStore.load()).identityKey.publicKey), Uint8Array.from(pair(80).publicKey))

	const memory = new MemoryCredsStore()
	const memoryInput = creds()
	seqProp(memoryInput, 'noiseKey', [pair(90), null])
	await memory.save(memoryInput)
	assert.deepEqual(Uint8Array.from((await memory.load()).noiseKey.publicKey), Uint8Array.from(pair(90).publicKey))
})

// ---- HB-1004 add. 27 ---------------------------------------------------------

test('HB-1004 add. 27: applyMigration targets are read once', async () => {
	const targets = recordingTargets()
	const wrapped = { credsStore: targets.credsStore }
	seqProp(wrapped, 'signalStore', [targets.signalStore, null])
	seqProp(wrapped, 'identityMap', [{ link: () => undefined }, null])
	const summary = await applyMigration(baseResult(), wrapped)
	assert.equal(summary.sessions, 1)
	assert.equal(summary.lidMappings, 1)
})

test('HB-1004 add. 27: fileLockTimeoutMs is read once by the factory', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix314-g-'))
	try {
		const file = path.join(dir, 'auth.json')
		await fs.writeFile(`${file}.lock`, '')
		const options = {}
		seqProp(options, 'fileLockTimeoutMs', [200, Number.NaN])
		const auth = useSingleFileAuthState(file, options)
		const started = Date.now()
		await rejectsWithCode(auth.credsStore.save(creds()), 'auth-state/lock-timeout')
		assert.ok(Date.now() - started < 5000, 'the validated 200ms deadline must govern, not the 60s default')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-1004 add. 27: snapshot optional fields and sender-key skipped list are read once', async () => {
	const input = creds()
	seqProp(input, 'advSecretKey', [Buffer.from(Array.from({ length: 32 }, (_, i) => (7 + i * 11) & 0xff)), 'poison-string-key'])
	const snapshot = snapshotCredentials(input)
	assert.equal(snapshot.advSecretKey[0], 7)
	assert.equal(snapshot.advSecretKey.length, 32)

	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const state = {
		keyId: 3,
		iteration: 3,
		chainKey: bytes(32, 3),
		signingPublicKey: pub33(4)
	}
	seqProp(state, 'skippedMessageKeys', [[], {}])
	await auth.signalStore.saveSenderKeyState('peer:g:111.1', state)
	assert.deepEqual((await auth.signalStore.loadSenderKeyState('peer:g:111.1')).skippedMessageKeys, [])
})

// ---- HB-1004 add. 32 ---------------------------------------------------------

test('HB-1004 add. 32: applyMigration dedup keys come from the snapshot read', async () => {
	const getterSession = { serialized: SESSION_TEXT }
	seqProp(getterSession, 'address', ['111.1', '111.1', '222.1'])
	const result = {
		...baseResult(),
		sessions: [getterSession, { address: '111.1', serialized: SESSION_TEXT }],
		peerIdentities: [],
		senderKeys: [],
		preKeys: [],
		signedPreKey: undefined,
		lidMappings: []
	}
	const targets = recordingTargets()
	const summary = await applyMigration(result, targets)
	assert.equal(summary.sessions, 1, 'first wins under the snapshot address')
	const sessionCalls = targets.calls.filter(([name]) => name === 'session')
	assert.deepEqual(sessionCalls, [['session', '111.1', SESSION_TEXT]])
})

// ---- HB-1004 add. 39 ---------------------------------------------------------

test('HB-1004 add. 39: encodePreKey keyPair and pairingEphemeral raw-view are read once', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const record = { keyId: 5 }
	seqProp(record, 'keyPair', [pair33(100), null])
	await auth.signalStore.savePreKey(record)
	assert.deepEqual(Uint8Array.from((await auth.signalStore.loadPreKey(5)).keyPair.publicKey), Uint8Array.from(pair33(100).publicKey))

	const input = { ...creds(), pairingCode: '12345678' }
	seqProp(input, 'pairingEphemeralKeyPair', [pair(110), null])
	await auth.credsStore.save(input)
	assert.deepEqual(Uint8Array.from((await auth.credsStore.load()).pairingEphemeralKeyPair.publicKey), Uint8Array.from(pair(110).publicKey))
})

test('HB-1004 add. 39: result.creds/signedPreKey are read once by applyMigration', async () => {
	const result = baseResult()
	const firstCreds = result.creds
	const firstSpk = result.signedPreKey
	seqProp(result, 'creds', [firstCreds, creds(120)])
	seqProp(result, 'signedPreKey', [firstSpk, firstSpk, null, firstSpk])
	const targets = recordingTargets()
	const summary = await applyMigration(result, targets)
	assert.equal(summary.signedPreKey, true)
	assert.ok(targets.calls.some(([name]) => name === 'signedPreKey'), 'the signed pre-key actually lands')
	const identity = targets.calls.find(([name]) => name === 'identity')
	assert.deepEqual(Uint8Array.from(identity[1].publicKey.slice(1)), Uint8Array.from(firstCreds.identityKey.publicKey), 'identity seeding uses the same creds that were saved')
})

test('HB-1004 add. 39: Mongo/Redis methods are snapshotted at construction', async () => {
	const docs = new Map()
	const collection = {
		// HB-1015 add. 30/32 (batch 3.0.25): the write ack
		// must be driver-shaped — a Map (Map.set's return)
		// is no usable acknowledgement.
		updateOne: async (filter, update) => {
			docs.set(filter._id, update.$set.value)
			return { acknowledged: true, matchedCount: 0, upsertedCount: 1, modifiedCount: 0 }
		},
		deleteOne: async () => undefined,
		find: () => ({ toArray: async () => [...docs].map(([_id, value]) => ({ _id, value })) })
	}
	seqProp(collection, 'findOne', [async (filter) => (docs.has(filter._id) ? { _id: filter._id, value: docs.get(filter._id) } : null), 'x'])
	const mongo = new MongoKeyValueStore(collection)
	await mongo.set('k', 'v')
	assert.equal(await mongo.get('k'), 'v')

	const stored = new Map()
	const client = {
		// HB-1015 add. 28 (batch 3.0.25): a Redis SET ack
		// is 'OK' or void — Map.set's Map return refuses.
		set: async (key, value) => {
			stored.set(key, value)
			return 'OK'
		},
		del: async () => undefined,
		keys: async () => [...stored.keys()]
	}
	seqProp(client, 'get', [async (key) => stored.get(key) ?? null, 'x'])
	const redis = new RedisKeyValueStore(client)
	await redis.set('k', 'v')
	assert.equal(await redis.get('k'), 'v')
})

test('HB-1004 add. 39: signingPrivateKey and saveIdentity keys are read once', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	// HB-625 add. 12 (batch 3.0.19): the save boundary now rejects a
	// sender-key state whose signing pair is inconsistent, so the
	// fixture is a genuine provider state; the getter still flips to
	// junk after the first read.
	const donorStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(donorStore)
	await donor.createGroupSession('120363001@g.us')
	await donor.encryptForGroup('120363001@g.us', new TextEncoder().encode('m1'))
	const genuine = await donorStore.loadSenderKeyState('own:120363001@g.us')
	const state = { ...genuine }
	seqProp(state, 'signingPrivateKey', [genuine.signingPrivateKey, bytes(32, 9)])
	await auth.signalStore.saveSenderKeyState('peer:g:111.1', state)
	assert.deepEqual(
		[...(await auth.signalStore.loadSenderKeyState('peer:g:111.1')).signingPrivateKey],
		[...genuine.signingPrivateKey]
	)

	// The save boundary proves pair consistency (HB-625
	// addendum 19), so the first read is a genuine public key
	// and the flip lands on junk after it.
	const genuineIdentity = await donor.identityKeyPair()
	const identity = { privateKey: genuineIdentity.privateKey }
	seqProp(identity, 'publicKey', [genuineIdentity.publicKey, pub33(9)])
	await auth.signalStore.saveIdentity(identity)
	assert.equal((await auth.signalStore.loadIdentity()).publicKey[1], genuineIdentity.publicKey[1])
})
