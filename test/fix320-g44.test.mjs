// fix320-g44.test.mjs — batch 3.0.20 group G44 (run-2748, focus 6
// auth-state/store) regressions, items 620-625:
//
//   HB-1046 addendum 1 (620): the auth-state adapter judged pin
//   eviction victims by write order only, so a pin loaded daily
//   but written once at first contact was still the first victim
//   past the cap — the memory store's load-recency fix (item
//   595) had no adapter facet.
//   HB-759 addendum 4 (621): sticky eviction suppression in both
//   SignalStores judged rescue hops by key membership alone, so
//   a freed key reused with a fresh value displaced the next
//   victim silently; BoundedMap already judged by value
//   identity (addendum 3).
//   HB-1014 addendum 5 (622): a save issued after clearAll's
//   epoch bump but during its delete sweep landed mid-sweep —
//   resolved successful, then deleted by the sweep or left
//   resurrected past the logout.
//   HB-1015 addendum 20 (623): adapter decode accepted records
//   the save side refuses — mismatched identity/pre-key pairs,
//   an unverifiable signed-pre-key signature, a deep-bad
//   session — verbatim from a foreign or corrupt backend.
//   HB-982 addendum 94 (624): the Mongo list walk counted
//   foreign documents against the enumeration cap, so a shared
//   collection past 50.000 foreign documents wedged list() for
//   a namespace holding one key (the SQL walk was split in
//   addendum 91; Mongo was not).
//   HB-676 addendum 91 (625): a backend method that threw or
//   rejected with a plain Error escaped load/save and the
//   Mongo list raw, without a structured auth-state/* code.
//
// Trials mirror the run-2748 adjudication probe and fail without
// their fix; controls pin the behaviour that must not change
// (rescue hops stay suppressed, marks round-trip, the own-key
// enumeration cap still binds). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { isKeyPairConsistent } from '../dist/esm/signal/signal-store.js'
import { MemoryAuthKeyValueStore, MongoKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? err.code : `raw:${err?.constructor?.name ?? typeof err}`)
const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

const pin = (fill) => {
	const bytes = Buffer.alloc(33, fill)
	bytes[0] = 0x05
	return new Uint8Array(bytes)
}
const pinB64 = (fill) => Buffer.from(pin(fill)).toString('base64')
const pad5 = (i) => String(i).padStart(5, '0')
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const pair33 = () => {
	const kp = engine.curve.generateKeyPair()
	const pub = kp.pubKey.length === 33 ? new Uint8Array(kp.pubKey) : new Uint8Array(Buffer.concat([Buffer.from([0x05]), kp.pubKey]))
	return { publicKey: pub, privateKey: new Uint8Array(kp.privKey) }
}

const seedAdapterPins = async (store, count = 10_000) => {
	for (let i = 0; i < count; i += 1) {
		await store.set(`default:peer-identity:peer${pad5(i)}`, pinB64(1))
	}
}

// --- HB-1046 addendum 1 (620) -------------------------------------

test('HB-1046 addendum 1 (fix320-adapter-pin-load-recency): a loaded adapter pin survives the trim', async () => {
	const store = new MemoryAuthKeyValueStore()
	await seedAdapterPins(store)
	const evicted = []
	const auth = makeAuthStateFromStore(store, { onEvict: (e) => evicted.push(`${e.kind}:${e.key}`) })
	for (let i = 0; i < 3; i += 1) {
		assert.ok((await auth.signalStore.loadPeerIdentity('peer00000')) !== undefined, 'the active pin loads')
	}
	await auth.signalStore.savePeerIdentity('peer10000', pin(1))
	assert.ok((await auth.signalStore.loadPeerIdentity('peer00000')) !== undefined, 'a pin loaded before the trim is not the victim')
	assert.deepEqual(evicted, ['peerIdentity:peer-identity:peer00001'], 'the next-oldest idle pin is evicted instead')
	auth.dispose()
})

test('HB-1046 addendum 1 control: an adapter pin never loaded is still the first victim', async () => {
	const store = new MemoryAuthKeyValueStore()
	await seedAdapterPins(store)
	const evicted = []
	const auth = makeAuthStateFromStore(store, { onEvict: (e) => evicted.push(`${e.kind}:${e.key}`) })
	await auth.signalStore.savePeerIdentity('peer10000', pin(1))
	assert.equal(await auth.signalStore.loadPeerIdentity('peer00000'), undefined, 'the idle pin ages out')
	assert.deepEqual(evicted, ['peerIdentity:peer-identity:peer00000'])
	auth.dispose()
})

// --- HB-759 addendum 4 (621) --------------------------------------

test('HB-759 addendum 4 (fix320-store-evicted-key-reuse-notice): memory store notifies the victim of a reused key', async () => {
	const notified = []
	const mem = new InMemorySignalStore({ onEvict: (e) => notified.push(`${e.kind}:${e.key}`) })
	for (let i = 0; i < 10_000; i += 1) {
		await mem.savePeerIdentity(`p${pad5(i)}`, pin(1))
	}
	await mem.savePeerIdentity('p10000', pin(1))
	assert.deepEqual(notified, ['peerIdentity:p00000'], 'the first eviction is notified')
	await mem.savePeerIdentity('p00000', pin(2))
	assert.ok(notified.includes('peerIdentity:p00001'), 'a freed key reused with a fresh value notifies its victim')
	assert.equal(mem.evictionCounts().peerIdentity, 2)
})

test('HB-759 addendum 4 control: memory store still suppresses a same-value rescue hop', async () => {
	const notified = []
	const mem = new InMemorySignalStore({ onEvict: (e) => notified.push(`${e.kind}:${e.key}`) })
	for (let i = 0; i < 10_000; i += 1) {
		await mem.savePeerIdentity(`p${pad5(i)}`, pin(1))
	}
	await mem.savePeerIdentity('p10000', pin(1))
	await mem.savePeerIdentity('p00000', pin(1))
	assert.deepEqual(notified, ['peerIdentity:p00000'], 'writing back the evicted value is a rescue hop and stays suppressed')
	assert.equal(mem.evictionCounts().peerIdentity, 2, 'the rescue eviction is still counted')
})

test('HB-759 addendum 4 (fix320-store-evicted-key-reuse-notice): adapter notifies the victim of a reused key', async () => {
	const store = new MemoryAuthKeyValueStore()
	await seedAdapterPins(store)
	const notified = []
	const auth = makeAuthStateFromStore(store, { onEvict: (e) => notified.push(`${e.kind}:${e.key}`) })
	await auth.signalStore.savePeerIdentity('peer10000', pin(1))
	assert.deepEqual(notified, ['peerIdentity:peer-identity:peer00000'], 'the first eviction is notified')
	await auth.signalStore.savePeerIdentity('peer00000', pin(2))
	assert.ok(notified.includes('peerIdentity:peer-identity:peer00001'), 'a freed key reused with a fresh value notifies its victim')
	assert.equal(auth.evictionCounts().peerIdentity, 2)
	auth.dispose()
})

test('HB-759 addendum 4 control: a hook-issued rescue save stays suppressed even with different bytes', async () => {
	const store = new MemoryAuthKeyValueStore()
	await seedAdapterPins(store)
	let hookCalls = 0
	let rescue
	const auth = makeAuthStateFromStore(store, {
		onEvict: (eviction) => {
			hookCalls += 1
			const identifier = eviction.key.slice('peer-identity:'.length)
			rescue = auth.signalStore.savePeerIdentity(identifier, pin(9))
		}
	})
	await auth.signalStore.savePeerIdentity('peer10000', pin(1))
	await rescue
	assert.equal(hookCalls, 1, 'the hook\u2019s own rescue eviction is not re-notified')
	assert.equal(auth.evictionCounts().peerIdentity, 2, 'both real evictions are counted')
	assert.deepEqual([...(await auth.signalStore.loadPeerIdentity('peer00000'))], [...pin(9)], 'the rescued pin is back')
	auth.dispose()
})

test('HB-759 addendum 4 control: adapter still suppresses a same-value rescue hop', async () => {
	const store = new MemoryAuthKeyValueStore()
	await seedAdapterPins(store)
	const notified = []
	const auth = makeAuthStateFromStore(store, { onEvict: (e) => notified.push(`${e.kind}:${e.key}`) })
	await auth.signalStore.savePeerIdentity('peer10000', pin(1))
	await auth.signalStore.savePeerIdentity('peer00000', pin(1))
	assert.deepEqual(notified, ['peerIdentity:peer-identity:peer00000'], 'writing back the evicted value is a rescue hop and stays suppressed')
	assert.equal(auth.evictionCounts().peerIdentity, 2, 'the rescue eviction is still counted')
	auth.dispose()
})

// --- HB-1014 addendum 5 (622) -------------------------------------

test('HB-1014 addendum 5 (fix320-clearall-concurrent-save): saves issued during the clear sweep fail structured', async () => {
	const inner = new MemoryAuthKeyValueStore()
	let releaseGate
	let enteredResolve
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const entered = new Promise((resolve) => {
		enteredResolve = resolve
	})
	let armed = true
	const gated = {
		get: (k) => inner.get(k),
		set: (k, v) => inner.set(k, v),
		delete: async (k) => {
			if (armed) {
				armed = false
				enteredResolve()
				await gate
			}
			return inner.delete(k)
		},
		list: (p) => inner.list(p)
	}
	const auth = makeAuthStateFromStore(gated)
	const bytes = (fill, length = 32) => Buffer.alloc(length, fill)
	const pair = () => { const g = generateX25519KeyPair(); return { public: g.publicKey, private: g.privateKey } }
	const creds1 = normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: 1111 })
	const creds2 = normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: 2222 })
	await auth.credsStore.save(creds1)
	await auth.signalStore.savePeerIdentity('oldpeer', pin(1))
	const clearing = auth.clearAll()
	await entered
	const savePin = await attempt(() => auth.signalStore.savePeerIdentity('newpeer', pin(2)))
	const saveCreds = await attempt(() => auth.credsStore.save(creds2))
	releaseGate()
	await clearing
	assert.equal(savePin.ok, false, 'a pin save issued during the sweep does not resolve successful')
	assert.equal(savePin.code, 'auth-state/cleared')
	assert.equal(saveCreds.ok, false, 'a creds save issued during the sweep does not resolve successful')
	assert.equal(saveCreds.code, 'auth-state/cleared')
	assert.equal(await auth.credsStore.load(), undefined, 'no credentials resurrect past the clear')
	assert.equal(await auth.signalStore.loadPeerIdentity('newpeer'), undefined, 'no pin resurrects past the clear')
	await auth.credsStore.save(creds2)
	assert.equal((await auth.credsStore.load())?.registrationId, 2222, 'a save after the clear lands normally')
	auth.dispose()
})

// --- HB-1015 addendum 20 (623) ------------------------------------

test('HB-1015 addendum 20 (fix320-authstate-load-consistency): decode mirrors the save-side consistency asserts', async () => {
	const pairA = pair33()
	const pairB = pair33()
	assert.ok(isKeyPairConsistent(pairA.publicKey, pairA.privateKey), 'setup pair is consistent')
	assert.ok(!isKeyPairConsistent(pairA.publicKey, pairB.privateKey), 'setup cross pair is inconsistent')
	const store = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(store)

	await store.set('default:identity', JSON.stringify({ public: b64(pairA.publicKey), private: b64(pairB.privateKey) }))
	const identity = await attempt(() => auth.signalStore.loadIdentity())
	assert.equal(identity.ok, false, 'a mismatched stored identity pair is refused at load')
	assert.equal(identity.code, 'auth-state/corrupt-record')

	await store.set('default:identity', JSON.stringify({ public: b64(pairA.publicKey), private: b64(pairA.privateKey) }))
	const identityOk = await attempt(() => auth.signalStore.loadIdentity())
	assert.equal(identityOk.ok, true, 'a consistent stored identity still loads')

	await store.set('default:pre-key:7', JSON.stringify({ keyId: 7, public: b64(pairA.publicKey), private: b64(pairB.privateKey) }))
	const preKey = await attempt(() => auth.signalStore.loadPreKey(7))
	assert.equal(preKey.ok, false, 'a mismatched stored pre-key pair is refused at load')
	assert.equal(preKey.code, 'auth-state/corrupt-record')

	const pairC = pair33()
	const garbageSig = new Uint8Array(Buffer.alloc(64, 7))
	await store.set('default:signed-pre-key:3', JSON.stringify({ keyId: 3, public: b64(pairC.publicKey), private: b64(pairC.privateKey), signature: b64(garbageSig) }))
	const signed = await attempt(() => auth.signalStore.loadSignedPreKey(3))
	assert.equal(signed.ok, false, 'a signed pre-key whose signature does not verify is refused at load')
	assert.equal(signed.code, 'auth-state/corrupt-record')
	const signedNewest = await attempt(() => auth.signalStore.loadSignedPreKey())
	assert.equal(signedNewest.ok, false, 'the newest-signed-pre-key load refuses it too')
	assert.equal(signedNewest.code, 'auth-state/corrupt-record')

	const goodSig = new Uint8Array(engine.curve.calculateSignature(Buffer.from(pairA.privateKey), Buffer.from(pairC.publicKey)))
	await store.set('default:signed-pre-key:3', JSON.stringify({ keyId: 3, public: b64(pairC.publicKey), private: b64(pairC.privateKey), signature: b64(goodSig) }))
	const signedOk = await attempt(() => auth.signalStore.loadSignedPreKey(3))
	assert.equal(signedOk.ok, true, 'a signed pre-key with a verifying signature still loads')

	await store.set('default:session:peer1', JSON.stringify({ _sessions: { abc: {} } }))
	const session = await attempt(() => auth.signalStore.loadSession('peer1'))
	assert.equal(session.ok, false, 'a deep-bad stored session is refused at load')
	assert.equal(session.code, 'auth-state/corrupt-record')
	auth.dispose()
})

test('HB-1015 addendum 20 control: a session the save side accepts loads verbatim', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const oneTime = bundle.preKeys[0]
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const peer = new EngineSignalProvider(auth.signalStore)
	await peer.processPeerBundle('628111', {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	})
	const loaded = await attempt(() => auth.signalStore.loadSession('628111.0'))
	assert.equal(loaded.ok, true, 'a genuine stored session passes the load-side consistency assert')
	assert.ok(typeof loaded.value === 'string' && loaded.value.length > 0)
	auth.dispose()
})

test('HB-1015 addendum 20 control: a signed pre-key superseded by an identity replacement still loads for the provider to judge', async () => {
	const pairA = pair33()
	const pairB = pair33()
	const pairC = pair33()
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveIdentity({ publicKey: pairA.publicKey, privateKey: pairA.privateKey })
	const sigA = new Uint8Array(engine.curve.calculateSignature(Buffer.from(pairA.privateKey), Buffer.from(pairC.publicKey)))
	await auth.signalStore.saveSignedPreKey({ keyId: 3, keyPair: pairC, signature: sigA })
	await auth.signalStore.saveIdentity({ publicKey: pairB.publicKey, privateKey: pairB.privateKey })
	const superseded = await attempt(() => auth.signalStore.loadSignedPreKey(3))
	assert.equal(superseded.ok, true, 'a record minted under the replaced identity loads (the reseed sweep verifies it against the old identity)')
	assert.equal(superseded.value?.keyId, 3)
	auth.dispose()
})

test('HB-1035 addendum 7 control: session-sync marks still round-trip through the adapter', async () => {
	const bytes = (fill, length = 32) => Buffer.alloc(length, fill)
	const pair = () => { const g = generateX25519KeyPair(); return { public: g.publicKey, private: g.privateKey } }
	const creds = normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: 4321, lastAccountSyncTimestamp: 1700000000, lastPropHash: 'propshash1' })
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.credsStore.save(creds)
	const loaded = await auth.credsStore.load()
	assert.equal(loaded?.lastAccountSyncTimestamp, 1700000000, 'the sync timestamp mark survives the round-trip')
	assert.equal(loaded?.lastPropHash, 'propshash1', 'the props hash mark survives the round-trip')
	auth.dispose()
})

// --- HB-982 addendum 94 (624) -------------------------------------

test('HB-982 addendum 94 (fix320-mongo-list-foreign-enumeration): foreign documents do not wedge the Mongo list', async () => {
	const foreign = []
	for (let i = 0; i < 50_001; i += 1) {
		foreign.push({ _id: `other:ns:key${i}` })
	}
	const allDocs = [...foreign, { _id: 'default:creds' }]
	const legacyCollection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => allDocs })
	}
	const mongo = new MongoKeyValueStore(legacyCollection)
	const listed = await attempt(() => mongo.list('default:'))
	assert.equal(listed.ok, true, 'a shared collection heavy with foreign documents still lists')
	assert.deepEqual(listed.value, ['default:creds'])
})

test('HB-982 addendum 94 control: the enumeration cap still binds own-prefix documents', async () => {
	const own = []
	for (let i = 0; i < 50_001; i += 1) {
		own.push({ _id: `default:key${i}` })
	}
	const collection = {
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => own })
	}
	const mongo = new MongoKeyValueStore(collection)
	const listed = await attempt(() => mongo.list('default:'))
	assert.equal(listed.ok, false, 'more own keys than the enumeration cap is still refused')
	assert.equal(listed.code, 'auth-state/corrupt-record')
})

// --- HB-676 addendum 91 (625) -------------------------------------

test('HB-676 addendum 91 (fix320-authstate-backend-throw-wrap): raw backend throws surface structured', async () => {
	const throwingGet = { get: () => { throw new Error('disk on fire') }, set: async () => undefined, delete: async () => undefined, list: async () => [] }
	const auth1 = makeAuthStateFromStore(throwingGet)
	const r1 = await attempt(() => auth1.signalStore.loadIdentity())
	assert.equal(r1.ok, false)
	assert.equal(r1.code, 'auth-state/backend-failed', 'a synchronous backend get throw is wrapped')
	auth1.dispose()

	const rejectingSet = { get: async () => undefined, set: async () => { throw new Error('nope') }, delete: async () => undefined, list: async () => [] }
	const auth2 = makeAuthStateFromStore(rejectingSet)
	const r2 = await attempt(() => auth2.signalStore.savePeerIdentity('peer1', pin(1)))
	assert.equal(r2.ok, false)
	assert.equal(r2.code, 'auth-state/backend-failed', 'a backend set rejection is wrapped')
	auth2.dispose()

	const throwingList = { get: async () => undefined, set: async () => undefined, delete: async () => undefined, list: () => { throw new Error('list boom') } }
	const auth3 = makeAuthStateFromStore(throwingList)
	const r3 = await attempt(() => auth3.signalStore.loadSignedPreKey())
	assert.equal(r3.ok, false)
	assert.equal(r3.code, 'auth-state/backend-failed', 'a backend list throw is wrapped')
	auth3.dispose()

	const mongoThrow = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => { throw new Error('cursor boom') }
	})
	const r4 = await attempt(() => mongoThrow.list('default:'))
	assert.equal(r4.ok, false)
	assert.equal(r4.code, 'auth-state/backend-failed', 'a Mongo find throw is wrapped')

	const mongoGetThrow = new MongoKeyValueStore({
		findOne: () => { throw new Error('findOne boom') },
		updateOne: async () => ({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => [] })
	})
	const r5 = await attempt(() => mongoGetThrow.get('default:creds'))
	assert.equal(r5.ok, false)
	assert.equal(r5.code, 'auth-state/backend-failed', 'a Mongo findOne throw is wrapped')
})

test('HB-676 addendum 91 controls: structured backend verdicts pass through unwrapped', async () => {
	const corruptGet = { get: async () => 'not-json', set: async () => undefined, delete: async () => undefined, list: async () => [] }
	const auth = makeAuthStateFromStore(corruptGet)
	const r1 = await attempt(() => auth.signalStore.loadIdentity())
	assert.equal(r1.ok, false)
	assert.equal(r1.code, 'auth-state/corrupt-record', 'a wrong-shaped backend answer keeps its corrupt-record verdict')
	auth.dispose()

	const { KernelError } = await import('../dist/esm/kernel/errors.js')
	const structuredThrow = { get: () => { throw new KernelError('auth-state/corrupt-record', 'backend verdict') }, set: async () => undefined, delete: async () => undefined, list: async () => [] }
	const auth2 = makeAuthStateFromStore(structuredThrow)
	const r2 = await attempt(() => auth2.signalStore.loadIdentity())
	assert.equal(r2.ok, false)
	assert.equal(r2.code, 'auth-state/corrupt-record', 'a KernelError from the backend is preserved, not re-wrapped')
	auth2.dispose()
})

test('no unhandled rejections', async () => {
	await sleep(10)
	assert.equal(unhandled, 0)
})
