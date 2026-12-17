// fix327-c2-authstore-baseline.test.mjs — batch 3.0.27 cluster C2
// items 19 (HB-725 add. 10, fix1085), 83 (HB-725 add. 11, fix1149)
// and 85 (HB-982 add. 159, fix1151).
//
// fix1085: a sibling instance's eviction baseline survived another
// instance's clearAll — a fresh post-clear record whose key sat in
// the stale baseline aged 0 and was evicted first.
// fix1149: clearAll restarted only baselines already fixed — a
// collection first trimmed after the clear fixed its baseline from
// post-clear keys, ageing a sibling's fresh write 0.
// fix1151: MemoryAuthKeyValueStore had no entry ceiling — set grew
// without bound and list copied every key, unlike every sibling
// backend. Trials fail without the fixes; controls pin valid paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const pubKey = (u) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 0x05
	bytes[1] = u
	return bytes
}

const validState = () => ({
	keyId: 1,
	iteration: 2,
	chainKey: Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 256),
	signingPublicKey: pubKey(9),
	skippedMessageKeys: [{ iteration: 1, messageKey: Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 5) % 256) }]
})

const stateKeyOf = (label) => `peer:120363012345678901@g.us:${label}.1`
const PK = stateKeyOf('628111')
const CAP = 1_000

const senderKeysOf = async (backend) => (await backend.list('default:sender-key:')).map((key) => key.slice('default:sender-key:'.length))

test('fix1085 (HB-725 add. 10): a sibling baseline does not age a fresh post-clear record 0', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const a = makeAuthStateFromStore(backend)
	const b = makeAuthStateFromStore(backend)
	// Seed two raw records; B's first save fixes B's baseline over them.
	await backend.set(`default:sender-key:${PK}`, 'seed')
	await backend.set(`default:sender-key:${stateKeyOf('628222')}`, 'seed')
	await b.signalStore.saveSenderKeyState(stateKeyOf('628333'), validState())
	// A clears the namespace, then saves a fresh record under the
	// baseline-named key.
	await a.clearAll()
	await a.signalStore.saveSenderKeyState(PK, validState())
	// B fills the collection past its cap; the oldest B write is the
	// lawful victim, never A's fresh post-clear record.
	for (let i = 0; i < CAP; i += 1) {
		await b.signalStore.saveSenderKeyState(stateKeyOf(String(700000 + i)), validState())
	}
	const keys = await senderKeysOf(backend)
	assert.ok(keys.includes(PK), 'the fresh post-clear record survives the sibling trim')
	assert.ok(!keys.includes(stateKeyOf('700000')), 'the oldest sibling write is the eviction victim')
})

test('fix1149 (HB-725 add. 11): a collection first trimmed after clear does not baseline post-clear keys', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const a = makeAuthStateFromStore(backend)
	const b = makeAuthStateFromStore(backend)
	// A never trims this collection before its clear, so no baseline
	// entry exists for the clear to restart.
	await a.clearAll()
	const fresh = stateKeyOf('628999')
	await b.signalStore.saveSenderKeyState(fresh, validState())
	for (let i = 0; i < CAP; i += 1) {
		await a.signalStore.saveSenderKeyState(stateKeyOf(String(710000 + i)), validState())
	}
	const keys = await senderKeysOf(backend)
	assert.ok(keys.includes(fresh), "the sibling's fresh post-clear write survives")
	assert.ok(!keys.includes(stateKeyOf('710000')), "the clearing instance's oldest write is the victim")
})

test('fix1149 control: a baseline fixed before the clear already protected the fresh write', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const a = makeAuthStateFromStore(backend)
	const b = makeAuthStateFromStore(backend)
	await a.signalStore.saveSenderKeyState(stateKeyOf('628555'), validState())
	await a.clearAll()
	const fresh = stateKeyOf('628999')
	await b.signalStore.saveSenderKeyState(fresh, validState())
	for (let i = 0; i < CAP; i += 1) {
		await a.signalStore.saveSenderKeyState(stateKeyOf(String(720000 + i)), validState())
	}
	const keys = await senderKeysOf(backend)
	assert.ok(keys.includes(fresh), "the sibling's fresh post-clear write survives")
	assert.ok(!keys.includes(stateKeyOf('720000')), "the clearing instance's oldest write is the victim")
})

test('fix1151 (HB-982 add. 159): the memory backend refuses a new entry past the 50.000 ceiling', async () => {
	const backend = new MemoryAuthKeyValueStore()
	for (let i = 0; i < 50_000; i += 1) {
		await backend.set(`key-${i}`, 'v')
	}
	assert.equal(await codeOf(() => backend.set('key-50000', 'v')), 'auth-state/corrupt-record')
	assert.equal((await backend.list('')).length, 50_000)
	// Overwriting an existing entry at the ceiling stays lawful.
	await backend.set('key-0', 'w')
	assert.equal(await backend.get('key-0'), 'w')
	// A delete frees a slot for a new entry.
	await backend.delete('key-1')
	await backend.set('key-50000', 'v')
	assert.equal(await backend.get('key-50000'), 'v')
})
