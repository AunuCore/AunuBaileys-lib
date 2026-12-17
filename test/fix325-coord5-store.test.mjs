// fix325-coord5-store.test.mjs — batch 3.0.25 COORD5 items
// 322 (HB-627 add. 22), 323 (HB-1015 add. 35), 324 (HB-729
// add. 29), 325 (HB-625 add. 23), 326 (HB-725 add. 6).
// Trials fail without the fixes; controls pin valid paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, SqlKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const chainIdOf = (u) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 0x05
	bytes[1] = u
	return Buffer.from(bytes).toString('base64')
}

const pubKey = (u) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 0x05
	bytes[1] = u
	return bytes
}

const validState = (extra = {}) => ({
	keyId: 1,
	iteration: 2,
	chainKey: new Uint8Array(32).fill(3),
	signingPublicKey: pubKey(9),
	skippedMessageKeys: [{ iteration: 1, messageKey: new Uint8Array(32).fill(4) }],
	...extra
})

const freshAuth = () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	return { backend, auth, signalStore: auth.signalStore, credsStore: auth.credsStore }
}

const findKey = async (backend, part) => {
	const keys = await backend.list('')
	const found = keys.find((key) => key.includes(part))
	assert.ok(found !== undefined, `backend key containing ${part}`)
	return found
}

// ---- item 322: adapter tombstone chainId domain ------------------------------------------------

test('item 322: the adapter refuses a non-canonical tombstone chainId at save', async () => {
	const { signalStore } = freshAuth()
	assert.equal(
		await codeOf(() => signalStore.saveSessionPruneTombstones('628222.1', [{ chainId: 'chain-a', evictedThrough: 5, wholeChain: false }])),
		'auth-state/invalid-record'
	)
	assert.equal(
		await codeOf(() =>
			signalStore.saveSessionPruneTombstones('628222.1', [{ chainId: `${chainIdOf(9)}=`, evictedThrough: 5, wholeChain: false }])
		),
		'auth-state/invalid-record',
		'surplus padding is not the canonical spelling'
	)
})

test('item 322: a stored non-canonical tombstone chainId is corrupt at load', async () => {
	const { backend, signalStore } = freshAuth()
	await signalStore.saveSessionPruneTombstones('628222.1', [{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false }])
	const key = await findKey(backend, 'session-prune-tombstones')
	await backend.set(key, JSON.stringify([{ chainId: 'chain-a', evictedThrough: 5, wholeChain: false }]))
	assert.equal(await codeOf(() => signalStore.loadSessionPruneTombstones('628222.1')), 'auth-state/corrupt-record')
})

test('item 322 control: a canonical chainId round-trips through the adapter', async () => {
	const { signalStore } = freshAuth()
	await signalStore.saveSessionPruneTombstones('628222.1', [{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false }])
	assert.deepEqual(await signalStore.loadSessionPruneTombstones('628222.1'), [
		{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false }
	])
})

// ---- item 323: load-side unknown keys -----------------------------------------------------------

test('item 323: a stored pairing window with an unknown key is corrupt', async () => {
	const { backend, credsStore } = freshAuth()
	await credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 1_700_000_000_000 })
	assert.deepEqual(await credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: 1_700_000_000_000 })
	const key = await findKey(backend, 'pairing-window')
	await backend.set(key, JSON.stringify({ attempts: 1, windowStartedAt: 1_700_000_000_000, bonusAttempts: 9 }))
	assert.equal(await codeOf(() => credsStore.loadPairingWindow()), 'auth-state/corrupt-record')
})

test('item 323: a stored holders record with an unknown key is corrupt', async () => {
	const { backend, signalStore } = freshAuth()
	await signalStore.saveGroupSenderKeyHolders('120363001@g.us', { keyId: 1, holders: ['628111.1'] })
	assert.deepEqual(await signalStore.loadGroupSenderKeyHolders('120363001@g.us'), { keyId: 1, holders: ['628111.1'] })
	const key = await findKey(backend, 'group-sender-key-holders')
	await backend.set(key, JSON.stringify({ keyId: 1, holders: ['628111.1'], extraHolders: ['628999.1'] }))
	assert.equal(await codeOf(() => signalStore.loadGroupSenderKeyHolders('120363001@g.us')), 'auth-state/corrupt-record')
})

test('item 323: a stored tombstone entry with an unknown key is corrupt', async () => {
	const { backend, signalStore } = freshAuth()
	await signalStore.saveSessionPruneTombstones('628222.1', [{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false }])
	const key = await findKey(backend, 'session-prune-tombstones')
	await backend.set(key, JSON.stringify([{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false, evictedExtra: 99 }]))
	assert.equal(await codeOf(() => signalStore.loadSessionPruneTombstones('628222.1')), 'auth-state/corrupt-record')
})

// ---- item 324: save-side unknown keys -----------------------------------------------------------

test('item 324: the adapter refuses unknown keys on a sender-key state save', async () => {
	const { signalStore } = freshAuth()
	assert.equal(await codeOf(() => signalStore.saveSenderKeyState('own:1', validState({ bogusKey: 1 }))), 'auth-state/invalid-record')
	assert.equal(
		await codeOf(() =>
			signalStore.saveSenderKeyState('own:1', validState({ skippedMessageKeys: [{ iteration: 1, messageKey: new Uint8Array(32), extra: 1 }] }))
		),
		'auth-state/invalid-record'
	)
})

test('item 324: the memory store refuses unknown keys on a sender-key state save', async () => {
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveSenderKeyState('own:1', validState({ bogusKey: 1 }))), 'signal/invalid-record')
	assert.equal(
		await codeOf(() =>
			store.saveSenderKeyState('own:1', validState({ skippedMessageKeys: [{ iteration: 1, messageKey: new Uint8Array(32), extra: 1 }] }))
		),
		'signal/invalid-record'
	)
})

test('item 324: holders, pairing-window and tombstone saves refuse unknown keys', async () => {
	const { signalStore, credsStore } = freshAuth()
	assert.equal(
		await codeOf(() => signalStore.saveGroupSenderKeyHolders('120363001@g.us', { keyId: 1, holders: ['628111.1'], bogus: 1 })),
		'auth-state/invalid-record'
	)
	assert.equal(
		await codeOf(() => credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 1_700_000_000_000, bogus: 1 })),
		'auth-state/invalid-pairing-window'
	)
	assert.equal(
		await codeOf(() =>
			signalStore.saveSessionPruneTombstones('628222.1', [{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false, bogus: 1 }])
		),
		'auth-state/invalid-record'
	)

	const memory = new InMemorySignalStore()
	assert.equal(
		await codeOf(() => memory.saveGroupSenderKeyHolders('120363001@g.us', { keyId: 1, holders: ['628111.1'], bogus: 1 })),
		'signal/invalid-record'
	)
	assert.equal(
		await codeOf(() =>
			memory.saveSessionPruneTombstones('628222.1', [{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false, bogus: 1 }])
		),
		'signal/invalid-record'
	)
})

test('item 324 control: clean saves still land in both stores', async () => {
	const { signalStore } = freshAuth()
	await signalStore.saveSenderKeyState('own:1', validState())
	assert.equal((await signalStore.loadSenderKeyState('own:1')).iteration, 2)
	const memory = new InMemorySignalStore()
	await memory.saveSenderKeyState('own:1', validState())
	assert.equal((await memory.loadSenderKeyState('own:1')).iteration, 2)
})

// ---- item 325: MySQL key cap --------------------------------------------------------------------

const fakeSqlClient = () => {
	const executed = []
	return {
		executed,
		execute: async (sql, params) => {
			executed.push([sql, params])
			return {}
		},
		query: async () => []
	}
}

test('item 325: the MySQL key column carries the 768 cap and longer keys refuse', async () => {
	const client = fakeSqlClient()
	const store = new SqlKeyValueStore(client, 'mysql')
	await store.set('k'.repeat(600), 'v')
	const create = client.executed.find(([sql]) => sql.startsWith('CREATE TABLE'))
	assert.ok(create[0].includes('VARCHAR(768)'), create[0])
	assert.equal(await codeOf(() => store.set('k'.repeat(800), 'v')), 'auth-state/invalid-key')
	assert.equal(await codeOf(() => store.get('k'.repeat(1024))), 'auth-state/invalid-key')
	assert.equal(await codeOf(() => store.delete('k'.repeat(769))), 'auth-state/invalid-key')
	assert.equal(await store.get('k'.repeat(600)), undefined)
})

test('item 325 control: sqlite keeps the 1024 key contract', async () => {
	const client = fakeSqlClient()
	const store = new SqlKeyValueStore(client, 'sqlite')
	await store.set('k'.repeat(1024), 'v')
	assert.equal(await codeOf(() => store.set('k'.repeat(1025), 'v')), 'auth-state/invalid-key')
})

// ---- item 326: clearAll resets eviction state ----------------------------------------------------

test('item 326: a sibling write after clearAll is not aged as a pre-clear baseline key', async () => {
	const { backend, signalStore: seedStore } = freshAuth()
	// Seed 1000 pre-existing sender-key records directly, then
	// one adapter save on a fresh instance fixes the baseline
	// and trims old0000.
	await seedStore.saveSenderKeyState('seed', validState())
	const seedKey = await findKey(backend, 'sender-key:')
	const seedText = await backend.get(seedKey)
	const keyPrefix = seedKey.slice(0, seedKey.length - 'seed'.length)
	for (let i = 0; i < 1000; i++) {
		await backend.set(`${keyPrefix}old${String(i).padStart(4, '0')}`, seedText)
	}

	const auth = makeAuthStateFromStore(backend)
	const signalStore = auth.signalStore
	await signalStore.saveSenderKeyState('trigger', validState())
	assert.equal(await backend.get(`${keyPrefix}old0000`), undefined, 'the baseline trim took old0000')

	await auth.clearAll()
	// A sibling instance writes old0001 fresh after the clear.
	await backend.set(`${keyPrefix}old0001`, seedText)
	// Refill to one over the cap through this instance.
	for (let i = 0; i < 1000; i++) {
		await signalStore.saveSenderKeyState(`fresh${String(i).padStart(4, '0')}`, validState())
	}

	assert.notEqual(await backend.get(`${keyPrefix}old0001`), undefined, 'the fresh sibling record survives the trim')
	assert.equal(await backend.get(`${keyPrefix}fresh0000`), undefined, 'the oldest refill record is the victim')
})
