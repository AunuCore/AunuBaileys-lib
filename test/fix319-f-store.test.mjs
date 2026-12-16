// fix319-f-store.test.mjs — 3.0.19 regression tests, store/auth-state
// cluster:
// - HB-625 add. 12: save-boundary accepted sender-key states the
//   provider refuses on every load (skipped ahead of chain, garbage
//   distribution snapshot, signing pair mismatch).
// - HB-625 add. 13 / HB-1018 add. 26: padded / internal-whitespace /
//   C0/DEL-control store keys persisted as ghost slots.
// - HB-625 add. 14: adapter lacked the 4096 distributionMessage cap.
// - HB-1015 add. 4: load-side decode had no semantic/length caps.
// - HB-982 add. 12: store collections materialised/retained whole
//   before (or without) a cap.
// - HB-1004 add. 62: Mongo cursor toArray read twice.
// - HB-1014 add. 3: clearAll defeated by a sibling instance's
//   in-flight save on the same backend+namespace.
// - HB-1000 add. 1: two VersionStore instances regressed the
//   remembered version.
// - HB-676 add. 36: onEvict thenable/catch-return escaped isolation.
// Fully offline; in-memory stores and fake backends only.

import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	makeAuthStateFromStore,
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	RedisKeyValueStore,
	SingleFileKeyValueStore
} from '../dist/esm/store/auth-state.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'
import { makeStatusStore } from '../dist/esm/services/status-store.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'

const hasCode = (code) => (err) => err && err.code === code
const tick = () => new Promise((resolve) => setImmediate(resolve))
const b64 = (bytes) => Buffer.from(bytes).toString('base64')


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
	return sa.loadSession('628222.1')
}

const freshState = async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.createGroupSession('g1')
	const state = await store.loadSenderKeyState('own:g1')
	assert.ok(state)
	return state
}

const cloneState = (state) => ({
	...state,
	chainKey: new Uint8Array(state.chainKey),
	signingPublicKey: new Uint8Array(state.signingPublicKey),
	...(state.signingPrivateKey ? { signingPrivateKey: new Uint8Array(state.signingPrivateKey) } : {}),
	skippedMessageKeys: state.skippedMessageKeys.map((entry) => ({
		iteration: entry.iteration,
		messageKey: new Uint8Array(entry.messageKey)
	})),
	...(state.distributionMessage ? { distributionMessage: new Uint8Array(state.distributionMessage) } : {})
})

test('HB-625 add. 12: inconsistent sender-key states are refused at save in both stores; a consistent state saves', async () => {
	const valid = await freshState()
	const mutations = [
		(state) => {
			state.iteration = 5
			state.skippedMessageKeys = [{ iteration: 5, messageKey: new Uint8Array(32).fill(3) }]
			delete state.distributionMessage
		},
		(state) => {
			state.distributionMessage = new Uint8Array([1, 2, 3])
		},
		(state) => {
			state.signingPrivateKey = new Uint8Array(32).fill(8)
		}
	]
	for (const mutate of mutations) {
		const memory = new InMemorySignalStore()
		const badMemory = cloneState(valid)
		mutate(badMemory)
		await assert.rejects(memory.saveSenderKeyState('own:g1', badMemory), hasCode('signal/invalid-record'))

		const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
		const badAdapter = cloneState(valid)
		mutate(badAdapter)
		await assert.rejects(adapter.signalStore.saveSenderKeyState('own:g1', badAdapter), hasCode('auth-state/invalid-record'))
	}

	// Controls: the untouched state saves in both stores.
	await new InMemorySignalStore().saveSenderKeyState('own:g1', cloneState(valid))
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await adapter.signalStore.saveSenderKeyState('own:g1', cloneState(valid))
	assert.ok(await adapter.signalStore.loadSenderKeyState('own:g1'))
})

test('HB-625 add. 13: padded/internal-whitespace/control store keys are refused in both stores', async () => {
	const valid = await freshState()
	const peerKey = new Uint8Array(33).fill(1)
	peerKey[0] = 0x05
	for (const badKey of [' 6281281@s.whatsapp.net.0 ', '6281 @s.whatsapp.net', '6281\u0001@s.whatsapp.net']) {
		const memory = new InMemorySignalStore()
		await assert.rejects(memory.saveSession(badKey, '{"x":1}'), hasCode('signal/invalid-record'))
		await assert.rejects(memory.savePeerIdentity(badKey, peerKey), hasCode('signal/invalid-record'))
		await assert.rejects(memory.saveSenderKeyState(badKey, cloneState(valid)), hasCode('signal/invalid-record'))
		await assert.rejects(memory.saveRetiredSenderKeyIds(badKey, [1]), hasCode('signal/invalid-record'))

		const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
		await assert.rejects(adapter.signalStore.saveSession(badKey, '{"x":1}'), hasCode('auth-state/invalid-record'))
		await assert.rejects(adapter.signalStore.savePeerIdentity(badKey, peerKey), hasCode('auth-state/invalid-record'))
		await assert.rejects(adapter.signalStore.saveSenderKeyState(badKey, cloneState(valid)), hasCode('auth-state/invalid-id'))
		await assert.rejects(adapter.signalStore.saveRetiredSenderKeyIds(badKey, [1]), hasCode('auth-state/invalid-id'))
	}

	// Control: a canonical address saves.
	await new InMemorySignalStore().saveSession('6281281@s.whatsapp.net.0', await genuineSessionText())
})

test('HB-625 add. 14: adapter enforces the 4096 distributionMessage cap like the memory store', async () => {
	const valid = await freshState()
	// A still-parseable, still-consistent envelope padded past the cap
	// with JSON trailing whitespace: only the size cap can refuse it.
	const padded = new TextEncoder().encode(`${new TextDecoder().decode(valid.distributionMessage)}${' '.repeat(5000)}`)
	const oversized = cloneState(valid)
	oversized.distributionMessage = padded
	await assert.rejects(
		new InMemorySignalStore().saveSenderKeyState('own:g1', cloneState(oversized)),
		hasCode('signal/invalid-record')
	)
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(adapter.signalStore.saveSenderKeyState('own:g1', oversized), hasCode('auth-state/invalid-record'))
})

test('HB-1018 add. 26: control/whitespace keys refused at backend, backend-return, and redis-prefix boundaries', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await assert.rejects(backend.set('default:session:6281\u0001x', 'v'), hasCode('auth-state/invalid-key'))
	await assert.rejects(backend.set('default:session:6281 x', 'v'), hasCode('auth-state/invalid-key'))
	await backend.set('default:session:6281x', 'v')

	// A backend returning a control-bearing key must not surface it
	// verbatim as a session address.
	const foreign = {
		get: async () => undefined,
		set: async () => undefined,
		delete: async () => undefined,
		list: async () => ['default:session:6281\u0001x']
	}
	const adapter = makeAuthStateFromStore(foreign)
	// HB-1015 add. 22 (3.0.22) supersedes the enumeration facet:
	// one control-bearing foreign key no longer vetoes the whole
	// enumeration — it is skipped, never surfaced verbatim; the
	// per-id load boundary below keeps the loud refusal.
	assert.deepEqual(await adapter.signalStore.sessionAddresses(), [])

	const redisClient = {
		get: async () => null,
		set: async () => undefined,
		del: async () => undefined,
		keys: async () => []
	}
	assert.throws(() => new RedisKeyValueStore(redisClient, 'auth\u0001:'), (err) => err && err.code === 'config/invalid-redis-prefix')
	// Control: a plain prefix constructs.
	assert.ok(new RedisKeyValueStore(redisClient, 'auth:'))
})

test('HB-1015 add. 4: load-side decode mirrors save-side caps (identity/pre-key/peer/sender/retired)', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const adapter = makeAuthStateFromStore(backend)
	const one = b64(new Uint8Array([7]))

	await backend.set('default:identity', JSON.stringify({ public: one, private: one }))
	await assert.rejects(adapter.signalStore.loadIdentity(), hasCode('auth-state/corrupt-record'))

	await backend.set('default:pre-key:3', JSON.stringify({ keyId: 3, public: one, private: one }))
	await assert.rejects(adapter.signalStore.loadPreKey(3), hasCode('auth-state/corrupt-record'))

	await backend.set('default:peer-identity:6281', one)
	await assert.rejects(adapter.signalStore.loadPeerIdentity('6281'), hasCode('auth-state/corrupt-record'))

	const valid = await freshState()
	const senderRecord = {
		keyId: valid.keyId,
		iteration: valid.iteration,
		chainKey: one,
		signingPublicKey: b64(valid.signingPublicKey),
		skippedMessageKeys: Array.from({ length: 3000 }, (_, i) => ({ iteration: i, messageKey: b64(new Uint8Array(32)) }))
	}
	await backend.set('default:sender-key:own:g1', JSON.stringify(senderRecord))
	await assert.rejects(adapter.signalStore.loadSenderKeyState('own:g1'), hasCode('auth-state/corrupt-record'))

	await backend.set('default:retired-sender-key-ids:own:g1', JSON.stringify(Array.from({ length: 3000 }, (_, i) => i + 1)))
	await assert.rejects(adapter.signalStore.loadRetiredSenderKeyIds('own:g1'), hasCode('auth-state/corrupt-record'))

	// Control: a record the adapter itself wrote loads back.
	const clean = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await clean.signalStore.saveSenderKeyState('own:g1', cloneState(valid))
	assert.ok(await clean.signalStore.loadSenderKeyState('own:g1'))
	await clean.signalStore.saveRetiredSenderKeyIds('own:g1', [1, 2])
	assert.deepEqual(await clean.signalStore.loadRetiredSenderKeyIds('own:g1'), [1, 2])
})

test('HB-982 add. 12: status copy depth, fetch batch, skipped/retired spread, and single-file entry caps bind', async () => {
	// Deep nesting: structured error, not a raw RangeError.
	let deep = { text: 'x' }
	for (let i = 0; i < 100_000; i += 1) deep = { nested: deep }
	const status = makeStatusStore()
	assert.throws(
		() => status.saveStatus({ id: 's1', author: '6281281@s.whatsapp.net', timestamp: 1, content: deep }),
		(err) => err && typeof err.code === 'string' && err.code.startsWith('runtime/')
	)

	// Fetch batch: 50.000 pulled entries are capped, not retained whole.
	const batch = Array.from({ length: 50_000 }, (_, i) => ({
		chatId: 'status@broadcast',
		id: `s${i}`,
		from: '6281281@s.whatsapp.net',
		timestamp: i,
		content: { text: 'hi' }
	}))
	const saved = makeStatusStore().fetchStatuses(batch)
	assert.ok(saved.length <= 10_000, `saved ${saved.length}`)

	// Memory store: over-cap lists refused (cap measured before spread).
	const valid = await freshState()
	const manySkipped = cloneState(valid)
	manySkipped.iteration = 30_000
	delete manySkipped.distributionMessage
	manySkipped.skippedMessageKeys = Array.from({ length: 20_000 }, (_, i) => ({
		iteration: i,
		messageKey: new Uint8Array(32)
	}))
	await assert.rejects(new InMemorySignalStore().saveSenderKeyState('own:g1', manySkipped), hasCode('signal/invalid-record'))
	await assert.rejects(
		new InMemorySignalStore().saveRetiredSenderKeyIds('own:g1', Array.from({ length: 20_000 }, (_, i) => i)),
		hasCode('signal/invalid-record')
	)

	// Single-file: 100.000 entries refused at load.
	const dir = await mkdtemp(join(tmpdir(), 'fix319-'))
	const path = join(dir, 'auth.json')
	const entries = {}
	for (let i = 0; i < 100_000; i += 1) entries[`default:k${i}`] = 'v'
	await writeFile(path, JSON.stringify({ version: 1, entries }))
	const fileStore = new SingleFileKeyValueStore(path)
	await assert.rejects(fileStore.list('default:'), hasCode('auth-state/corrupt-file'))
})

test('HB-1004 add. 62: Mongo cursor toArray is pinned once; a flipping getter cannot throw raw', async () => {
	let reads = 0
	const cursor = {}
	Object.defineProperty(cursor, 'toArray', {
		get() {
			reads += 1
			return reads === 1 ? async () => [{ _id: 'default:creds' }] : 42
		}
	})
	const collection = {
		findOne: async () => null,
		updateOne: async () => undefined,
		deleteOne: async () => undefined,
		find: () => cursor
	}
	const store = new MongoKeyValueStore(collection)
	assert.deepEqual(await store.list('default:'), ['default:creds'])
	assert.equal(reads, 1)
})

test('HB-1014 add. 3: clearAll waits out a sibling instance in-flight save on same backend+namespace', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await backend.set('default:creds', 'old')
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let gated = false
	const gatedBackend = {
		get: (key) => backend.get(key),
		set: async (key, value) => {
			if (key === 'default:creds' && !gated) {
				gated = true
				await gate
			}
			await backend.set(key, value)
		},
		delete: (key) => backend.delete(key),
		list: (prefix) => backend.list(prefix)
	}
	const a = makeAuthStateFromStore(gatedBackend)
	const b = makeAuthStateFromStore(gatedBackend)
	// HB-795 add. 43 / HB-625 add. 22: the creds boundary
	// proves each pair, so the fixture pairs are genuine.
	const pair = generateX25519KeyPair()
	const pairB = generateX25519KeyPair()
	const saveP = b.credsStore.save({ identityKey: pair, noiseKey: pairB, registrationId: 7 })
	await tick()
	const clearP = a.clearAll()
	await tick()
	release()
	await saveP
	await clearP
	assert.deepEqual(await backend.list('default:'), [])
	assert.equal(await a.credsStore.load(), undefined)
})

test('HB-1000 add. 1: two VersionStore instances over one storage never regress the remembered version', async () => {
	let stored
	let releaseWrite
	const writeGate = new Promise((resolve) => {
		releaseWrite = resolve
	})
	let firstWrite = true
	const storage = {
		read: async () => stored,
		write: async (text) => {
			if (firstWrite) {
				firstWrite = false
				await writeGate
			}
			stored = text
		}
	}
	const older = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 102] })
	const newer = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 103] })
	const olderP = older.resolve()
	await tick()
	const newerP = newer.resolve()
	await tick()
	releaseWrite()
	await olderP
	assert.deepEqual(await newerP, [2, 3000, 103])
	assert.deepEqual(await newer.remembered(), [2, 3000, 103])
})

test('HB-676 add. 36: onEvict thenable without catch / catch returning rejection stays isolated', async () => {
	const unhandled = []
	const onUnhandled = (err) => unhandled.push(err)
	process.on('unhandledRejection', onUnhandled)
	try {
		const hooks = [
			() => ({ then: (resolve, reject) => reject(new Error('thenable boom')) }),
			() => ({ catch: () => Promise.reject(new Error('catch-return boom')) })
		]
		for (const onEvict of hooks) {
			const store = new InMemorySignalStore({ onEvict })
			// Fill past the session cap (2.000) to force an eviction.
			const sessionText = await genuineSessionText()
			for (let i = 0; i <= 2000; i += 1) {
				await store.saveSession(`6281${i}@s.whatsapp.net.0`, sessionText)
			}
			assert.equal(store.evictionCounts().session, 1)
		}
		await tick()
		await tick()
		assert.deepEqual(unhandled, [])
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})


const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'length', { value: claimed })
	Object.defineProperty(bytes, 'byteLength', { value: claimed })
	return bytes
}

test('HB-1004 add. 69: shadowed length in adapter key material is measured intrinsically', async () => {
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	// Actual 1 byte claiming 33/32: refused, not persisted as 33/32.
	const fakePublic = shadowLength(new Uint8Array([0x05]), 33)
	const fakePrivate = shadowLength(new Uint8Array([7]), 32)
	await assert.rejects(
		adapter.signalStore.saveIdentity({ publicKey: fakePublic, privateKey: fakePrivate }),
		hasCode('auth-state/invalid-record')
	)
	await assert.rejects(adapter.signalStore.savePeerIdentity('6281', fakePublic), hasCode('auth-state/invalid-record'))

	// Actual 33 claiming 999: intrinsic length is right, and only the
	// real view is persisted (load returns exactly 33 bytes).
	const real = new Uint8Array(33).fill(4)
	real[0] = 0x05
	shadowLength(real, 999)
	await adapter.signalStore.savePeerIdentity('6281', real)
	const loaded = await adapter.signalStore.loadPeerIdentity('6281')
	assert.equal(loaded.length, 33)
	assert.deepEqual([...loaded], [...new Uint8Array(33).fill(4).map((v, i) => (i === 0 ? 0x05 : v))])
})

test('HB-1004 add. 66: shadowed byteLength in memory-store key material is measured intrinsically', async () => {
	const memory = new InMemorySignalStore()
	const fakePublic = shadowLength(new Uint8Array([0x05]), 33)
	const fakePrivate = shadowLength(new Uint8Array([7]), 32)
	await assert.rejects(
		memory.saveIdentity({ publicKey: fakePublic, privateKey: fakePrivate }),
		hasCode('signal/invalid-record')
	)
	await assert.rejects(memory.savePeerIdentity('6281', fakePublic), hasCode('signal/invalid-record'))

	const real = new Uint8Array(33).fill(4)
	real[0] = 0x05
	shadowLength(real, 999)
	await memory.savePeerIdentity('6281', real)
	assert.equal((await memory.loadPeerIdentity('6281')).length, 33)
})

test('HB-676 add. 39: onEvict thenable/catch-return stays isolated in BoundedMap and the adapter', async () => {
	const unhandled = []
	const onUnhandled = (err) => unhandled.push(err)
	process.on('unhandledRejection', onUnhandled)
	try {
		const hooks = [
			() => ({ then: (resolve, reject) => reject(new Error('thenable boom')) }),
			() => ({ catch: () => Promise.reject(new Error('catch-return boom')) })
		]
		for (const onEvict of hooks) {
			const map = new BoundedMap({ maxEntries: 1, onEvict })
			map.set('a', 1)
			map.set('b', 2)

			// Adapter: force a session eviction (cap 2.000).
			const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { onEvict })
			const sessionText = await genuineSessionText()
			for (let i = 0; i <= 2000; i += 1) {
				await adapter.signalStore.saveSession(`6281${i}@s.whatsapp.net.0`, sessionText)
			}
			assert.equal(adapter.evictionCounts().session, 1)
		}
		await tick()
		await tick()
		assert.deepEqual(unhandled, [])
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-982 add. 6: skipped/retired caps bind before the snapshot spread in the memory store', async () => {
	const valid = await freshState()
	let reads = 0
	const hostileSkipped = new Proxy(Array.from({ length: 20_000 }, (_, i) => ({ iteration: i, messageKey: new Uint8Array(32) })), {
		get(target, prop, receiver) {
			if (prop !== 'length') reads += 1
			return Reflect.get(target, prop, receiver)
		}
	})
	const state = cloneState(valid)
	state.iteration = 30_000
	delete state.distributionMessage
	state.skippedMessageKeys = hostileSkipped
	await assert.rejects(new InMemorySignalStore().saveSenderKeyState('own:g1', state), hasCode('signal/invalid-record'))
	// HB-1004 addendum 76 supersedes the zero-read claim: the length
	// claim is not the bound, so the store pulls at most cap+1
	// entries before refusing.
	assert.ok(reads <= 210, `skipped reads ${reads}`)

	let retiredReads = 0
	const hostileRetired = new Proxy(Array.from({ length: 20_000 }, (_, i) => i), {
		get(target, prop, receiver) {
			if (prop !== 'length') retiredReads += 1
			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(
		new InMemorySignalStore().saveRetiredSenderKeyIds('own:g1', hostileRetired),
		hasCode('signal/invalid-record')
	)
	assert.ok(retiredReads <= 210, `retired reads ${retiredReads}`)
})

test('HB-982 add. 16: entry-key and session-value caps bind before trim scans the caller string', async () => {
	const memory = new InMemorySignalStore()
	// Over-cap key/value refused with the structured error; the cap
	// check precedes trim/regex in the guard (code-read order), so a
	// multi-megabyte whitespace string is refused by length first.
	await assert.rejects(memory.saveSession(' '.repeat(5_000_000), '{"x":1}'), hasCode('signal/invalid-record'))
	await assert.rejects(
		memory.saveSession('6281281@s.whatsapp.net.0', ' '.repeat(9 * 1024 * 1024)),
		hasCode('signal/invalid-record')
	)
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(adapter.signalStore.saveSession(' '.repeat(5_000_000), '{"x":1}'), (err) => typeof err.code === 'string' && err.code.startsWith('auth-state/'))
	// Control: canonical save still works.
	await memory.saveSession('6281281@s.whatsapp.net.0', await genuineSessionText())
})
