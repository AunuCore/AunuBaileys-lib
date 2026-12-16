// fix314-g3-auth.test.mjs — 3.0.14 regression tests for the items
// filed after the fix campaign closed (heartbeat run-2552,
// auth-state/store focus):
// - HB-1014 add. 1: clearAll did not cover the four bare slots
//   (creds, identity, registration-id, pre-key-high-water), so a
//   save issued before the clear and still in flight at the
//   backend landed after it and resurrected logged-out state.
// - HB-625 add. 8: the auth-state SignalStore adapter had no
//   exact key lengths or array caps, diverging from
//   InMemorySignalStore (1-byte keys, 5000 skipped/retired
//   entries accepted).
// - HB-1015 add. 1: residual backend return shapes dereferenced
//   raw — a Mongo cursor that is null or lacks toArray, and a
//   SQL execute() returning a non-promise, threw raw TypeErrors.
// Fully offline; in-memory fakes only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	SqlKeyValueStore,
	makeAuthStateFromStore
} from '../dist/esm/store/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const b = (n, v = 1) => new Uint8Array(n).fill(v)
const hasCode = (code) => (error) => error?.code === code

test('HB-1014 add. 1: clearAll covers in-flight bare-slot saves', async () => {
	const inner = new MemoryAuthKeyValueStore()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const gated = {
		get: (k) => inner.get(k),
		set: async (k, v) => {
			if (/:(creds|identity|registration-id|pre-key-high-water)$/.test(k)) await gate
			return inner.set(k, v)
		},
		delete: (k) => inner.delete(k),
		list: (p) => inner.list(p)
	}
	const auth = makeAuthStateFromStore(gated)
	// HB-625 addendum 19 / HB-795 addendum 30: saves prove pair
	// consistency and identity != noise.
	const genuineIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const creds = {
		identityKey: { publicKey: genuineIdentity.publicKey.slice(1), privateKey: genuineIdentity.privateKey },
		noiseKey: { publicKey: genuineNoise.publicKey.slice(1), privateKey: genuineNoise.privateKey },
		registrationId: 7,
		me: { id: '6281281@s.whatsapp.net' }
	}
	const saves = [
		auth.credsStore.save(creds),
		auth.signalStore.saveIdentity(genuineIdentity),
		auth.signalStore.saveRegistrationId(7),
		auth.signalStore.savePreKeyHighWater(42)
	]
	await sleep(20)
	const clearing = auth.clearAll()
	await sleep(20)
	release()
	await Promise.all([...saves, clearing])
	assert.deepEqual(await inner.list('default:'), [])
	assert.equal(await auth.credsStore.load(), undefined)
	assert.equal(await auth.signalStore.loadPreKeyHighWater(), undefined)
})

test('HB-1014 add. 1: bare-slot saves after a clear still work', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveRegistrationId(9)
	await auth.clearAll()
	await auth.signalStore.saveRegistrationId(11)
	assert.equal(await auth.signalStore.loadRegistrationId(), 11)
})

test('HB-625 add. 8: adapter enforces exact key lengths and array caps', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const s = auth.signalStore
	await assert.rejects(s.saveIdentity({ publicKey: b(1), privateKey: b(1) }), hasCode('auth-state/invalid-record'))
	await assert.rejects(s.savePeerIdentity('peer', b(1)), hasCode('auth-state/invalid-record'))
	await assert.rejects(
		s.savePreKey({ keyId: 1, keyPair: { publicKey: b(1), privateKey: b(1) } }),
		hasCode('auth-state/invalid-record')
	)
	await assert.rejects(
		s.saveSignedPreKey({ keyId: 1, keyPair: { publicKey: b(33), privateKey: b(32) }, signature: b(1) }),
		hasCode('auth-state/invalid-record')
	)
	await assert.rejects(
		s.saveSenderKeyState('g1', {
			keyId: 1,
			iteration: 0,
			chainKey: b(32),
			signingPublicKey: b(33),
			skippedMessageKeys: Array.from({ length: 5000 }, (_, i) => ({ iteration: i, messageKey: b(32) }))
		}),
		hasCode('auth-state/invalid-record')
	)
	await assert.rejects(
		s.saveRetiredSenderKeyIds(
			'g1',
			Array.from({ length: 5000 }, (_, i) => i)
		),
		hasCode('auth-state/invalid-record')
	)
	// Valid shapes still accepted (genuine pair: HB-625 addendum 19).
	await s.saveIdentity(await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair())
	await s.savePeerIdentity('peer', b(33, 5))
	await s.saveRetiredSenderKeyIds('g1', [1, 2, 3])
	assert.deepEqual(await s.loadRetiredSenderKeyIds('g1'), [1, 2, 3])
})

test('HB-1015 add. 1: malformed Mongo cursor and SQL execute returns are structured errors', async () => {
	const mongoNullCursor = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({}),
		deleteOne: async () => ({}),
		find: () => null
	})
	await assert.rejects(mongoNullCursor.list('default:'), hasCode('auth-state/corrupt-record'))
	const mongoNoToArray = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({}),
		deleteOne: async () => ({}),
		find: () => ({})
	})
	await assert.rejects(mongoNoToArray.list('default:'), hasCode('auth-state/corrupt-record'))
	const sqlSyncExecute = new SqlKeyValueStore({ execute: () => undefined, query: async () => [] }, 'sqlite')
	assert.equal(await sqlSyncExecute.get('default:creds'), undefined)
	const mongoOk = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({}),
		deleteOne: async () => ({}),
		find: () => ({ toArray: async () => [{ _id: 'default:creds', value: 'x' }] })
	})
	assert.deepEqual(await mongoOk.list('default:'), ['default:creds'])
})
