// fix320-g22.test.mjs — batch 3.0.20 group G22 (run-2727, focus
// auth-state/store): host/backend reads that escaped raw past
// structured verdicts (HB-1004 addendum 153), an unbounded status
// cap (HB-975 addendum 50), snapshot cross-role key reuse
// (HB-795 addendum 30), empty enumeration suffixes
// (HB-1015 addendum 17), a throwing status extractor truncating
// fetch batches (HB-818 addendum 1), an orphaned async watchdog
// emit (HB-676 addendum 79), lone-surrogate file values loading
// verbatim (HB-1018 addendum 81), and an unbounded retired-id
// load walk (HB-982 addendum 75). Fully offline.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { MemoryCredsStore, normalizeCredentials, normalizeKeyMaterial, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { compareVersions, newerVersion } from '../dist/esm/services/version-store.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'
import { MemoryAuthKeyValueStore, MongoKeyValueStore, SingleFileKeyValueStore, SqlKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
const codeOf = (error) => (error && typeof error === 'object' && 'code' in error ? String(error.code) : 'NONE')
const rejectsWithCode = async (fn, code) => {
	try {
		await fn()
	} catch (error) {
		assert.equal(codeOf(error), code, `expected ${code}, got ${codeOf(error)}`)
		return
	}

	assert.fail(`expected a ${code} refusal, got success`)
}
const throwsWithCode = (fn, code) => {
	try {
		fn()
	} catch (error) {
		assert.equal(codeOf(error), code, `expected ${code}, got ${codeOf(error)}`)
		return
	}

	assert.fail(`expected a ${code} refusal, got success`)
}

const fill = (byte, length = 32) => new Uint8Array(length).fill(byte)
// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so creds fixtures carry genuine X25519 pairs (one per fill).
const genuinePairs = new Map()
const genuinePair = (fillByte) => {
	if (!genuinePairs.has(fillByte)) {
		const { publicKey, privateKey } = generateKeyPairSync('x25519')
		genuinePairs.set(fillByte, {
			publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
			privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
		})
	}

	const pair = genuinePairs.get(fillByte)
	return { publicKey: new Uint8Array(pair.publicKey), privateKey: new Uint8Array(pair.privateKey) }
}
const genuineRawPair = (fillByte) => {
	const pair = genuinePair(fillByte)
	return { public: pair.publicKey, private: pair.privateKey }
}
const plainCreds = () =>
	normalizeCredentials({
		identityKey: genuineRawPair(0x11),
		noiseKey: genuineRawPair(0x13),
		registrationId: 1234,
		me: { id: '628111@s.whatsapp.net', name: 'Uji' }
	})
const enginePair = () => {
	const pair = engine.curve.generateKeyPair()
	return { publicKey: new Uint8Array(pair.pubKey), privateKey: new Uint8Array(pair.privKey) }
}
const evilGetter = (object, prop, message) => {
	Object.defineProperty(object, prop, {
		get() {
			throw new Error(message)
		}
	})
	return object
}
const evilIteratorList = (entries, message) =>
	new Proxy(entries, {
		get(target, prop) {
			if (prop === Symbol.iterator) {
				throw new Error(message)
			}

			return Reflect.get(target, prop)
		}
	})

// ---- HB-1004 addendum 153: host/backend reads take structured verdicts ----

test('HB-1004 addendum 153: adapter savePairingWindow throwing getter is invalid-pairing-window, plain window saves', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const evil = evilGetter({ windowStartedAt: 1700000000000 }, 'attempts', 'boom-attempts')
	await rejectsWithCode(() => auth.credsStore.savePairingWindow(evil), 'auth-state/invalid-pairing-window')
	await auth.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: 1700000000000 })
	const memory = new MemoryCredsStore()
	await rejectsWithCode(() => memory.savePairingWindow(evil), 'session/bad-pairing-window')
})

test('HB-1004 addendum 153: adapter creds save throwing identityKey/ephemeral getters are invalid-credentials, plain creds round-trip', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const evilIdentity = evilGetter({ ...plainCreds() }, 'identityKey', 'boom-identity')
	await rejectsWithCode(() => auth.credsStore.save(evilIdentity), 'auth-state/invalid-credentials')
	const evilEphemeral = evilGetter({ ...plainCreds() }, 'pairingEphemeralKeyPair', 'boom-ephemeral')
	await rejectsWithCode(() => auth.credsStore.save(evilEphemeral), 'auth-state/invalid-credentials')
	await auth.credsStore.save(plainCreds())
	assert.equal((await auth.credsStore.load())?.registrationId, 1234)
})

test('HB-1004 addendum 153: MemoryCredsStore save throwing identityKey/me getters are bad-credentials, plain creds round-trip', async () => {
	const memory = new MemoryCredsStore()
	await rejectsWithCode(() => memory.save(evilGetter({ ...plainCreds() }, 'identityKey', 'boom-identity')), 'session/bad-credentials')
	await rejectsWithCode(() => memory.save(evilGetter({ ...plainCreds() }, 'me', 'boom-me')), 'session/bad-credentials')
	await memory.save(plainCreds())
	assert.equal((await memory.load())?.registrationId, 1234)
})

test('HB-1004 addendum 153: adapter saveIdentity throwing publicKey getter is invalid-record, plain pair round-trips', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const pair = enginePair()
	const evil = evilGetter({ privateKey: pair.privateKey }, 'publicKey', 'boom-pub')
	await rejectsWithCode(() => auth.signalStore.saveIdentity(evil), 'auth-state/invalid-record')
	await rejectsWithCode(() => new InMemorySignalStore().saveIdentity(evil), 'signal/invalid-record')
	await auth.signalStore.saveIdentity(pair)
	assert.equal((await auth.signalStore.loadIdentity())?.publicKey?.length, 33)
})

test('HB-1004 addendum 153: adapter savePreKey/saveSignedPreKey throwing getters are invalid-record, plain record round-trips', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const pair = enginePair()
	const evilRecord = evilGetter({ keyId: 7 }, 'keyPair', 'boom-keypair')
	await rejectsWithCode(() => auth.signalStore.savePreKey(evilRecord), 'auth-state/invalid-record')
	const evilPair = evilGetter({ privateKey: pair.privateKey }, 'publicKey', 'boom-pub')
	await rejectsWithCode(() => auth.signalStore.savePreKey({ keyId: 7, keyPair: evilPair }), 'auth-state/invalid-record')
	const evilSigned = evilGetter({ keyId: 7, keyPair: pair }, 'signature', 'boom-sig')
	await rejectsWithCode(() => auth.signalStore.saveSignedPreKey(evilSigned), 'auth-state/invalid-record')
	await rejectsWithCode(() => new InMemorySignalStore().savePreKey(evilRecord), 'signal/invalid-record')
	await auth.signalStore.savePreKey({ keyId: 7, keyPair: pair })
	assert.equal((await auth.signalStore.loadPreKey(7))?.keyId, 7)
})

test('HB-1004 addendum 153: shadowed subarray getter on a genuine view copies intrinsically, proxy view stays bad-key-material', () => {
	// HB-795 add. 43 (3.0.22): the shadowed view carries a genuine
	// pair's public half, so pair consistency passes and the
	// intrinsic copy is what the snapshot exercises.
	const identity = genuinePair(0x21)
	const shadowed = new Uint8Array(identity.publicKey)
	Object.defineProperty(shadowed, 'subarray', {
		get() {
			throw new Error('boom-subarray')
		}
	})
	const normalized = normalizeKeyMaterial(shadowed, 32, 'probe.key')
	assert.equal(normalized.length, 32)
	assert.equal(normalized[0], identity.publicKey[0])
	const creds = plainCreds()
	const snapshot = snapshotCredentials({ ...creds, identityKey: { publicKey: shadowed, privateKey: identity.privateKey } })
	assert.equal(snapshot.identityKey.publicKey[0], identity.publicKey[0])
	const proxyBytes = new Proxy(fill(0x21), { get: (target, prop) => Reflect.get(target, prop) })
	throwsWithCode(() => normalizeKeyMaterial(proxyBytes, 32, 'probe.key'), 'session/bad-key-material')
	assert.equal(normalizeKeyMaterial(fill(0x21), 32, 'probe.key').length, 32)
})

test('HB-1004 addendum 153: backend list iterator-acquisition getter is corrupt-record on snapshot, clearAll, SQL and Mongo lists', async () => {
	const evilList = evilIteratorList(['default:pre-key:1'], 'boom-iterator')
	const backend = {
		get: async () => undefined,
		set: async () => {},
		delete: async () => {},
		list: async () => evilList
	}
	const auth = makeAuthStateFromStore(backend)
	await rejectsWithCode(() => auth.signalStore.preKeyIds(), 'auth-state/corrupt-record')
	await rejectsWithCode(() => auth.clearAll(), 'auth-state/corrupt-record')
	const plainBackend = { get: async () => undefined, set: async () => {}, delete: async () => {}, list: async () => [] }
	assert.deepEqual(await makeAuthStateFromStore(plainBackend).signalStore.preKeyIds(), [])

	const sql = new SqlKeyValueStore(
		{
			execute: async () => {},
			query: async () => evilIteratorList([{ k: 'default:pre-key:1' }], 'boom-sql-iter')
		},
		'sqlite'
	)
	await rejectsWithCode(() => sql.list('default:'), 'auth-state/corrupt-record')

	const mongo = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => evilIteratorList([{ _id: 'default:pre-key:1' }], 'boom-mongo-iter') })
	})
	await rejectsWithCode(() => mongo.list('default:'), 'auth-state/corrupt-record')
	const mongoPlain = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => [{ _id: 'default:pre-key:1' }] })
	})
	assert.deepEqual(await mongoPlain.list('default:'), ['default:pre-key:1'])
})

test('HB-1004 addendum 153: adapter saveRetiredSenderKeyIds throwing iterator is invalid-record, plain ids round-trip', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const evilIds = new Proxy([1, 2], {
		get(target, prop) {
			if (prop === Symbol.iterator) {
				return function* () {
					yield 1
					throw new Error('boom-retired-iter')
				}
			}

			return Reflect.get(target, prop)
		}
	})
	await rejectsWithCode(() => auth.signalStore.saveRetiredSenderKeyIds('group:6281', evilIds), 'auth-state/invalid-record')
	await rejectsWithCode(() => new InMemorySignalStore().saveRetiredSenderKeyIds('group:6281', evilIds), 'signal/invalid-record')
	await auth.signalStore.saveRetiredSenderKeyIds('group:6281', [1, 2])
	assert.deepEqual(await auth.signalStore.loadRetiredSenderKeyIds('group:6281'), [1, 2])
})

test('HB-1004 addendum 153: status extractor/fetch/discriminator hostile reads never escape raw', () => {
	const evilMessage = evilGetter(
		{ id: 'S1', from: '6281281@s.whatsapp.net', timestamp: 5, content: { text: 'hi' } },
		'chatId',
		'boom-chatid'
	)
	assert.equal(extractStatusEntry(evilMessage), undefined)
	const evilContent = new Proxy(
		{ text: 'hi' },
		{
			ownKeys() {
				throw new Error('boom-ownkeys')
			}
		}
	)
	assert.equal(
		extractStatusEntry({ id: 'S1', chatId: 'status@broadcast', from: '6281281@s.whatsapp.net', timestamp: 5, content: evilContent }),
		undefined
	)
	const store = makeStatusStore()
	const evilBatch = {}
	Object.defineProperty(evilBatch, Symbol.iterator, {
		get() {
			throw new Error('boom-batch-iter')
		}
	})
	assert.deepEqual(store.fetchStatuses(evilBatch), [])
	assert.deepEqual(store.fetchStatuses(null), [])
	const evilEntry = new Proxy(
		{ id: 'S1', author: '6281281@s.whatsapp.net', timestamp: 5, content: { text: 'hi' } },
		{
			has() {
				throw new Error('boom-has')
			}
		}
	)
	throwsWithCode(() => store.saveStatus(evilEntry), 'runtime/status-invalid-entry')
	assert.equal(
		extractStatusEntry({ id: 'S1', chatId: 'status@broadcast', from: '6281281@s.whatsapp.net', timestamp: 5, content: { text: 'hi' } })?.id,
		'S1'
	)
	assert.equal(store.saveStatus({ id: 'S1', author: '6281281@s.whatsapp.net', timestamp: 5, content: { text: 'hi' } })?.id, 'S1')
})

test('HB-1004 addendum 153: version sanitize throwing iterator/length getter is version-invalid, plain versions compare', () => {
	const evilIterator = new Proxy([2, 3000, 1], {
		get(target, prop) {
			if (prop === Symbol.iterator) {
				return function* () {
					yield 2
					throw new Error('boom-version-iter')
				}
			}

			return Reflect.get(target, prop)
		}
	})
	throwsWithCode(() => compareVersions(evilIterator, [2, 3000, 0]), 'runtime/version-invalid')
	throwsWithCode(() => newerVersion([2, 3000, 0], evilIterator), 'runtime/version-invalid')
	const evilLength = new Proxy([2, 3000, 1], {
		get(target, prop) {
			if (prop === 'length') {
				throw new Error('boom-length')
			}

			return Reflect.get(target, prop)
		}
	})
	throwsWithCode(() => compareVersions(evilLength, [2, 3000, 0]), 'runtime/version-invalid')
	assert.ok(compareVersions([2, 3000, 1], [2, 3000, 0]) > 0)
	throwsWithCode(() => compareVersions([2, -1], [2, 0]), 'runtime/version-invalid')
})

// ---- HB-975 addendum 50: status maxEntries ceiling ----

test('HB-975 addendum 50: makeStatusStore maxEntries past the written ceiling is status-invalid-options', () => {
	throwsWithCode(() => makeStatusStore({ maxEntries: 1e12 }), 'runtime/status-invalid-options')
	throwsWithCode(() => makeStatusStore({ maxEntries: 100_001 }), 'runtime/status-invalid-options')
	assert.ok(makeStatusStore({ maxEntries: 100_000 }))
	assert.ok(makeStatusStore({ maxEntries: 5 }))
	throwsWithCode(() => makeStatusStore({ maxEntries: 0 }), 'runtime/status-invalid-options')
	throwsWithCode(() => new BoundedMap({ maxEntries: 1e12 }), 'config/invalid-max-entries')
})

// ---- HB-795 addendum 30: snapshot cross-role refusal ----

test('HB-795 addendum 30: snapshotCredentials refuses identity/noise and ephemeral cross-role public-key reuse', () => {
	// HB-795 add. 43 (3.0.22): one genuine pair reused across
	// roles — within-pair consistency passes, so the cross-role
	// refusal is what fires.
	const sharedPair = genuinePair(0x31)
	const shared = {
		identityKey: sharedPair,
		noiseKey: { publicKey: new Uint8Array(sharedPair.publicKey), privateKey: new Uint8Array(sharedPair.privateKey) },
		registrationId: 7
	}
	throwsWithCode(() => snapshotCredentials(shared), 'session/bad-credentials')
	const ephemeralReuse = {
		...plainCreds(),
		pairingEphemeralKeyPair: genuinePair(0x13)
	}
	throwsWithCode(() => snapshotCredentials(ephemeralReuse), 'session/bad-credentials')
	throwsWithCode(
		() =>
			normalizeCredentials({
				identityKey: genuineRawPair(0x31),
				noiseKey: genuineRawPair(0x31),
				registrationId: 7
			}),
		'session/bad-credentials'
	)
	assert.equal(snapshotCredentials(plainCreds()).registrationId, 1234)
})

// ---- HB-1015 addendum 17: enumeration empty-suffix filter ----

test('HB-1015 addendum 17: sessionAddresses/peerIdentityIds never surface an empty foreign suffix', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await backend.set('default:session:', 'x')
	await backend.set('default:session:6281281@s.whatsapp.net.0', 'y')
	await backend.set('default:peer-identity:', 'z')
	await backend.set('default:peer-identity:6281281@s.whatsapp.net', 'w')
	const auth = makeAuthStateFromStore(backend)
	assert.deepEqual(await auth.signalStore.sessionAddresses(), ['6281281@s.whatsapp.net.0'])
	assert.deepEqual(await auth.signalStore.peerIdentityIds(), ['6281281@s.whatsapp.net'])
	await rejectsWithCode(() => auth.signalStore.removeSession(''), 'auth-state/invalid-id')
	assert.deepEqual(await auth.signalStore.preKeyIds(), [])
})

// ---- HB-818 addendum 1: extractor totality and per-message fetch isolation ----

test('HB-818 addendum 1: deep/lone-surrogate content extracts to undefined and fetch keeps the valid tail', () => {
	let deep = { text: 'x' }
	for (let index = 0; index < 100; index += 1) {
		deep = { nested: deep }
	}

	const deepMessage = { id: 'S-deep', chatId: 'status@broadcast', from: '6281281@s.whatsapp.net', timestamp: 5, content: deep }
	const validMessage = { id: 'S-valid', chatId: 'status@broadcast', from: '6281281@s.whatsapp.net', timestamp: 6, content: { text: 'ok' } }
	const loneMessage = { id: 'S-lone', chatId: 'status@broadcast', from: '6281281@s.whatsapp.net', timestamp: 5, content: { text: 'bad\ud800x' } }
	assert.equal(extractStatusEntry(deepMessage), undefined)
	assert.equal(extractStatusEntry(loneMessage), undefined)
	const store = makeStatusStore()
	const saved = store.fetchStatuses([deepMessage, loneMessage, validMessage])
	assert.deepEqual(
		saved.map((entry) => entry.id),
		['S-valid']
	)
	assert.equal(store.size, 1)
	// The direct-entry save keeps its structured refusal for the
	// same content — totality belongs to the extractor, and a
	// per-message refusal in a fetch skips only that message.
	throwsWithCode(
		() => makeStatusStore().saveStatus({ id: 'S-deep', author: '6281281@s.whatsapp.net', timestamp: 5, content: deep }),
		'runtime/status-invalid-entry'
	)
	const store2 = makeStatusStore()
	const saved2 = store2.fetchStatuses([{ id: 'S-direct-deep', author: '6281281@s.whatsapp.net', timestamp: 5, content: deep }, validMessage])
	assert.deepEqual(
		saved2.map((entry) => entry.id),
		['S-valid']
	)
	const store3 = makeStatusStore()
	assert.equal(store3.fetchStatuses([validMessage]).length, 1)
})

// ---- HB-676 addendum 79: watchdog async emit settlement ----

test('HB-676 addendum 79: watchdog async host emit rejection is settled, real-bus listener control stays clean', async () => {
	let clock = 1000
	const before = unhandled
	const fakeBus = {
		emit: async () => {
			throw new Error('boom-async-emit')
		}
	}
	const watchdog = new SessionWatchdogService({ bus: fakeBus, quietAfterMs: 100, now: () => clock })
	clock = 5000
	assert.equal(watchdog.checkNow(), true)
	await settle()
	assert.equal(unhandled - before, 0)
	// The recovered emit is settled the same way.
	watchdog.markInbound()
	await settle()
	assert.equal(unhandled - before, 0)
	watchdog.dispose()

	const before2 = unhandled
	const bus = new TypedBus()
	bus.on('session.watchdog', async () => {
		throw new Error('boom-listener')
	})
	const watchdog2 = new SessionWatchdogService({ bus, quietAfterMs: 100, now: () => clock })
	clock = 9000
	assert.equal(watchdog2.checkNow(), true)
	await settle()
	assert.equal(unhandled - before2, 0)
	watchdog2.dispose()
})

// ---- HB-1018 addendum 81: single-file lone-surrogate value on load ----

test('HB-1018 addendum 81: single-file load refuses a lone-surrogate value as corrupt-file, plain entries load', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fix320-g22-file-'))
	const path = join(dir, 'auth.json')
	await writeFile(path, JSON.stringify({ version: 1, entries: { k1: 'bad\ud800x', k2: 'fine' } }), 'utf8')
	const store = new SingleFileKeyValueStore(path)
	await rejectsWithCode(() => store.get('k1'), 'auth-state/corrupt-file')
	store.dispose()

	const plainPath = join(dir, 'plain.json')
	await writeFile(plainPath, JSON.stringify({ version: 1, entries: { k2: 'fine' } }), 'utf8')
	const plainStore = new SingleFileKeyValueStore(plainPath)
	assert.equal(await plainStore.get('k2'), 'fine')
	await rejectsWithCode(() => plainStore.set('k3', 'bad\ud800x'), 'auth-state/invalid-value')
	plainStore.dispose()

	const keyPath = join(dir, 'key.json')
	await writeFile(keyPath, JSON.stringify({ version: 1, entries: { 'bad\ud800key': 'v' } }), 'utf8')
	const keyStore = new SingleFileKeyValueStore(keyPath)
	await rejectsWithCode(() => keyStore.get('k2'), 'auth-state/corrupt-file')
	keyStore.dispose()
})

// ---- HB-982 addendum 75: retired-id load examined budget ----

test('HB-982 addendum 75: adapter loadRetiredSenderKeyIds refuses a stored list past the examined budget as corrupt-record', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await backend.set('default:retired-sender-key-ids:group:6281', JSON.stringify(Array.from({ length: 500_000 }, () => 7)))
	const auth = makeAuthStateFromStore(backend)
	await rejectsWithCode(() => auth.signalStore.loadRetiredSenderKeyIds('group:6281'), 'auth-state/corrupt-record')
	await backend.set('default:retired-sender-key-ids:group:6281', JSON.stringify(Array.from({ length: 4096 }, () => 7)))
	assert.deepEqual(await auth.signalStore.loadRetiredSenderKeyIds('group:6281'), [7])
	const lawful = Array.from({ length: 64 }, (_, index) => index + 1)
	await auth.signalStore.saveRetiredSenderKeyIds('group:6282', lawful)
	assert.deepEqual(await auth.signalStore.loadRetiredSenderKeyIds('group:6282'), lawful)
})
