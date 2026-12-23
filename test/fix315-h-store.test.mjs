// fix315-h-store.test.mjs — 3.0.15 regression tests (heartbeat
// run-2559, auth-state/store focus):
// - HB-625 add. 9: whitespace-only keys passed the save boundary
//   of both SignalStore implementations.
// - HB-1015 add. 2: SQL/Mongo get did not match the returned
//   row/document identity; duplicate backend keys flowed through.
// - HB-1014 add. 2: clearAll kept deleting after dispose.
// Fully offline: fake backends only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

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
	makeAuthStateFromStore,
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'

const senderState = () => ({
	keyId: 1,
	iteration: 0,
	chainKey: new Uint8Array(32).fill(7),
	signingPublicKey: new Uint8Array(33).fill(5),
	skippedMessageKeys: []
})

const hasCode = (code) => (err) => err && err.code === code

test('HB-625 add. 9: whitespace-only save keys are refused by both signal stores', async () => {
	for (const [name, store, prefix] of [
		['adapter', makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore, 'auth-state'],
		['memory', new InMemorySignalStore(), 'signal']
	]) {
		await assert.rejects(store.saveSession(' \n\t', SESSION_TEXT), hasCode(`${prefix}/invalid-record`), name)
		await assert.rejects(store.savePeerIdentity(' ', new Uint8Array(33).fill(5)), hasCode(`${prefix}/invalid-record`), name)
		await assert.rejects(
			store.saveSenderKeyState(' ', senderState()),
			hasCode(name === 'adapter' ? 'auth-state/invalid-id' : 'signal/invalid-record'),
			name
		)
		await assert.rejects(
			store.saveRetiredSenderKeyIds(' ', [1]),
			hasCode(name === 'adapter' ? 'auth-state/invalid-id' : 'signal/invalid-record'),
			name
		)
		assert.deepEqual(await store.sessionAddresses(), [], name)
		assert.deepEqual(await store.peerIdentityIds(), [], name)
		// Controls: real keys still save and load.
		await store.saveSession('6281.1', SESSION_TEXT)
		assert.equal(await store.loadSession('6281.1'), SESSION_TEXT, name)
		await store.saveSenderKeyState('6281@g.us', senderState())
		assert.ok(await store.loadSenderKeyState('6281@g.us'), name)
	}
})

test('HB-1015 add. 2: backend get refuses a row/document for another key; duplicate keys dedup', async () => {
	const sqlWrong = new SqlKeyValueStore(
		{ execute: async () => undefined, query: async () => [{ k: 'other:creds', v: 'SECRET-OTHER' }] },
		'sqlite'
	)
	await assert.rejects(sqlWrong.get('default:creds'), hasCode('auth-state/corrupt-record'))
	const sqlOk = new SqlKeyValueStore(
		{ execute: async () => undefined, query: async () => [{ k: 'default:creds', v: 'MINE' }] },
		'sqlite'
	)
	assert.equal(await sqlOk.get('default:creds'), 'MINE', 'control: matching row returns its value')

	const mongoWrong = new MongoKeyValueStore({
		findOne: async () => ({ _id: 'other:creds', value: 'SECRET-OTHER' }),
		updateOne: async () => undefined,
		deleteOne: async () => undefined,
		find: () => ({ toArray: async () => [] })
	})
	await assert.rejects(mongoWrong.get('default:creds'), hasCode('auth-state/corrupt-record'))

	const deleteCounts = new Map()
	const dupAuth = makeAuthStateFromStore({
		get: async () => undefined,
		set: async () => undefined,
		delete: async (key) => {
			deleteCounts.set(key, (deleteCounts.get(key) ?? 0) + 1)
		},
		list: async (prefix) =>
			prefix.includes('pre-key:')
				? ['default:pre-key:5', 'default:pre-key:5', 'default:pre-key:7']
				: prefix.includes('session:')
					? ['default:session:6281.1', 'default:session:6281.1']
					: ['default:creds', 'default:creds']
	})
	assert.deepEqual(await dupAuth.signalStore.preKeyIds(), [5, 7])
	assert.deepEqual(await dupAuth.signalStore.sessionAddresses(), ['6281.1'])
	await dupAuth.clearAll()
	// HB-1014 add. 6: clearAll deletes the five bare slots
	// before the sweep; the duplicated creds entry in the
	// enumeration is still deleted exactly once.
	assert.equal(deleteCounts.get('default:creds'), 1, 'one key is deleted once')
	assert.equal(deleteCounts.size, 5, 'only the five bare slots were deleted')
})

test('HB-1014 add. 2: clearAll stops when dispose lands mid-flight', async () => {
	const entries = new Map([
		['default:creds', 'C'],
		['default:session:6281.1', 'S']
	])
	let releaseList
	const gate = new Promise((resolve) => {
		releaseList = resolve
	})
	const auth = makeAuthStateFromStore({
		get: async (key) => entries.get(key),
		set: async (key, value) => entries.set(key, value),
		// Batch 3.1.1 amendment (fix1833): a false delete ack is
		// a definitive refusal now; the fixture answers void.
		delete: async (key) => {
			entries.delete(key)
		},
		list: async () => {
			await gate
			return [...entries.keys()]
		}
	})
	const pending = auth.clearAll()
	auth.dispose()
	releaseList()
	await assert.rejects(pending, hasCode('auth-state/closed'))
	assert.deepEqual([...entries.keys()].sort(), ['default:creds', 'default:session:6281.1'], 'records intact')

	// Control: an undisposed clearAll still sweeps everything.
	const entries2 = new Map([['default:creds', 'C']])
	const auth2 = makeAuthStateFromStore({
		get: async (key) => entries2.get(key),
		set: async () => undefined,
		delete: async (key) => {
			entries2.delete(key)
		},
		list: async () => [...entries2.keys()]
	})
	await auth2.clearAll()
	assert.deepEqual([...entries2.keys()], [])
})
