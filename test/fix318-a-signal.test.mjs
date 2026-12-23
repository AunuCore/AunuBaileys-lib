// fix318-a-signal.test.mjs — 3.0.18 regression tests, signal/store
// cluster:
// - HB-936 add. 3: shape-valid but inconsistent 1:1 key pairs
//   (identity / one-time / signed pre-key) passed the load guards.
// - HB-975 add. 9: non-boolean ownPreKeyBundle flags were silently
//   read as false.
// - HB-936 add. 4: a distribution snapshot whose chainKey/iteration
//   is not an ancestor of the sender-key state passed the guard.
// - HB-625 add. 11: InMemorySignalStore had no per-entry key/value
//   caps, diverging from the auth-state adapter.
// - HB-1015 add. 3: backend return values escaped the key/value
//   caps; one foreign over-cap/NUL key wedged clearAll before the
//   credentials were deleted.
// Fully offline; in-memory stores and fake backends only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// HB-625 addendum 19: saves prove the record shape.
const sessionSa = new InMemorySignalStore()
const sessionSb = new InMemorySignalStore()
const sessionA = new EngineSignalProvider(sessionSa)
const sessionB = new EngineSignalProvider(sessionSb)
const rawBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: rawBundle.signedPreKey.keyId, publicKey: rawBundle.signedPreKey.keyPair.publicKey, signature: rawBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: rawBundle.preKeys[0].keyId, publicKey: rawBundle.preKeys[0].keyPair.publicKey }
	})
await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const SESSION_TEXT = await sessionSa.loadSession('628222.0')
import { makeAuthStateFromStore, RedisKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (err) => err && err.code === code
const enc = new TextEncoder()

test('HB-936 add. 3: inconsistent identity pair is refused at seed; a consistent pair seeds', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.ownPreKeyBundle({ oneTimeCount: 0 })
	await b.ownPreKeyBundle({ oneTimeCount: 0 })
	const identityA = await a.identityKeyPair()
	const identityB = await b.identityKeyPair()

	const fresh = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(
		fresh.seedIdentity({
			identity: { publicKey: identityA.publicKey, privateKey: identityB.privateKey },
			registrationId: 7
		}),
		hasCode('signal/corrupt-identity')
	)
	// Control: the matching pair seeds cleanly.
	await fresh.seedIdentity({ identity: identityA, registrationId: 7 })
	const bundle = await fresh.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.ok(bundle.signedPreKey.keyId >= 1)
})

test('HB-936 add. 3: signed pre-key with a foreign private half is refused, not published', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundleA = await a.ownPreKeyBundle({ oneTimeCount: 0 })
	const bundleB = await b.ownPreKeyBundle({ oneTimeCount: 0 })
	// Shape-valid, signature still verifies over the public half —
	// only the private half belongs to another pair.
	// HB-625 addendum 19: the save boundary refuses the
	// foreign-half record, so inject it at load.
	const foreignSigned = {
		keyId: bundleA.signedPreKey.keyId,
		keyPair: {
			publicKey: bundleA.signedPreKey.keyPair.publicKey,
			privateKey: bundleB.signedPreKey.keyPair.privateKey
		},
		signature: bundleA.signedPreKey.signature
	}
	const wrappedA = Object.create(storeA)
	wrappedA.loadSignedPreKey = async (keyId) =>
		keyId === undefined || keyId === foreignSigned.keyId ? foreignSigned : storeA.loadSignedPreKey(keyId)
	const reloaded = new EngineSignalProvider(wrappedA)
	await assert.rejects(reloaded.ownPreKeyBundle({ oneTimeCount: 0 }), hasCode('signal/corrupt-signed-pre-key'))
})

test('HB-936 add. 3: one-time pre-key with a foreign private half is not re-offered or decrypted against', async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const storeB = new InMemorySignalStore()
	const b = new EngineSignalProvider(storeB)
	const bundleB = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	const first = await a.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: 'bob' })
	const offered = first.preKeys[0]
	// HB-625 addendum 19: inject the foreign-half record at load.
	const foreignPreKey = {
		keyId: offered.keyId,
		keyPair: { publicKey: offered.keyPair.publicKey, privateKey: bundleB.preKeys[0].keyPair.privateKey }
	}
	const wrappedStoreA = Object.create(storeA)
	wrappedStoreA.loadPreKey = async (keyId) => (keyId === foreignPreKey.keyId ? foreignPreKey : storeA.loadPreKey(keyId))
	const aWrapped = new EngineSignalProvider(wrappedStoreA)
	// The re-offer guard refuses the corrupt record and the bundle
	// mints a fresh key instead of publishing the broken pair
	// again (pre-fix the same corrupt id came back).
	const second = await aWrapped.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: 'bob' })
	assert.notEqual(second.preKeys[0].keyId, offered.keyId)

	// Decrypt side: a peer message built on the published public
	// half meets the corrupt private half at load, named as such
	// instead of a generic invalid-ciphertext.
	const offeredB = bundleB.preKeys[0]
	const foreignPreKeyB = {
		keyId: offeredB.keyId,
		keyPair: { publicKey: offeredB.keyPair.publicKey, privateKey: offered.keyPair.privateKey }
	}
	const wrappedStoreB = Object.create(storeB)
	wrappedStoreB.loadPreKey = async (keyId) => (keyId === foreignPreKeyB.keyId ? foreignPreKeyB : storeB.loadPreKey(keyId))
	const bWrapped = new EngineSignalProvider(wrappedStoreB)
	const identityB = await b.identityKeyPair()
	await a.processPeerBundle('bob', {
		registrationId: await b.registrationId(),
		identityKey: identityB.publicKey,
		signedPreKey: {
			keyId: bundleB.signedPreKey.keyId,
			publicKey: bundleB.signedPreKey.keyPair.publicKey,
			signature: bundleB.signedPreKey.signature
		},
		oneTimePreKey: { keyId: offeredB.keyId, publicKey: offeredB.keyPair.publicKey }
	})
	const message = await a.encryptForPeer('bob', enc.encode('hello'))
	await assert.rejects(bWrapped.decryptFromPeer('alice', message.kind, message.body), hasCode('signal/corrupt-pre-key'))
})

test('HB-975 add. 9: non-boolean ownPreKeyBundle flags are refused; booleans still work', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const first = await a.ownPreKeyBundle({ oneTimeCount: 0 })
	await assert.rejects(
		a.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: 'true' }),
		hasCode('signal/invalid-argument')
	)
	await assert.rejects(a.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: 1 }), hasCode('signal/invalid-argument'))
	await assert.rejects(
		a.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: 'true', reusePeerId: 'bob' }),
		hasCode('signal/invalid-argument')
	)
	// Controls: false keeps the id, true rotates it.
	const kept = await a.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: false })
	assert.equal(kept.signedPreKey.keyId, first.signedPreKey.keyId)
	const rotated = await a.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.notEqual(rotated.signedPreKey.keyId, first.signedPreKey.keyId)
})

const tamperSnapshot = (state, mutate) => {
	const envelope = JSON.parse(new TextDecoder().decode(state.distributionMessage))
	mutate(envelope)
	return { ...state, distributionMessage: enc.encode(JSON.stringify(envelope)) }
}

const flipBase64Byte = (value) => {
	const bytes = Buffer.from(value, 'base64')
	bytes[0] ^= 0xff
	return bytes.toString('base64')
}

test('HB-936 add. 4: non-ancestor distribution snapshot is refused; the genuine snapshot still onboards', async () => {
	// HB-625 add. 12: the save boundary now refuses these tampered
	// states before they can be stored, so they are planted at the
	// load boundary instead (a store subclass answering the tampered
	// record) — this test exercises the provider's load guard, which
	// must keep refusing a state however it reached the store.
	class PlantStore extends InMemorySignalStore {
		async loadSenderKeyState(stateKey) {
			return this.planted ?? super.loadSenderKeyState(stateKey)
		}
	}
	const store = new PlantStore()
	const a = new EngineSignalProvider(store)
	const created = await a.createGroupSession('group-1')
	await a.encryptForGroup('group-1', enc.encode('m1'))
	await a.encryptForGroup('group-1', enc.encode('m2'))
	const state = await store.loadSenderKeyState('own:group-1')
	assert.ok(state.iteration >= 2)

	// Control: the untouched lagging snapshot is a true ancestor.
	// HB-1044: createGroupSession now hands out the chain at its
	// running iteration, not the stored creation snapshot — the
	// guard still accepts the genuine state, and a receiver
	// onboarded with the running distribution decrypts the next
	// message (the two pre-join ones stay closed).
	const again = await a.createGroupSession('group-1')
	const againEnvelope = JSON.parse(new TextDecoder().decode(again.distributionMessage))
	assert.equal(again.keyId, created.keyId)
	assert.equal(againEnvelope.iteration, state.iteration)
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	await receiver.processGroupDistribution('group-1', 'alice', again.distributionMessage)
	const m3 = await a.encryptForGroup('group-1', enc.encode('m3'))
	assert.equal(new TextDecoder().decode(await receiver.decryptFromGroup('group-1', 'alice', m3)), 'm3')

	// TA1: snapshot iteration 0, one chainKey byte flipped.
	store.planted = tamperSnapshot(state, (envelope) => {
		envelope.chainKey = flipBase64Byte(envelope.chainKey)
	})
	// HB-695 add. 9 (batch 3.0.24): createGroupSession is a healing
	// path — a corrupt own slot is re-minted, never handed out. The
	// load guard itself still refuses on the non-healing encrypt path.
	await assert.rejects(a.encryptForGroup('group-1', enc.encode('x')), hasCode('signal/corrupt-sender-key-state'))
	const healed1 = await a.createGroupSession('group-1')
	assert.notEqual(healed1.keyId, created.keyId)
	store.planted = undefined
	const healedState1 = await store.loadSenderKeyState('own:group-1')
	assert.equal(healedState1.keyId, healed1.keyId)

	// TA2: snapshot iteration == state iteration, chainKey flipped.
	store.planted = tamperSnapshot(state, (envelope) => {
		envelope.iteration = state.iteration
		envelope.chainKey = Buffer.from(state.chainKey).toString('base64')
		envelope.chainKey = flipBase64Byte(envelope.chainKey)
	})
	await assert.rejects(a.encryptForGroup('group-1', enc.encode('x')), hasCode('signal/corrupt-sender-key-state'))
	const healed2 = await a.createGroupSession('group-1')
	assert.notEqual(healed2.keyId, healed1.keyId)
	store.planted = undefined

	// TA3: snapshot iteration ahead of the state.
	store.planted = tamperSnapshot(state, (envelope) => {
		envelope.iteration = state.iteration + 10
	})
	await assert.rejects(a.encryptForGroup('group-1', enc.encode('x')), hasCode('signal/corrupt-sender-key-state'))
	const healed3 = await a.createGroupSession('group-1')
	assert.notEqual(healed3.keyId, healed2.keyId)
	store.planted = undefined

	// Residue control: a lag past the chain-jump budget is
	// accepted unverified (documented in the guard).
	const healedState3 = await store.loadSenderKeyState('own:group-1')
	store.planted = {
		...healedState3,
		iteration: healedState3.iteration + 1001,
		chainKey: new Uint8Array(32).fill(9)
	}
	const far = await a.createGroupSession('group-1')
	// HB-1044: the accepted state's distribution encodes its own
	// (planted) running position — same key id, planted iteration.
	const farEnvelope = JSON.parse(new TextDecoder().decode(far.distributionMessage))
	assert.equal(far.keyId, healed3.keyId)
	assert.equal(farEnvelope.iteration, healedState3.iteration + 1001)
})

const senderState = (distributionMessage) => ({
	keyId: 1,
	iteration: 0,
	chainKey: new Uint8Array(32).fill(7),
	signingPublicKey: new Uint8Array(33).fill(5),
	skippedMessageKeys: [],
	...(distributionMessage ? { distributionMessage } : {})
})

test('HB-625 add. 11: InMemorySignalStore enforces per-entry key/value caps before overwriting', async () => {
	const store = new InMemorySignalStore()
	await store.saveSession('6281.1', SESSION_TEXT)
	// 9 MiB record must not overwrite the healthy slot.
	await assert.rejects(store.saveSession('6281.1', 'x'.repeat(9 * 1024 * 1024)), hasCode('signal/invalid-record'))
	assert.equal(await store.loadSession('6281.1'), SESSION_TEXT)
	// Over-cap keys on every string-keyed save.
	const longKey = 'k'.repeat(5000)
	await assert.rejects(store.saveSession(longKey, '{"x":1}'), hasCode('signal/invalid-record'))
	await assert.rejects(store.savePeerIdentity(longKey, new Uint8Array(33).fill(5)), hasCode('signal/invalid-record'))
	await assert.rejects(store.saveSenderKeyState(longKey, senderState()), hasCode('signal/invalid-record'))
	await assert.rejects(store.saveRetiredSenderKeyIds(longKey, [1]), hasCode('signal/invalid-record'))
	// Oversized distribution snapshot.
	await assert.rejects(
		store.saveSenderKeyState('own:g', senderState(new Uint8Array(5000).fill(1))),
		hasCode('signal/invalid-record')
	)
	// Controls at the caps still save. HB-625 add. 12: the at-cap
	// distribution snapshot must also be a consistent envelope, so
	// it is a genuine provider snapshot padded to exactly 4096 bytes
	// (the old fill-byte snapshot is refused as garbage, not size).
	// Batch 3.0.26 amendment (item 75, HB-982 add. 148): the
	// envelope field set is closed, so the padding rides as
	// JSON whitespace inside the object, not as an extra
	// `pad` field the consistency guard now refuses.
	await store.saveSession('a'.repeat(1024), SESSION_TEXT)
	const donorStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(donorStore)
	await donor.createGroupSession('g')
	const genuine = await donorStore.loadSenderKeyState('own:g')
	const envelopeText = JSON.stringify(JSON.parse(new TextDecoder().decode(genuine.distributionMessage)))
	const atCap = enc.encode(`${envelopeText.slice(0, -1)}${' '.repeat(4096 - envelopeText.length)}}`)
	assert.equal(atCap.length, 4096)
	await store.saveSenderKeyState('own:g', { ...genuine, distributionMessage: atCap })
	assert.ok(await store.loadSenderKeyState('own:g'))
})

test('HB-1015 add. 3: clearAll isolates foreign over-cap/NUL keys and still deletes the credentials', async () => {
	const foreign = 'default:' + 'x'.repeat(2000)
	const nulKey = 'default:session:bad\0addr'
	const entries = new Map([
		[foreign, 'F'],
		[nulKey, 'N'],
		['default:creds', 'C'],
		['default:session:6281.1', 'S']
	])
	const deleted = []
	const auth = makeAuthStateFromStore({
		get: async (key) => entries.get(key),
		set: async (key, value) => entries.set(key, value),
		delete: async (key) => {
			deleted.push(key)
			entries.delete(key)
		},
		list: async () => [...entries.keys()]
	})
	await assert.rejects(auth.clearAll(), hasCode('auth-state/corrupt-record'))
	// HB-1015 addendum 22: enumeration now isolates the
	// control-bearing/over-cap residue instead of vetoing, so
	// clearAll also reaches the singleton deletions before the
	// residue surfaces as corrupt-record.
	assert.deepEqual(
		deleted.sort(),
		[
			'default:creds',
			'default:identity',
			'default:pairing-window',
			'default:pre-key-high-water',
			'default:registration-id',
			'default:session:6281.1'
		],
		'own records deleted despite residue'
	)
	assert.deepEqual([...entries.keys()].sort(), [foreign, nulKey].sort(), 'only the undeletable foreign keys remain')

	// Control: a clean namespace clears and resolves.
	const clean = new Map([['default:creds', 'C']])
	const auth2 = makeAuthStateFromStore({
		get: async (key) => clean.get(key),
		set: async () => undefined,
		// Batch 3.1.1 amendment (fix1833): void delete ack, not
		// Map.delete's false for an absent singleton slot.
		delete: async (key) => {
			clean.delete(key)
		},
		list: async () => [...clean.keys()]
	})
	await auth2.clearAll()
	assert.deepEqual([...clean.keys()], [])
})

test('HB-1015 add. 3: over-cap backend values and NUL session keys are refused at the return boundary', async () => {
	const huge = 'x'.repeat(8 * 1024 * 1024 + 1)
	const auth = makeAuthStateFromStore({
		get: async () => huge,
		set: async () => undefined,
		delete: async () => undefined,
		list: async () => ['default:session:bad\0addr']
	})
	await assert.rejects(auth.signalStore.loadSession('6281.1'), hasCode('auth-state/corrupt-record'))
	// HB-1015 addendum 22 supersedes the enumeration veto: the
	// NUL-bearing foreign key is isolated by the enumeration
	// fallback (sessionAddresses resolves past it), while the
	// per-id load keeps its loud refusal.
	assert.deepEqual(await auth.signalStore.sessionAddresses(), [])
	await assert.rejects(auth.signalStore.loadSession('bad\0addr'), hasCode('auth-state/invalid-id'))

	// SQL and redis funnels enforce the same value cap.
	const sql = new SqlKeyValueStore(
		{ execute: async () => undefined, query: async () => [{ k: 'default:creds', v: huge }] },
		'sqlite'
	)
	await assert.rejects(sql.get('default:creds'), hasCode('auth-state/corrupt-record'))
	const redis = new RedisKeyValueStore({
		get: async () => huge,
		set: async () => undefined,
		del: async () => undefined,
		keys: async () => []
	})
	await assert.rejects(redis.get('default:creds'), hasCode('auth-state/corrupt-record'))

	// A foreign over-cap row in another namespace does not refuse
	// a list; an own over-cap key does.
	const sqlList = (rows) =>
		new SqlKeyValueStore({ execute: async () => undefined, query: async () => rows }, 'sqlite')
	assert.deepEqual(
		await sqlList([{ k: 'other:' + 'x'.repeat(2000) }, { k: 'default:creds' }]).list('default:'),
		['default:creds']
	)
	await assert.rejects(
		sqlList([{ k: 'default:' + 'x'.repeat(2000) }]).list('default:'),
		hasCode('auth-state/corrupt-record')
	)
})
