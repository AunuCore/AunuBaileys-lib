// fix314-b2-signalstore.test.mjs — Batch B2 regression tests for
// release 3.0.14 (signal store cluster):
// - HB-636 add. 15: a session record with a corrupt pendingPreKey
//   block loaded cleanly and encrypt produced a pkmsg the peer
//   rejected, instead of signal/corrupt-session at load.
// - HB-608 add. 1: migrated one-time pre-keys kept the raw 32-byte
//   public key; every pkmsg naming a migrated id failed as
//   signal/corrupt-pre-key.
// - HB-625 add. 6: a whitespace-only serialized session overwrote a
//   working session in both stores.
// - HB-625 add. 7: the in-memory store accepted 1-byte key material
//   and unbounded skipped/retired arrays over healthy slots.
// - HB-1004 add. 6/15/19/24/29/36 (+ add. 39 memory-store facet):
//   caller/store objects mutated after the call, or getters that
//   change between a validation read and a use read, defeated the
//   signal-layer guards. Every site now snapshots once.
// - HB-759 add. 2: a deferred (microtask) rescue write from the
//   eviction hook ping-ponged notifications without bound.
// - SCAN-X1 residue: the migration converter emitted skipped keys
//   at/ahead of the chain iteration, which the provider refuses.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { resolveOutboundAddress } from '../dist/esm/identity/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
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
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const GROUP = '120363001@g.us'
const enc = new TextEncoder()
const dec = new TextDecoder()
const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const pub33 = (fill) => {
	const key = bytes(33, fill)
	key[0] = 0x05
	return key
}
const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof Error && 'code' in err ? String(err.code) : `RAW:${String(err)}`
	}
}

/** Define a getter that answers values[0], values[1], ... then sticks at the last. */
const seqProp = (obj, name, values) => {
	let reads = 0
	Object.defineProperty(obj, name, {
		enumerable: true,
		configurable: true,
		get() {
			const value = values[Math.min(reads, values.length - 1)]
			reads += 1
			return value
		}
	})
	return obj
}

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const pairedPeers = async () => {
	const aStore = new InMemorySignalStore()
	const bStore = new InMemorySignalStore()
	const a = new EngineSignalProvider(aStore)
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	return { a, b, aStore, bStore }
}

const senderKeyState = (overrides = {}) => ({
	keyId: 3,
	iteration: 3,
	chainKey: bytes(32, 3),
	signingPublicKey: pub33(7),
	skippedMessageKeys: [],
	...overrides
})

// ---- HB-636 addendum 15 ---------------------------------------------------------

test('HB-636 add. 15: a corrupt pendingPreKey block is refused at load as corrupt-session', async () => {
	const variants = [
		(pending) => {
			pending.signedKeyId = 'x'
		},
		(pending) => {
			delete pending.signedKeyId
		},
		(pending) => {
			pending.preKeyId = 'x'
		},
		(pending) => {
			pending.baseKey = Buffer.from(bytes(3, 1)).toString('base64')
		}
	]
	for (const mutate of variants) {
		const aStore = new InMemorySignalStore()
		const a = new EngineSignalProvider(aStore)
		const b = new EngineSignalProvider(new InMemorySignalStore())
		await a.processPeerBundle(B_PEER, await bundleFor(b))
		const [address] = await aStore.sessionAddresses()
		const record = JSON.parse(await aStore.loadSession(address))
		const entry = Object.values(record._sessions)[0]
		assert.ok(entry.pendingPreKey, 'fixture carries a pending pre-key block')
		mutate(entry.pendingPreKey)
		// HB-625 addendum 19: the save boundary now refuses the
		// corrupt record outright, so it lands at load — the
		// shape a host store without the proof hands back.
		const corruptText = JSON.stringify(record)
		const wrapped = Object.create(aStore)
		wrapped.loadSession = async (addr) => (addr === address ? corruptText : aStore.loadSession(addr))
		const reader = new EngineSignalProvider(wrapped)
		assert.equal(
			await codeOf(() => reader.encryptForPeer(B_PEER, enc.encode('hello'))),
			'signal/corrupt-session',
			'encrypt must refuse the corrupt record instead of emitting a pkmsg the peer rejects'
		)
	}
})

// ---- HB-608 addendum 1 ----------------------------------------------------------

test('HB-608 add. 1: a migrated one-time pre-key is prefixed and its pkmsg decrypts', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noiseIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const registrationId = await donor.registrationId()
	const signed = await donor.generateSignedPreKey(1)
	const preKeys = await donor.generatePreKeys(41, 1)
	const raw = (key) => key.slice(1)
	const result = {
		creds: {
			identityKey: { publicKey: raw(identity.publicKey), privateKey: identity.privateKey },
			noiseKey: { publicKey: raw(noiseIdentity.publicKey), privateKey: noiseIdentity.privateKey },
			registrationId
		},
		preKeys: [{ keyId: preKeys[0].keyId, keyPair: { publicKey: raw(preKeys[0].keyPair.publicKey), privateKey: preKeys[0].keyPair.privateKey } }],
		signedPreKey: {
			keyId: signed.keyId,
			keyPair: { publicKey: raw(signed.keyPair.publicKey), privateKey: signed.keyPair.privateKey },
			signature: signed.signature
		},
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
	const migratedStore = new InMemorySignalStore()
	await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: migratedStore })
	const stored = await migratedStore.loadPreKey(41)
	assert.equal(stored.keyPair.publicKey.length, 33)
	assert.equal(stored.keyPair.publicKey[0], 0x05)

	const migrated = new EngineSignalProvider(migratedStore)
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(B_PEER, {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: 41, publicKey: preKeys[0].keyPair.publicKey }
	})
	const hello = await alice.encryptForPeer(B_PEER, enc.encode('migrated hello'))
	assert.equal(dec.decode(await migrated.decryptFromPeer(A_PEER, hello.kind, hello.body)), 'migrated hello')
})

// ---- HB-625 addendum 6 ----------------------------------------------------------

test('HB-625 add. 6: whitespace-only serialized sessions are refused by both stores', async () => {
	const memory = new InMemorySignalStore()
	await memory.saveSession('628111.1', SESSION_TEXT)
	assert.equal(await codeOf(() => memory.saveSession('628111.1', ' \n\t ')), 'signal/invalid-record')
	assert.equal(await memory.loadSession('628111.1'), SESSION_TEXT, 'the working session survives')

	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveSession('628111.1', SESSION_TEXT)
	assert.equal(await codeOf(() => auth.signalStore.saveSession('628111.1', ' \n\t ')), 'auth-state/invalid-record')
	assert.equal(await auth.signalStore.loadSession('628111.1'), SESSION_TEXT, 'the working session survives')
})

// ---- HB-625 addendum 7 ----------------------------------------------------------

test('HB-625 add. 7: exact key lengths and array caps at the in-memory save boundary', async () => {
	const store = new InMemorySignalStore()
	// HB-625 addendum 19: the healthy baseline pair must be
	// consistent, or the pair proof refuses it before the
	// length verdicts under test.
	const healthyIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	await store.saveIdentity(healthyIdentity)
	assert.equal(await codeOf(() => store.saveIdentity({ publicKey: bytes(1, 1), privateKey: bytes(1, 2) })), 'signal/invalid-record')
	assert.deepEqual((await store.loadIdentity()).publicKey, healthyIdentity.publicKey, 'the healthy identity survives')
	assert.equal(await codeOf(() => store.savePeerIdentity('628111.1', bytes(1, 1))), 'signal/invalid-record')
	assert.equal(
		await codeOf(() => store.savePreKey({ keyId: 1, keyPair: { publicKey: bytes(1, 1), privateKey: bytes(32, 2) } })),
		'signal/invalid-record'
	)
	assert.equal(
		await codeOf(() =>
			store.saveSignedPreKey({ keyId: 1, keyPair: { publicKey: pub33(1), privateKey: bytes(32, 2) }, signature: bytes(1, 3) })
		),
		'signal/invalid-record'
	)
	const bloated = senderKeyState({
		chainKey: bytes(1, 3),
		skippedMessageKeys: Array.from({ length: 5000 }, (_, i) => ({ iteration: i, messageKey: bytes(1, 4) }))
	})
	assert.equal(await codeOf(() => store.saveSenderKeyState('peer:g:111.1', bloated)), 'signal/invalid-record')
	const overCap = senderKeyState({
		skippedMessageKeys: Array.from({ length: 201 }, (_, i) => ({ iteration: i, messageKey: bytes(32, 4) }))
	})
	assert.equal(await codeOf(() => store.saveSenderKeyState('peer:g:111.1', overCap)), 'signal/invalid-record')
	assert.equal(
		await codeOf(() => store.saveRetiredSenderKeyIds('peer:g:111.1', Array.from({ length: 5000 }, (_, i) => i))),
		'signal/invalid-record'
	)
	// Well-formed records still land.
	await store.saveSenderKeyState('peer:g:111.1', senderKeyState())
	await store.saveRetiredSenderKeyIds('peer:g:111.1', [1, 2, 3])
	assert.deepEqual(await store.loadRetiredSenderKeyIds('peer:g:111.1'), [1, 2, 3])
})

// ---- HB-1004 addendum 6 ---------------------------------------------------------

test('HB-1004 add. 6: seed, bundle, bundle options and plaintexts are snapshotted at call time', async () => {
	// Seed mutated after the call.
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const seedIdentity = await donor.identityKeyPair()
	const seed = { identity: { publicKey: new Uint8Array(seedIdentity.publicKey), privateKey: new Uint8Array(seedIdentity.privateKey) }, registrationId: 1234 }
	const seededStore = new InMemorySignalStore()
	const seeded = new EngineSignalProvider(seededStore)
	const seedPromise = seeded.seedIdentity(seed)
	seed.identity.publicKey.fill(9)
	seed.registrationId = 9999
	await seedPromise
	assert.deepEqual((await seededStore.loadIdentity()).publicKey, seedIdentity.publicKey)
	assert.equal(await seededStore.loadRegistrationId(), 1234)

	// Bundle bytes mutated after the call: the verified identity is pinned.
	const { a, b } = await pairedPeers()
	const carol = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleFor(b, 700)
	const processPromise = carol.processPeerBundle(B_PEER, bundle)
	bundle.identityKey.fill(9)
	bundle.signedPreKey.publicKey.fill(9)
	await processPromise
	const fromCarol = await carol.encryptForPeer(B_PEER, enc.encode('pinned as verified'))
	assert.equal(dec.decode(await b.decryptFromPeer('628333', fromCarol.kind, fromCarol.body)), 'pinned as verified')

	// ownPreKeyBundle options mutated after the call: no unrequested rotation.
	const before = await a.ownPreKeyBundle({ oneTimeCount: 0 })
	const options = { oneTimeCount: 0, rotateSignedPreKey: false }
	const bundlePromise = a.ownPreKeyBundle(options)
	options.rotateSignedPreKey = true
	const after = await bundlePromise
	assert.equal(after.signedPreKeyChanged, false)
	assert.equal(after.signedPreKey.keyId, before.signedPreKey.keyId)

	// Peer plaintext mutated after the call.
	const plaintext = enc.encode('original-peer')
	const encryptPromise = a.encryptForPeer(B_PEER, plaintext)
	plaintext.set(enc.encode('mutated-peer!'))
	const sent = await encryptPromise
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, sent.kind, sent.body)), 'original-peer')
})

test('HB-1004 add. 6: group plaintext and distribution bytes are snapshotted at call time', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await sender.createGroupSession(GROUP)
	const distribution = new Uint8Array(dist.distributionMessage)
	const processPromise = receiver.processGroupDistribution(GROUP, B_PEER, distribution)
	distribution.fill(0x7b)
	await processPromise

	const plaintext = enc.encode('original-group')
	const encryptPromise = sender.encryptForGroup(GROUP, plaintext)
	plaintext.set(enc.encode('mutated-group!'))
	const ciphertext = await encryptPromise
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, B_PEER, ciphertext)), 'original-group')
})

// ---- HB-1004 addendum 15 --------------------------------------------------------

test('HB-1004 add. 15: bundle registrationId, reuse flag, copyPreKey pair and onEvict are read once', async () => {
	// registrationId getter: valid at validation, 99999 on re-read.
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleFor(b)
	const genuineRegistrationId = bundle.registrationId
	seqProp(bundle, 'registrationId', [genuineRegistrationId, 99999])
	const a = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, bundle)
	assert.equal((await a.peerSessionInfo(B_PEER)).registrationId, genuineRegistrationId)

	// Reuse flag getter false -> true: a publication bundle is not
	// recorded for re-offer, so the flagged bundle mints fresh.
	const publisher = new EngineSignalProvider(new InMemorySignalStore())
	const flagOptions = { oneTimeCount: 1, reusePeerId: A_PEER }
	seqProp(flagOptions, 'reuseUnconsumedOneTimeKey', [false, true])
	const published = await publisher.ownPreKeyBundle(flagOptions)
	const flagged = await publisher.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: A_PEER })
	assert.notEqual(flagged.preKeys[0].keyId, published.preKeys[0].keyId)

	// copyPreKey keyPair getter A,A,A,B: the stored pair is A's.
	const store = new InMemorySignalStore()
	const record = { keyId: 5 }
	// HB-625 addendum 19: A and B are genuine pairs, or the
	// pair proof refuses the save before the read-once verdict.
	const pairDonor = new EngineSignalProvider(new InMemorySignalStore())
	const [pairA, pairB] = (await pairDonor.generatePreKeys(1000, 2)).map((entry) => entry.keyPair)
	seqProp(record, 'keyPair', [pairA, pairA, pairA, pairB])
	await store.savePreKey(record)
	const stored = await store.loadPreKey(5)
	assert.deepEqual(stored.keyPair.publicKey, pairA.publicKey)
	assert.deepEqual(stored.keyPair.privateKey, pairA.privateKey)

	// onEvict getter fn,fn,undefined: the hook survives construction.
	let hookCalls = 0
	const storeOptions = {}
	seqProp(storeOptions, 'onEvict', [
		() => {
			hookCalls += 1
		},
		() => {
			hookCalls += 1
		},
		undefined
	])
	const evicting = new InMemorySignalStore(storeOptions)
	for (let i = 0; i < 2001; i += 1) {
		await evicting.saveSession(`peer${i}.1`, SESSION_TEXT)
	}
	assert.ok(hookCalls >= 1, 'evictions reach the registered hook')
	assert.ok(evicting.evictionCounts().session >= 1)
})

// ---- HB-1004 addenda 19 + 39 (memory-store facet) -------------------------------

test('HB-1004 add. 19/39: sender-key state fields are read once in the memory store', async () => {
	// HB-625 add. 12: the save boundary now refuses an inconsistent
	// state, so the fixture is a genuine provider state (real signing
	// pair, real distribution snapshot) whose getters flip to junk
	// after the first read — the checked values must be the stored
	// ones, exactly as before.
	const donorStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(donorStore)
	await donor.createGroupSession(GROUP)
	const state = await donorStore.loadSenderKeyState(`own:${GROUP}`)
	const genuinePrivate = state.signingPrivateKey
	const genuineDistribution = state.distributionMessage
	seqProp(state, 'skippedMessageKeys', [[], {}])
	seqProp(state, 'signingPrivateKey', [genuinePrivate, bytes(32, 9)])
	seqProp(state, 'distributionMessage', [genuineDistribution, bytes(4, 6)])
	const store = new InMemorySignalStore()
	await store.saveSenderKeyState('peer:g:111.1', state)
	const stored = await store.loadSenderKeyState('peer:g:111.1')
	assert.deepEqual(stored.signingPrivateKey, genuinePrivate, 'the checked signing key is the stored one')
	assert.deepEqual(stored.distributionMessage, genuineDistribution)
})

test('HB-1004 add. 19: a changing chainKey getter cannot feed group encrypt an unvalidated chain', async () => {
	class GetterStore extends InMemorySignalStore {
		async loadSenderKeyState(stateKey) {
			const state = await super.loadSenderKeyState(stateKey)
			if (state && stateKey.startsWith('own:')) {
				seqProp(state, 'chainKey', [state.chainKey, bytes(5, 9)])
			}
			return state
		}
	}
	const sender = new EngineSignalProvider(new GetterStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, B_PEER, dist.distributionMessage)
	const ciphertext = await sender.encryptForGroup(GROUP, enc.encode('validated chain'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, B_PEER, ciphertext)), 'validated chain')
})

// ---- HB-1004 addendum 24 --------------------------------------------------------

test('HB-1004 add. 24: outbound address input is snapshotted once', () => {
	const lid = '123456789@lid'
	const pn = '628111@s.whatsapp.net'
	const otherPn = '628999@s.whatsapp.net'

	const retarget = { address: lid, contentKind: 'buttons' }
	seqProp(retarget, 'alternateAddress', [pn, pn, pn, pn, otherPn])
	assert.equal(resolveOutboundAddress(retarget).address, pn)

	const kindFlip = { address: lid, alternateAddress: undefined }
	seqProp(kindFlip, 'contentKind', ['buttons', 'text'])
	assert.equal(resolveOutboundAddress(kindFlip).held, true, 'the PN-only rule fires on the validated kind')

	const addressFlip = { contentKind: 'buttons', alternateAddress: undefined }
	seqProp(addressFlip, 'address', [lid, lid, lid, pn])
	const decision = resolveOutboundAddress(addressFlip)
	assert.equal(decision.address, lid)
	assert.equal(decision.held, true)
})

test('HB-1004 add. 24: a changing signed-pre-key getter cannot splice a foreign record past assert+verify', async () => {
	class GetterStore extends InMemorySignalStore {
		async loadSignedPreKey(keyId) {
			const record = await super.loadSignedPreKey(keyId)
			if (record && this.armed) {
				const genuinePair = record.keyPair
				const genuineSignature = record.signature
				seqProp(record, 'keyPair', [genuinePair, { publicKey: pub33(9), privateKey: bytes(5, 9) }])
				seqProp(record, 'signature', [genuineSignature, bytes(64, 0)])
			}
			return record
		}
	}
	const store = new GetterStore()
	const provider = new EngineSignalProvider(store)
	const genuine = await provider.generateSignedPreKey(5)
	store.armed = true
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.deepEqual(bundle.signedPreKey.keyPair.publicKey, genuine.keyPair.publicKey)
	assert.deepEqual(bundle.signedPreKey.signature, genuine.signature)
	const again = await provider.generateSignedPreKey(5)
	assert.deepEqual(again.keyPair.publicKey, genuine.keyPair.publicKey)
	assert.equal(again.keyPair.privateKey.length, 32)
})

// ---- HB-1004 addendum 29 --------------------------------------------------------

test('HB-1004 add. 29: seed getters and createGroupSession distribution are read once', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identityA = await donor.identityKeyPair()
	const identityB = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const seed = {}
	seqProp(seed, 'identity', [identityA, identityB])
	seqProp(seed, 'registrationId', [1234, 99999])
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.seedIdentity(seed)
	assert.deepEqual((await store.loadIdentity()).publicKey, identityA.publicKey)
	assert.equal(await store.loadRegistrationId(), 1234)
	assert.equal(await provider.registrationId(), 1234)

	class GetterStore extends InMemorySignalStore {
		async loadSenderKeyState(stateKey) {
			const state = await super.loadSenderKeyState(stateKey)
			if (state && this.armed) {
				seqProp(state, 'distributionMessage', [state.distributionMessage, enc.encode('garbage')])
				seqProp(state, 'keyId', [state.keyId, 999999])
			}
			return state
		}
	}
	const groupStore = new GetterStore()
	const sender = new EngineSignalProvider(groupStore)
	const first = await sender.createGroupSession(GROUP)
	groupStore.armed = true
	const second = await sender.createGroupSession(GROUP)
	assert.equal(second.keyId, first.keyId)
	assert.deepEqual(second.distributionMessage, first.distributionMessage)
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	await receiver.processGroupDistribution(GROUP, B_PEER, second.distributionMessage)
	const ciphertext = await sender.encryptForGroup(GROUP, enc.encode('genuine distribution'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, B_PEER, ciphertext)), 'genuine distribution')
})

// ---- HB-1004 addendum 36 --------------------------------------------------------

test('HB-1004 add. 36: pre-key id enumeration cannot poison the high-water mark', async () => {
	class GetterStore extends InMemorySignalStore {
		async preKeyIds() {
			if (!this.armed) return super.preKeyIds()
			const ids = [0]
			seqProp(ids, '0', [30, 999999])
			return ids
		}
	}
	const store = new GetterStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	store.armed = true
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.ok(bundle.preKeys[0].keyId < 1000, `minted id ${bundle.preKeys[0].keyId} stays near the validated max`)
	assert.ok((await store.loadPreKeyHighWater()) < 1000, 'the persisted mark is not poisoned')
})

test('HB-1004 add. 36: retired-id enumeration cannot retire the fresh distribution', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await sender.createGroupSession(GROUP)
	class GetterStore extends InMemorySignalStore {
		async loadRetiredSenderKeyIds() {
			const ids = [0]
			seqProp(ids, '0', [111111, dist.keyId])
			return ids
		}
	}
	const receiver = new EngineSignalProvider(new GetterStore())
	await receiver.processGroupDistribution(GROUP, B_PEER, dist.distributionMessage)
	const ciphertext = await sender.encryptForGroup(GROUP, enc.encode('fresh distribution'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, B_PEER, ciphertext)), 'fresh distribution')
})

test('HB-1004 add. 36: signed-pre-key id enumeration cannot wedge the reseed sweep', async () => {
	class GetterStore extends InMemorySignalStore {
		async signedPreKeyIds() {
			if (!this.armed) return super.signedPreKeyIds()
			const ids = [0]
			seqProp(ids, '0', [1, 999999])
			return ids
		}
	}
	const store = new GetterStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const seed = { identity: await donor.identityKeyPair(), registrationId: await donor.registrationId() }
	store.armed = true
	await provider.reseedIdentity(seed)
	const reminted = await provider.generateSignedPreKey(1)
	assert.equal(reminted.keyId, 1, 'the swept id is usable under the new identity')
})

// ---- SCAN-X1 residue ------------------------------------------------------------

test('SCAN-X1: the converter drops skipped keys at/ahead of the chain instead of moving a wedged state', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix314-b2-migration-'))
	try {
		const fixtureCreds = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
		await fs.writeFile(path.join(dir, 'creds.json'), await fs.readFile(fixtureCreds, 'utf8'))
		const b64 = (value) => Buffer.from(value).toString('base64')
		// HB-975 addendum 61: the converter proves the signing
		// pair per file, so the state carries a genuine pair.
		const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
		const record = {
			_senderKeyStates: [
				{
					senderKeyId: 7,
					senderChainKey: { iteration: 3, seed: b64(bytes(32, 0xaa)) },
					senderSigningKey: { public: b64(signing.publicKey), private: b64(signing.privateKey) },
					senderMessageKeys: [1, 3, 500].map((iteration) => ({ iteration, seed: b64(bytes(32, 0xcc)) }))
				}
			]
		}
		await fs.writeFile(path.join(dir, `sender-key-${GROUP}__628222@s.whatsapp.net.json`), JSON.stringify(record))
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.length, 1)
		assert.deepEqual(
			result.senderKeys[0].state.skippedMessageKeys.map((entry) => entry.iteration),
			[1],
			'only the behind-the-chain skipped key moves'
		)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-759 addendum 2 ----------------------------------------------------------

test('HB-759 add. 2: a deferred rescue write cannot ping-pong eviction notifications', async () => {
	let notifications = 0
	let rescues = 0
	const store = new InMemorySignalStore({
		onEvict: (eviction) => {
			notifications += 1
			if (rescues < 12) {
				rescues += 1
				const key = String(eviction.key)
				queueMicrotask(() => {
					void store.saveSession(key, SESSION_TEXT)
				})
			}
		}
	})
	for (let i = 0; i < 2000; i += 1) {
		await store.saveSession(`peer${i}.1`, SESSION_TEXT)
	}
	await store.saveSession('peer2000.1', SESSION_TEXT)
	// Let every deferred rescue land.
	await new Promise((resolve) => setTimeout(resolve, 50))
	assert.equal(notifications, 1, 'only the original eviction is notified; the rescue hop is suppressed')
	assert.ok(store.evictionCounts().session >= 2, 'the rescue eviction still happened and was counted')

	// A fresh save (not a rescue hop) lifts the suppression.
	await store.saveSession('fresh.1', SESSION_TEXT)
	await new Promise((resolve) => setTimeout(resolve, 50))
	assert.equal(notifications, 2, 'a fresh eviction is notified again')
})
