// fix314-b1-signal.test.mjs — Batch B1 regression tests for release
// 3.0.14 (signal cluster):
// - HB-980 add. 1: recovery one-time pre-key reuse was not bound to
//   the recovering peer; one key could be offered to two peers.
// - HB-967 add. 1: the seed-heal arm replaced a divergent identity
//   without the reseed sweeps (sessions/pins, older signed pre-keys).
// - HB-967 add. 2: a FAILED bootstrap latched the established flag
//   and permanently disabled the seed-heal for that instance.
// - HB-981 add. 1: createGroupSession sat outside the group
//   distribution in-flight counter, so the lock abandon watchdog
//   could release the per-chat lock mid-distribution.
// - HB-966 add. 1: the bootstrap seed mint ignored the persisted
//   pre-key high-water mark and re-minted ids 1..30 over it.
// - HB-870 add. 2: a stored/migrated signed pre-key with keyId 0
//   was still published by ownPreKeyBundle.
// - HB-773 add. 1: fractional operationTimeoutMs rounded to 0 and a
//   non-function onStoreFailure was accepted silently.
// - HB-936 add. 1: assertSenderKeyState accepted inconsistent
//   states (foreign distribution snapshot, wrong signing pair,
//   duplicated skipped keys).
// - HB-936 add. 2: a skipped key at/ahead of the chain iteration
//   let a group ciphertext decrypt twice.
// - HB-676 add. 26: an async onStoreFailure hook that rejected
//   became an unhandled rejection.
// - HB-1004 add. 43: getter-changing stored objects escaped the
//   sender-key / signed-pre-key / identity guards between reads.
// - HB-614 add. 13: parseRetryReceiptBundle was looser than the
//   engine bundle validation (key id 0, registration > 16383).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const A_PEER = '628111'
const B_PEER = '628222'
// HB-1045: the service addresses the peer's per-device session slot.
const B_SESSION_PEER = '628222.0'
const GROUP = '120363001@g.us'
const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err instanceof Error && err.code === code
const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof Error && 'code' in err ? String(err.code) : `RAW:${String(err)}`
	}
}
const outcomeOf = (promise) => promise.then(() => '(resolved)', (err) => (err instanceof Error && 'code' in err ? String(err.code) : 'RAW'))

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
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

const freshSeed = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	return { identity: await donor.identityKeyPair(), registrationId: await donor.registrationId() }
}

// ---- HB-980 addendum 1 ----------------------------------------------------------

test('HB-980 add. 1: recovery reuse is bound to the peer — a second peer mints its own key, both sessions decrypt', async () => {
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const carol = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await bob.identityKeyPair()
	const registrationId = await bob.registrationId()
	const toPeerBundle = (bundle) => ({
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})

	const forAlice = await bob.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: A_PEER })
	const forCarol = await bob.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628333' })
	assert.notEqual(
		forCarol.preKeys[0].keyId,
		forAlice.preKeys[0].keyId,
		'a different recovering peer must not be offered the first peer\u2019s unconsumed key'
	)
	const forAliceAgain = await bob.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: A_PEER })
	assert.equal(forAliceAgain.preKeys[0].keyId, forAlice.preKeys[0].keyId, 'the same peer still reuses (anti-churn preserved)')

	await alice.processPeerBundle(B_PEER, toPeerBundle(forAlice))
	await carol.processPeerBundle(B_PEER, toPeerBundle(forCarol))
	const fromAlice = await alice.encryptForPeer(B_PEER, enc.encode('hello from alice'))
	assert.equal(dec.decode(await bob.decryptFromPeer(A_PEER, fromAlice.kind, fromAlice.body)), 'hello from alice')
	const fromCarol = await carol.encryptForPeer(B_PEER, enc.encode('hello from carol'))
	assert.equal(
		dec.decode(await bob.decryptFromPeer('628333', fromCarol.kind, fromCarol.body)),
		'hello from carol',
		'the second peer\u2019s pkmsg must not die as missing-pre-key'
	)
})

// ---- HB-967 addendum 1 ----------------------------------------------------------

test('HB-967 add. 1: seed-heal sweeps identity-bound sessions/pins and re-mints older signed pre-keys', async () => {
	const { a, b, aStore } = await pairedPeers()
	const hello = await b.encryptForPeer(A_PEER, enc.encode('hello-1'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, hello.kind, hello.body)), 'hello-1')
	assert.equal((await aStore.sessionAddresses()).length, 1)
	assert.ok((await aStore.peerIdentityIds()).length >= 1)

	// Crash-split: creds carry a NEW identity, the store the old one.
	const seed = await freshSeed()
	const healed = new EngineSignalProvider(aStore)
	await healed.seedIdentity(seed)

	assert.deepEqual(await aStore.sessionAddresses(), [], 'sessions bound to the replaced identity are swept')
	assert.deepEqual(await aStore.peerIdentityIds(), [], 'peer pins bound to the replaced identity are swept')
	const reminted = await healed.generateSignedPreKey(1)
	assert.equal(reminted.keyId, 1, 'the older signed pre-key id is usable again under the new identity')
	const bundle = await healed.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.ok(bundle.signedPreKey.keyId >= 2)
	// The peer\u2019s next message now meets no session (load-phase,
	// retry-receipt recoverable) instead of a Bad MAC corpse.
	const next = await b.encryptForPeer(A_PEER, enc.encode('hello-2'))
	const nextCode = await codeOf(() => healed.decryptFromPeer(B_PEER, next.kind, next.body))
	assert.ok(
		nextCode === 'signal/no-session' || nextCode === 'signal/missing-pre-key',
		`expected a load-phase code, got ${nextCode}`
	)
})

// ---- HB-967 addendum 2 ----------------------------------------------------------

test('HB-967 add. 2: a failed bootstrap does not latch the established flag — the seed-heal still lands', async () => {
	const store = new InMemorySignalStore()
	const original = new EngineSignalProvider(store)
	const oldIdentity = await original.identityKeyPair()

	const realLoad = store.loadIdentity.bind(store)
	let failOnce = true
	store.loadIdentity = async () => {
		if (failOnce) {
			failOnce = false
			throw new Error('transient store flake')
		}
		return realLoad()
	}
	const provider = new EngineSignalProvider(store)
	assert.equal(await codeOf(() => provider.identityKeyPair()), 'signal/identity-failed')

	const seed = await freshSeed()
	await provider.seedIdentity(seed)
	const healed = await provider.identityKeyPair()
	assert.deepEqual(healed.publicKey, seed.identity.publicKey, 'the seed-heal replaced the divergent identity')
	assert.notDeepEqual(healed.publicKey, oldIdentity.publicKey)
	assert.equal(await provider.registrationId(), seed.registrationId)
})

// ---- HB-966 addendum 1 ----------------------------------------------------------

test('HB-966 add. 1: bootstrap seed mint respects the persisted high-water mark', async () => {
	const store = new InMemorySignalStore()
	const first = new EngineSignalProvider(store)
	await first.identityKeyPair()
	// Migration shape: mark seeded at 541, zero pre-keys survived.
	await store.savePreKeyHighWater(541)
	for (const id of await store.preKeyIds()) {
		await store.removePreKey(id)
	}
	assert.deepEqual(await store.preKeyIds(), [])

	const second = new EngineSignalProvider(store)
	await second.identityKeyPair()
	const ids = (await store.preKeyIds()).sort((x, y) => x - y)
	assert.equal(ids.length, 30)
	assert.equal(ids[0], 542, 'seed batch starts above the persisted mark, never re-minting 1..30')
	assert.equal(ids[ids.length - 1], 571)
})

// ---- HB-870 addendum 2 ----------------------------------------------------------

test('HB-870 add. 2: a stored signed pre-key with keyId 0 is healed at bootstrap, never published', async () => {
	const donorStore = new InMemorySignalStore()
	const donor = new EngineSignalProvider(donorStore)
	const identity = await donor.identityKeyPair()
	const registrationId = await donor.registrationId()
	const signed = await donor.generateSignedPreKey(1)

	// HB-625 add. 10: the save boundary now refuses keyId 0, so
	// the corrupt stored record is seeded load-side, simulating
	// a host store that persisted it before the guard existed.
	class CorruptSignedStore extends InMemorySignalStore {
		#corrupt = { ...signed, keyId: 0 }
		async loadSignedPreKey(keyId) {
			if (this.#corrupt !== undefined && (keyId === undefined || keyId === 0)) return this.#corrupt
			return super.loadSignedPreKey(keyId)
		}
		async saveSignedPreKey(record) {
			this.#corrupt = undefined
			return super.saveSignedPreKey(record)
		}
	}
	const store = new CorruptSignedStore()
	await store.saveIdentity(identity)
	await store.saveRegistrationId(registrationId)

	const provider = new EngineSignalProvider(store)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 1, 'the published signed pre-key id is never 0')
	// And a peer accepts the healed bundle.
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	await peer.processPeerBundle(B_PEER, {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
})

// ---- HB-773 addendum 1 ----------------------------------------------------------

test('HB-773 add. 1: fractional timeout floors at 1ms and a non-function onStoreFailure is refused', async () => {
	assert.throws(
		() => new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure: 'x' }),
		hasCode('signal/invalid-argument')
	)
	const store = new InMemorySignalStore()
	store.loadIdentity = () => new Promise(() => {})
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 0.4 })
	const err = await provider.identityKeyPair().then(
		() => undefined,
		(e) => e
	)
	assert.equal(err?.code, 'signal/lock-timeout')
	assert.equal(err?.context?.timeoutMs, 1, 'the bound is 1ms, never a 0ms instant-fail timer')
})

// ---- HB-936 addenda 1-2 ---------------------------------------------------------

const ownState = async (provider, store, group = GROUP) => {
	await provider.createGroupSession(group)
	return store.loadSenderKeyState(`own:${group}`)
}

test('HB-936 add. 1: a distribution snapshot from another chain is refused at load', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const state = await ownState(provider, store)
	const other = await ownState(provider, store, '120363002@g.us')
	// HB-625 add. 12: save now refuses this foreign snapshot, so
	// plant it at the load boundary to keep testing the load guard.
	const corrupt = { ...state, distributionMessage: other.distributionMessage }
	store.loadSenderKeyState = async () => corrupt
	// Batch 3.0.24 item 53 (HB-695 addendum 9): creation heals a
	// corrupt own slot by minting over it, so the load guard is
	// probed through the non-healing encrypt path, which still
	// takes the corrupt verdict.
	assert.equal(await codeOf(() => provider.encryptForGroup(GROUP, enc.encode('halo'))), 'signal/corrupt-sender-key-state')
})

test('HB-936 add. 1: a signing private key that is not the pair of the public key is refused at load', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const state = await ownState(provider, store)
	// HB-625 add. 12: save now refuses this mismatched pair, so
	// plant it at the load boundary to keep testing the load guard.
	const corrupt = { ...state, signingPrivateKey: new Uint8Array(32).fill(0x42) }
	store.loadSenderKeyState = async () => corrupt
	assert.equal(await codeOf(() => provider.encryptForGroup(GROUP, enc.encode('halo'))), 'signal/corrupt-sender-key-state')
})

test('HB-936 add. 1: duplicated skipped message keys are refused at load', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const state = await ownState(provider, store)
	await provider.encryptForGroup(GROUP, enc.encode('m0'))
	const advanced = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(advanced.iteration, 1)
	const entry = { iteration: 0, messageKey: new Uint8Array(32).fill(7) }
	// HB-625 add. 10: save refuses duplicates now; seed load-side.
	const corrupt = { ...advanced, skippedMessageKeys: [entry, { ...entry }] }
	store.loadSenderKeyState = async () => corrupt
	// Batch 3.0.24 item 53 (HB-695 addendum 9): creation heals a
	// corrupt own slot by minting over it, so the load guard is
	// probed through the non-healing encrypt path, which still
	// takes the corrupt verdict.
	assert.equal(await codeOf(() => provider.encryptForGroup(GROUP, enc.encode('halo'))), 'signal/corrupt-sender-key-state')
	assert.ok(state.keyId !== undefined)
})

test('HB-936 add. 2: a skipped key at the chain iteration is refused at load (no double decrypt)', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const state = await ownState(provider, store)
	assert.equal(state.iteration, 0)
	// HB-625 add. 12: save now refuses a skipped key at the chain
	// iteration, so plant it at the load boundary to keep testing
	// the load guard.
	const corrupt = {
		...state,
		skippedMessageKeys: [{ iteration: 0, messageKey: new Uint8Array(32).fill(9) }]
	}
	store.loadSenderKeyState = async () => corrupt
	// Batch 3.0.24 item 53 (HB-695 addendum 9): creation heals a
	// corrupt own slot by minting over it, so the load guard is
	// probed through the non-healing encrypt path, which still
	// takes the corrupt verdict.
	assert.equal(await codeOf(() => provider.encryptForGroup(GROUP, enc.encode('halo'))), 'signal/corrupt-sender-key-state')
})

// ---- HB-676 addendum 26 ---------------------------------------------------------

class ReseedFaultStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failSpkSave = false
		this.failRollback = false
		this.oldIdentityPub = undefined
		this.oldRegistrationId = undefined
	}

	async saveSignedPreKey(record) {
		if (this.failSpkSave) throw new Error('scripted signed pre-key save failure')
		return super.saveSignedPreKey(record)
	}

	async saveIdentity(identity) {
		if (
			this.failRollback &&
			this.oldIdentityPub !== undefined &&
			identity.publicKey.length === this.oldIdentityPub.length &&
			identity.publicKey.every((byte, index) => byte === this.oldIdentityPub[index])
		) {
			throw new Error('scripted rollback identity save failure')
		}
		return super.saveIdentity(identity)
	}

	async saveRegistrationId(registrationId) {
		if (this.failRollback && registrationId === this.oldRegistrationId) {
			throw new Error('scripted rollback registration save failure')
		}
		return super.saveRegistrationId(registrationId)
	}
}

test('HB-676 add. 26: an async onStoreFailure hook that rejects never becomes an unhandled rejection', async () => {
	const unhandled = []
	const listener = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', listener)
	try {
		const store = new ReseedFaultStore()
		let seamCalls = 0
		const provider = new EngineSignalProvider(store, {
			onStoreFailure: async () => {
				seamCalls += 1
				throw new Error('async host seam failure')
			}
		})
		const original = await provider.identityKeyPair()
		store.oldIdentityPub = original.publicKey
		store.oldRegistrationId = await provider.registrationId()
		const seed = await freshSeed()
		store.failSpkSave = true
		store.failRollback = true
		assert.equal(await codeOf(() => provider.reseedIdentity(seed)), 'signal/store-failed')
		await sleep(50)
		assert.ok(seamCalls >= 1, 'the rollback failure reached the host seam')
		assert.deepEqual(unhandled, [], 'the async seam rejection was swallowed')
	} finally {
		process.off('unhandledRejection', listener)
	}
})

// ---- HB-1004 addendum 43 --------------------------------------------------------

test('HB-1004 add. 43 T6: a privateKey getter that changes after validation cannot raw-throw seedIdentity', async () => {
	const seed = await freshSeed()
	let reads = 0
	const identity = { publicKey: seed.identity.publicKey }
	Object.defineProperty(identity, 'privateKey', {
		get() {
			reads += 1
			return reads === 1 ? seed.identity.privateKey : null
		}
	})
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.seedIdentity({ identity, registrationId: seed.registrationId })
	assert.deepEqual((await provider.identityKeyPair()).publicKey, seed.identity.publicKey)
})

test('HB-1004 add. 43 T5: a keyId getter that changes after validation cannot rotate onto a live signed pre-key id', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const genuine = await store.loadSignedPreKey()
	assert.equal(genuine.keyId, 1)
	let reads = 0
	const getterRecord = { keyPair: genuine.keyPair, signature: genuine.signature }
	Object.defineProperty(getterRecord, 'keyId', {
		get() {
			reads += 1
			return reads === 1 ? 1 : 0
		}
	})
	const realLoad = store.loadSignedPreKey.bind(store)
	store.loadSignedPreKey = async (keyId) => (keyId === undefined ? getterRecord : realLoad(keyId))
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(bundle.signedPreKey.keyId, 2, 'rotation mints the NEXT id from the validated snapshot')
	store.loadSignedPreKey = realLoad
	const id1 = await store.loadSignedPreKey(1)
	assert.deepEqual(id1.keyPair.publicKey, genuine.keyPair.publicKey, 'the live id 1 record was not overwritten')
})

test('HB-1004 add. 43 T4: a signingPrivateKey getter that vanishes after validation cannot mint over a live own state', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const created = await provider.createGroupSession(GROUP)
	const genuine = await store.loadSenderKeyState(`own:${GROUP}`)
	let reads = 0
	const getterState = { ...genuine }
	Object.defineProperty(getterState, 'signingPrivateKey', {
		get() {
			reads += 1
			return reads === 1 ? genuine.signingPrivateKey : undefined
		}
	})
	const realLoad = store.loadSenderKeyState.bind(store)
	store.loadSenderKeyState = async (stateKey) => (stateKey === `own:${GROUP}` ? getterState : realLoad(stateKey))
	const again = await provider.createGroupSession(GROUP)
	assert.equal(again.keyId, created.keyId, 'the live own state is kept, not re-minted')
})

test('HB-1004 add. 43 T1/T3: changing signingPublicKey/keyId getters cannot raw-throw or retire the wrong id', async () => {
	const senderA = new EngineSignalProvider(new InMemorySignalStore())
	const senderB = new EngineSignalProvider(new InMemorySignalStore())
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const distA = await senderA.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_PEER, distA.distributionMessage)
	const genuine = await receiverStore.loadSenderKeyState(`peer:${GROUP}:${A_PEER}.0`)
	assert.ok(genuine, 'peer state stored under the canonical address')

	// T1: signingPublicKey genuine on the validation read, null after.
	let pubReads = 0
	const pubGetterState = { ...genuine }
	Object.defineProperty(pubGetterState, 'signingPublicKey', {
		get() {
			pubReads += 1
			return pubReads === 1 ? genuine.signingPublicKey : null
		}
	})
	const realLoad = receiverStore.loadSenderKeyState.bind(receiverStore)
	receiverStore.loadSenderKeyState = async () => pubGetterState
	await receiver.processGroupDistribution(GROUP, A_PEER, distA.distributionMessage)
	receiverStore.loadSenderKeyState = realLoad

	// T3: keyId genuine on the validation read, wrong afterwards;
	// the rotation must retire the GENUINE id, so the stale
	// distribution A stays refused afterwards.
	const distB = await senderB.createGroupSession(GROUP)
	let idReads = 0
	const idGetterState = { ...genuine }
	Object.defineProperty(idGetterState, 'keyId', {
		get() {
			idReads += 1
			return idReads === 1 ? genuine.keyId : 999999
		}
	})
	// The hostile object stands in for the CURRENT slot only;
	// the fallback slot (HB-695 addendum 8) loads through the
	// real store, which holds nothing for it yet.
	receiverStore.loadSenderKeyState = async (key) => (key.startsWith('peer:') ? idGetterState : realLoad(key))
	await receiver.processGroupDistribution(GROUP, A_PEER, distB.distributionMessage)
	receiverStore.loadSenderKeyState = realLoad
	// HB-695 addendum 8: the first replacement demotes the
	// genuine chain to the fallback slot; the second
	// replacement retires it. The retired id must be the
	// snapshot's genuine one, never the getter's second value.
	const senderC = new EngineSignalProvider(new InMemorySignalStore())
	const distC = await senderC.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_PEER, distC.distributionMessage)
	const retired = await receiverStore.loadRetiredSenderKeyIds(`peer:${GROUP}:${A_PEER}.0`)
	assert.deepEqual(retired, [genuine.keyId], 'the genuine id retired, the getter\u2019s second value did not')
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, A_PEER, distA.distributionMessage)),
		'signal/distribution-stale',
		'the genuine retired id stays retired (rollback guard intact)'
	)
})

// ---- messages-service rig (HB-614 add. 13, HB-981 add. 1) -----------------------

const SELF_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const uintBE = (value, bytes) => {
	const out = new Uint8Array(bytes)
	let remaining = value
	for (let i = bytes - 1; i >= 0; i--) {
		out[i] = remaining & 0xff
		remaining = Math.floor(remaining / 256)
	}
	return out
}
const waitFor = async (predicate, label) => {
	// Pair-proof minting makes session work proof-bound; the
	// budget clears it, the predicate still proves the event.
	for (let attempt = 0; attempt < 6000; attempt++) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

class StubSignal {
	constructor() {
		this.bundlePeerIds = []
		this.resetPeerIds = []
		this.sessionInfoByPeer = new Map()
		this.sessionGone = new Set()
		this.createGroupHangMs = 0
		this.createGroupCalls = 0
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
		this.sessionGone.add(peerId)
		this.sessionInfoByPeer.delete(peerId)
	}

	async peerSessionInfo(peerId) {
		return this.sessionInfoByPeer.get(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		if (this.sessionGone.has(peerId)) {
			throw new SignalError('encrypt-failed', 'No session record')
		}
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer() {
		throw new Error('not used by these tests')
	}

	async processPeerBundle(peerId, bundle) {
		this.bundlePeerIds.push(peerId)
		this.sessionGone.delete(peerId)
		this.sessionInfoByPeer.set(peerId, { registrationId: bundle?.registrationId ?? 0, baseKey: 'BASE-BUNDLED' })
	}

	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		this.createGroupCalls += 1
		if (this.createGroupHangMs > 0 && this.createGroupCalls === 1) {
			await sleep(this.createGroupHangMs)
		}
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		throw new Error('not used by these tests')
	}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}
		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: SELF_JID } }
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}

	groupFrames() {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === GROUP)
	}
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const events = { retryUnresolvable: [], lockAbandoned: [] }
	bus.on('messages.retry-unresolvable', (event) => events.retryUnresolvable.push(event))
	bus.on('messages.lock-abandoned', (event) => events.lockAbandoned.push(event))
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		store,
		sleep: () => Promise.resolve(),
		...(options.lockTimeoutMs !== undefined ? { lockTimeoutMs: options.lockTimeoutMs } : {})
	})
	service.start()
	return { signal, port, events, store, service }
}

const seedOutbound = (store, chatId, id) => {
	store.upsert(chatId, { id, chatId, from: SELF_JID, fromMe: true, content: { text: 'halo' }, timestamp: 1_700_000_000_000 })
}

const bundleReceipt = (id, { registrationId, skeyId = 1, prekeyId } = {}) => ({
	tag: 'receipt',
	attrs: { from: B_JID, id, type: 'retry' },
	content: [
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: pub33(21) },
				...(prekeyId !== undefined
					? [
							{
								tag: 'prekey',
								attrs: {},
								content: [
									{ tag: 'id', attrs: {}, content: uintBE(prekeyId, 3) },
									{ tag: 'value', attrs: {}, content: pub33(24) }
								]
							}
						]
					: []),
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: uintBE(skeyId, 3) },
						{ tag: 'value', attrs: {}, content: pub33(22) },
						{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(23) }
					]
				}
			]
		},
		{ tag: 'registration', attrs: {}, content: uintBE(registrationId, 4) }
	]
})

// ---- HB-614 addendum 13 ---------------------------------------------------------

test('HB-614 add. 13: engine-invalid bundles (skeyId 0, registration > 16383, prekeyId 0) do not suppress the stale-registration reset', async () => {
	for (const [label, receipt] of [
		['skeyId 0', bundleReceipt('m1', { registrationId: 9999, skeyId: 0 })]
	]) {
		const { signal, port, events, store, service } = makeService()
		seedOutbound(store, B_JID, 'm1')
		signal.sessionInfoByPeer.set(B_SESSION_PEER, { registrationId: 1111, baseKey: 'BASE-B-OLD' })
		port.inject(receipt)
		await waitFor(() => events.retryUnresolvable.length === 1, `${label}: receipt answered`)
		// HB-1045: the reset condemns the peer across session
		// candidates (per-device slot + legacy .1 slot, HB-1027 add. 10) so the
		// encrypt fallback cannot resurrect the stale session.
		assert.deepEqual(signal.resetPeerIds, [B_SESSION_PEER, `${B_PEER}.1`], `${label}: the stale session was reset, not suppressed`)
		assert.deepEqual(signal.bundlePeerIds, [], `${label}: the engine-invalid bundle was never injected`)
		assert.equal(port.messagesTo(B_JID).length, 0, `${label}: no re-send under the stale session`)
		service.dispose()
	}

	// HB-1015 addendum 19 supersedes the prekeyId-0 case: id 0
	// is the SPK-only sentinel, not an engine-invalid bundle —
	// the one-time prekey drops out and the bundle injects and
	// re-sends like any valid SPK-only bundle.
	// Batch 3.0.28 amendment (HB-614 add. 22, fix1168): the
	// bundle is injected FIRST and the reset follows only
	// the engine's identity-changed verdict — a bare
	// registration disagreement (9999 vs stored 1111) no
	// longer resets on unvalidated evidence. This rig's
	// engine accepts the SPK-only bundle, so it injects
	// and re-sends with no reset.
	{
		const { signal, port, store, service } = makeService()
		seedOutbound(store, B_JID, 'm1')
		signal.sessionInfoByPeer.set(B_SESSION_PEER, { registrationId: 1111, baseKey: 'BASE-B-OLD' })
		port.inject(bundleReceipt('m1', { registrationId: 9999, prekeyId: 0 }))
		await waitFor(() => port.messagesTo(B_JID).length === 1, 'prekeyId 0: re-sent as SPK-only bundle')
		assert.deepEqual(signal.bundlePeerIds, [B_SESSION_PEER], 'prekeyId 0: the SPK-only bundle injected')
		assert.deepEqual(signal.resetPeerIds, [], 'prekeyId 0: no pre-reset on unvalidated registration evidence (HB-614 add. 22)')
		service.dispose()
	}

	// HB-974 addendum 8 supersedes the registration-70000 case:
	// a wire value outside the shared 1..16383 domain is not
	// positive staleness evidence, so the healthy session is
	// not reset on garbage — the bundle still never injects
	// and the re-send runs under the existing session.
	{
		const { signal, port, store, service } = makeService()
		seedOutbound(store, B_JID, 'm1')
		signal.sessionInfoByPeer.set(B_SESSION_PEER, { registrationId: 1111, baseKey: 'BASE-B-OLD' })
		port.inject(bundleReceipt('m1', { registrationId: 70000 }))
		await waitFor(() => port.messagesTo(B_JID).length === 1, 'registration 70000: re-sent under the existing session')
		assert.deepEqual(signal.resetPeerIds, [], 'registration 70000: no reset on out-of-domain evidence')
		assert.deepEqual(signal.bundlePeerIds, [], 'registration 70000: the engine-invalid bundle was never injected')
		service.dispose()
	}

	// Control: a genuinely valid bundle still injects and re-sends.
	// Batch 3.0.28 amendment (HB-614 add. 22, fix1168): the
	// injection runs first; this rig's engine accepts, so
	// no reset follows the registration disagreement.
	const { signal, port, store, service } = makeService()
	seedOutbound(store, B_JID, 'm1')
	signal.sessionInfoByPeer.set(B_SESSION_PEER, { registrationId: 1111, baseKey: 'BASE-B-OLD' })
	port.inject(bundleReceipt('m1', { registrationId: 9999, prekeyId: 5 }))
	await waitFor(() => port.messagesTo(B_JID).length === 1, 'valid bundle receipt re-sent')
	assert.deepEqual(signal.bundlePeerIds, [B_SESSION_PEER])
	assert.deepEqual(signal.resetPeerIds, [], 'valid bundle: inject-first, no reset without the identity verdict')
	service.dispose()
})

// ---- HB-981 addendum 1 ----------------------------------------------------------

test('HB-981 add. 1: a createGroupSession that outlives the abandon horizon keeps the group lock', async () => {
	const { signal, port, events, service } = makeService({ lockTimeoutMs: 100 })
	// The FIRST createGroupSession hangs 2.5s — far past the 1s
	// abandon horizon (10 x the 100ms lock bound). Before the fix
	// the in-flight counter only covered the per-member loop, so
	// the watchdog abandoned the lock during this await and the
	// second send's frame left first.
	signal.createGroupHangMs = 2500
	const first = service.send(GROUP, { text: 'satu' }, { groupMembers: [B_JID], messageId: 'M-1' })
	assert.equal(await outcomeOf(first), 'messages/lock-timeout')

	await sleep(1200)
	const second = service.send(GROUP, { text: 'dua' }, { groupMembers: [B_JID], messageId: 'M-2' })
	assert.equal(await outcomeOf(second), 'messages/lock-timeout', 'the second send cannot take the lock mid-distribution')

	await sleep(2200)
	assert.deepEqual(
		port.groupFrames().map((node) => node.attrs.id),
		['M-1'],
		'only the first send produced a group frame, in order'
	)
	assert.equal(events.lockAbandoned.length, 0, 'the lock was never abandoned during createGroupSession')
	service.dispose()
})
