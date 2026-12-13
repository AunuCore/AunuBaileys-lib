// Fix 3.0.22 regression tests — group G1 (signal/store):
// - HB-695 add. 7: group rotation retired the old key id before the
//   new state was saved; one failed save left the retirement
//   persisted over the live chain.
// - HB-627 add. 8: group chain jumps of 201-1000 evicted early
//   skipped keys permanently; never-delivered messages read as
//   replayed-message and vanished silently.
// - HB-751 add. 5: an own sender-key chain parked in the ceiling
//   window handed out distributions every receiver arm refuses.
// - HB-1015 add. 22: one control-bearing own key vetoed every
//   adapter enumeration.
// - HB-1015 add. 23: the pre-key 0 sentinel bypassed the adapter
//   disposed verdict.
// - HB-627 add. 9: 1:1 record prune evictions had no classification
//   mirror; pruned messages read as replayed/decrypt-failed.
// - HB-570 add. 3: resetPeer half-failure (pin removed, session
//   removal failed) silently re-pinned the dead identity.
// - HB-1046 add. 4: retired sender-key id slots evicted first
//   because load hits never refreshed recency.
// - HB-609 add. 75: small-order curve points passed isPublicKey at
//   every boundary.
// - HB-609 add. 76: registrationId domain [0,16383] vs the shared
//   [1,16383].
// - HB-976 add. 2: the bootstrap SPK heal was narrower than the
//   bundle guard (pair-mismatch / out-of-range keyId wedged).
// - HB-660 add. 9: adapter store writes (storeSession, pin commit)
//   misclassified as encrypt-failed/session-init-failed.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore } from '../dist/esm/store/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const MAX_KEY_ID = 0x7fffffff

const isSignalError = (err) => err && err.name === 'SignalError' && typeof err.code === 'string' && err.code.startsWith('signal/')
const hasCode = (code) => (err) => isSignalError(err) && err.code === code
const hasAuthCode = (code) => (err) => err && err.code === code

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

const pairedPeers = async (storeA = new InMemorySignalStore(), storeB = new InMemorySignalStore()) => {
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	return { a, b }
}

const groupPair = async () => {
	const senderStore = new InMemorySignalStore()
	const sender = new EngineSignalProvider(senderStore)
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage)
	return { sender, senderStore, receiver, receiverStore, dist }
}

// Minimal protobuf field walk for rewriting pkmsg/msg bodies in
// place: returns [{field, wire, start, end, varint?, bytesStart?}]
// over the span after the version byte (MAC excluded by caller).
const walkProto = (span) => {
	const fields = []
	let at = 0
	const readVarint = () => {
		let value = 0n
		let shift = 0n
		while (at < span.length) {
			const byte = span[at]
			at += 1
			value |= BigInt(byte & 0x7f) << shift
			if ((byte & 0x80) === 0) break
			shift += 7n
		}

		return value
	}

	while (at < span.length) {
		const start = at
		const tag = readVarint()
		const field = Number(tag >> 3n)
		const wire = Number(tag & 7n)
		if (wire === 0) {
			const varint = readVarint()
			fields.push({ field, wire, start, end: at, varint })
		} else if (wire === 2) {
			const length = Number(readVarint())
			const bytesStart = at
			at += length
			fields.push({ field, wire, start, end: at, bytesStart, bytesEnd: at })
		} else {
			throw new Error(`unsupported wire type ${wire}`)
		}
	}

	return fields
}

const LOW_ORDER_U1 = (() => {
	const key = new Uint8Array(33)
	key[0] = 0x05
	key[1] = 0x01
	return key
})()

test('HB-695 add. 7: a failed rotation save retires nothing; the redelivered rotation then retires in order', async () => {
	const receiverStore = new InMemorySignalStore()
	const wrapped = Object.create(receiverStore)
	const fault = { armed: false }
	wrapped.saveSenderKeyState = async (stateKey, state) => {
		if (fault.armed) {
			fault.armed = false
			throw new Error('disk down')
		}

		return receiverStore.saveSenderKeyState(stateKey, state)
	}

	const receiver = new EngineSignalProvider(wrapped)
	const first = new EngineSignalProvider()
	const dist1 = await first.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist1.distributionMessage)
	const k1Body = await first.encryptForGroup(GROUP, enc.encode('under k1'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, k1Body)), 'under k1')

	// Rotation D2 lands while the state save fails once.
	const second = new EngineSignalProvider()
	const dist2 = await second.createGroupSession(GROUP)
	fault.armed = true
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage),
		hasCode('signal/store-failed')
	)
	// The live K1 chain is untouched and NOT retired: the
	// retirement only lands after a durable save.
	const retiredAfterFault = (await receiverStore.loadRetiredSenderKeyIds(`peer:${GROUP}:${A_ID}.1`)) ?? []
	assert.ok(!retiredAfterFault.includes(dist1.keyId), 'the live key id must not be retired by a failed save')
	const k1After = await first.encryptForGroup(GROUP, enc.encode('k1 still live'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, k1After)), 'k1 still live')

	// The sender redistributes D2 (the distribution-failed
	// recovery); it lands and retires K1.
	await receiver.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage)
	const k2Body = await second.encryptForGroup(GROUP, enc.encode('under k2'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, k2Body)), 'under k2')

	// Rotation to K3 retires K2; a delayed D2 copy is stale and
	// the K3 chain keeps working.
	const third = new EngineSignalProvider()
	const dist3 = await third.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist3.distributionMessage)
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, dist2.distributionMessage),
		hasCode('signal/distribution-stale')
	)
	const k3Body = await third.encryptForGroup(GROUP, enc.encode('under k3'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, k3Body)), 'under k3')
})

test('HB-627 add. 8: a group message evicted from the skipped window reads no-sender-key, not replayed', async () => {
	const { sender, receiver, receiverStore } = await groupPair()
	const bodies = []
	for (let i = 0; i < 210; i += 1) {
		bodies.push(await sender.encryptForGroup(GROUP, enc.encode(`m${i}`)))
	}

	// Jump to iteration 209: skipped keys 0..208 derive, the
	// newest 200 (9..208) are retained, 0..8 are evicted unused.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[209])), 'm209')
	// Never-delivered evicted iterations draw a redistribution.
	await assert.rejects(() => receiver.decryptFromGroup(GROUP, A_ID, bodies[0]), hasCode('signal/no-sender-key'))
	await assert.rejects(() => receiver.decryptFromGroup(GROUP, A_ID, bodies[8]), hasCode('signal/no-sender-key'))
	// The retained boundary still decrypts, and its redelivery
	// is a genuine replay.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, bodies[9])), 'm9')
	await assert.rejects(() => receiver.decryptFromGroup(GROUP, A_ID, bodies[9]), hasCode('signal/replayed-message'))
	await assert.rejects(() => receiver.decryptFromGroup(GROUP, A_ID, bodies[209]), hasCode('signal/replayed-message'))
	// The watermark persists: a restarted provider over the same
	// store classifies the evicted iteration the same way.
	const restarted = new EngineSignalProvider(receiverStore)
	await assert.rejects(() => restarted.decryptFromGroup(GROUP, A_ID, bodies[1]), hasCode('signal/no-sender-key'))
	assert.equal(dec.decode(await restarted.decryptFromGroup(GROUP, A_ID, bodies[10])), 'm10')
})

test('HB-751 add. 5: createGroupSession rotates an own chain parked in the ceiling window', async () => {
	const { sender, senderStore, dist } = await groupPair()
	// Park the own chain at MAX-500 (partial-restore shape).
	const ownState = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	ownState.iteration = MAX_KEY_ID - 500
	await senderStore.saveSenderKeyState(`own:${GROUP}`, ownState)

	const fresh = await sender.createGroupSession(GROUP)
	assert.notEqual(fresh.keyId, dist.keyId, 'the ceiling-parked chain must rotate, not re-issue its distribution')
	const parsed = JSON.parse(dec.decode(fresh.distributionMessage))
	assert.equal(parsed.iteration, 0)
	// A fresh member accepts the rotated distribution and decrypts.
	const member = new EngineSignalProvider()
	await member.processGroupDistribution(GROUP, A_ID, fresh.distributionMessage)
	const body = await sender.encryptForGroup(GROUP, enc.encode('after ceiling rotation'))
	assert.equal(dec.decode(await member.decryptFromGroup(GROUP, A_ID, body)), 'after ceiling rotation')
	// Control: a healthy chain re-issues its own distribution.
	const again = await sender.createGroupSession(GROUP)
	assert.equal(again.keyId, fresh.keyId)
})

test('HB-1015 add. 22: one control-bearing own key no longer vetoes adapter enumerations', async () => {
	const entries = new Map()
	const backend = {
		async get(key) {
			return entries.get(key)
		},
		async set(key, value) {
			entries.set(key, value)
		},
		async delete(key) {
			entries.delete(key)
		},
		async list(prefix) {
			return [...entries.keys()].filter((key) => key.startsWith(prefix))
		}
	}
	const auth = makeAuthStateFromStore(backend)
	const store = auth.signalStore
	const provider = new EngineSignalProvider(store)
	await provider.generatePreKeys(1, 3)
	// A foreign writer plants control-bearing keys in our namespace.
	entries.set('default:pre-key:bad\u0001key', 'x')
	entries.set('default:session:bad\u0001key', 'x')
	entries.set('default:peer-identity:bad\u0001key', 'x')
	assert.deepEqual(await store.preKeyIds(), Array.from({ length: 30 }, (_, index) => index + 1))
	assert.deepEqual(await store.sessionAddresses(), [])
	assert.deepEqual(await store.peerIdentityIds(), [])
	// The per-id load path keeps its loud verdict.
	await assert.rejects(() => store.loadSession('bad\u0001key'), hasAuthCode('auth-state/invalid-id'))
	auth.dispose()
})

test('HB-1015 add. 23: the pre-key 0 sentinel answers the disposed verdict after dispose', async () => {
	const backend = {
		entries: new Map(),
		async get(key) {
			return this.entries.get(key)
		},
		async set(key, value) {
			this.entries.set(key, value)
		},
		async delete(key) {
			this.entries.delete(key)
		},
		async list(prefix) {
			return [...this.entries.keys()].filter((key) => key.startsWith(prefix))
		}
	}
	const auth = makeAuthStateFromStore(backend)
	const store = auth.signalStore
	assert.equal(await store.loadPreKey(0), undefined)
	await store.removePreKey(0)
	auth.dispose()
	await assert.rejects(() => store.loadPreKey(0), hasAuthCode('auth-state/closed'))
	await assert.rejects(() => store.removePreKey(0), hasAuthCode('auth-state/closed'))
})

test('HB-627 add. 9 facet A: a 1:1 message pruned from the skipped window reads corrupt-skipped-key', async () => {
	const { a, b } = await pairedPeers()
	const bodies = []
	for (let i = 0; i < 210; i += 1) {
		bodies.push(await a.encryptForPeer(B_ID, enc.encode(`m${i}`)))
	}

	// Establish the receiving chain, then jump to counter 209:
	// skipped keys 1..208 derive, the prune keeps 9..208.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, bodies[0].kind, bodies[0].body)), 'm0')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, bodies[209].kind, bodies[209].body)), 'm209')
	// Never-delivered pruned counters draw a receipt, not a
	// silent replay ack.
	await assert.rejects(() => b.decryptFromPeer(A_ID, bodies[1].kind, bodies[1].body), hasCode('signal/corrupt-skipped-key'))
	await assert.rejects(() => b.decryptFromPeer(A_ID, bodies[8].kind, bodies[8].body), hasCode('signal/corrupt-skipped-key'))
	// The retained boundary decrypts; its redelivery replays.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, bodies[9].kind, bodies[9].body)), 'm9')
	await assert.rejects(() => b.decryptFromPeer(A_ID, bodies[9].kind, bodies[9].body), hasCode('signal/replayed-message'))
})

test('HB-627 add. 9 facet B: a message on a wholly pruned receiving chain reads corrupt-skipped-key', async () => {
	const { a, b } = await pairedPeers()
	// 67 direction switches; each round A sends x (delayed) and
	// y (delivered), so every receiving chain holds a skipped
	// key. Past 64 chains the oldest are pruned entire.
	const delayed = []
	for (let round = 0; round < 67; round += 1) {
		const x = await a.encryptForPeer(B_ID, enc.encode(`x${round}`))
		const y = await a.encryptForPeer(B_ID, enc.encode(`y${round}`))
		delayed.push(x)
		if (round === 0) {
			assert.equal(dec.decode(await b.decryptFromPeer(A_ID, x.kind, x.body)), 'x0')
		}

		assert.equal(dec.decode(await b.decryptFromPeer(A_ID, y.kind, y.body)), `y${round}`)
		const reply = await b.encryptForPeer(A_ID, enc.encode(`r${round}`))
		assert.equal(dec.decode(await a.decryptFromPeer(B_ID, reply.kind, reply.body)), `r${round}`)
	}

	// x1 was never delivered; its chain was pruned entire.
	await assert.rejects(
		() => b.decryptFromPeer(A_ID, delayed[1].kind, delayed[1].body),
		hasCode('signal/corrupt-skipped-key')
	)
	// A delayed message on a retained chain still decrypts.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, delayed[66].kind, delayed[66].body)), 'x66')
})

test('HB-570 add. 3: a half-failed reset restores the pin instead of silently re-pinning the dead identity', async () => {
	const storeA = new InMemorySignalStore()
	const wrappedA = Object.create(storeA)
	const fault = { armed: false }
	wrappedA.removeSession = async (address) => {
		if (fault.armed) {
			fault.armed = false
			throw new Error('disk down')
		}

		return storeA.removeSession(address)
	}

	const a = new EngineSignalProvider(wrappedA)
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	const oldPin = await storeA.loadPeerIdentity(`${B_ID}.1`)
	assert.ok(oldPin)

	// The peer reinstalls under a new identity; the reset's
	// session removal fails once.
	const b2 = new EngineSignalProvider()
	const b2Bundle = await bundleFor(b2, 700)
	fault.armed = true
	await assert.rejects(() => a.resetPeer(B_ID), hasCode('signal/reset-failed'))
	// The pin was rolled back: the new identity is still refused.
	assert.deepEqual(await storeA.loadPeerIdentity(`${B_ID}.1`), oldPin)
	await assert.rejects(() => a.processPeerBundle(B_ID, b2Bundle), hasCode('signal/identity-changed'))
	// A healthy retry reset clears the way.
	await a.resetPeer(B_ID)
	await a.processPeerBundle(B_ID, b2Bundle)
	const body = await a.encryptForPeer(B_ID, enc.encode('to the new identity'))
	assert.equal(dec.decode(await b2.decryptFromPeer(A_ID, body.kind, body.body)), 'to the new identity')
})

test('HB-1046 add. 4: retired-id load hits keep an active slot past the cap in both stores', async () => {
	const memory = new InMemorySignalStore()
	await memory.saveRetiredSenderKeyIds('peer:g0:628111.1', [11])
	for (let index = 0; index < 1_000; index += 1) {
		await memory.saveRetiredSenderKeyIds(`peer:churn-${index}:628111.1`, [22])
		assert.deepEqual(await memory.loadRetiredSenderKeyIds('peer:g0:628111.1'), [11], `active slot lost at churn ${index}`)
	}

	const backend = {
		entries: new Map(),
		async get(key) {
			return this.entries.get(key)
		},
		async set(key, value) {
			this.entries.set(key, value)
		},
		async delete(key) {
			this.entries.delete(key)
		},
		async list(prefix) {
			return [...this.entries.keys()].filter((key) => key.startsWith(prefix))
		}
	}
	const auth = makeAuthStateFromStore(backend)
	const store = auth.signalStore
	await store.saveRetiredSenderKeyIds('peer:g0:628111.1', [11])
	for (let index = 0; index < 1_000; index += 1) {
		await store.saveRetiredSenderKeyIds(`peer:churn-${index}:628111.1`, [22])
		assert.deepEqual(await store.loadRetiredSenderKeyIds('peer:g0:628111.1'), [11], `adapter active slot lost at churn ${index}`)
	}

	auth.dispose()
})

test('HB-609 add. 75: small-order points are refused at the bundle, distribution and message mirrors', async () => {
	// Bundle signed pre-key u=1: invalid-bundle, never a generic
	// session-init failure.
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	const bundle = await bundleFor(b)
	const forgedBundle = {
		...bundle,
		signedPreKey: { ...bundle.signedPreKey, publicKey: LOW_ORDER_U1 }
	}
	await assert.rejects(() => a.processPeerBundle(B_ID, forgedBundle), hasCode('signal/invalid-bundle'))
	await a.processPeerBundle(B_ID, bundle)

	// Distribution signing key u=1: invalid-distribution, and the
	// genuine same-id distribution still lands afterwards.
	const { sender, receiver, dist } = await groupPair()
	const forgedDist = JSON.parse(dec.decode(dist.distributionMessage))
	forgedDist.signingPublicKey = Buffer.from(LOW_ORDER_U1).toString('base64')
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, enc.encode(JSON.stringify(forgedDist))),
		hasCode('signal/invalid-distribution')
	)
	await receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage)
	const genuine = await sender.encryptForGroup(GROUP, enc.encode('genuine'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, genuine)), 'genuine')

	// Ratchet-message ephemeral u=1: a validation outcome, never
	// a strike-class decrypt failure.
	const { a: peerA, b: peerB } = await pairedPeers()
	const first = await peerA.encryptForPeer(B_ID, enc.encode('first'))
	assert.equal(dec.decode(await peerB.decryptFromPeer(A_ID, first.kind, first.body)), 'first')
	// A reply establishes the session so the next A message is a
	// ratchet (msg) envelope, not another pkmsg.
	const reply = await peerB.encryptForPeer(A_ID, enc.encode('reply'))
	assert.equal(dec.decode(await peerA.decryptFromPeer(B_ID, reply.kind, reply.body)), 'reply')
	const second = await peerA.encryptForPeer(B_ID, enc.encode('second'))
	assert.equal(second.kind, 'msg')
	const forgedMsg = new Uint8Array(second.body)
	assert.equal(forgedMsg[1], 0x0a)
	assert.equal(forgedMsg[2], 0x21)
	forgedMsg.set(LOW_ORDER_U1, 3)
	await assert.rejects(() => peerB.decryptFromPeer(A_ID, 'msg', forgedMsg), hasCode('signal/invalid-ciphertext'))
	assert.equal(dec.decode(await peerB.decryptFromPeer(A_ID, second.kind, second.body)), 'second')

	// Pre-key envelope base key u=1: same validation class.
	const freshA = new EngineSignalProvider()
	const freshB = new EngineSignalProvider()
	await freshA.processPeerBundle(B_ID, await bundleFor(freshB))
	const pk = await freshA.encryptForPeer(B_ID, enc.encode('pkmsg body'))
	assert.equal(pk.kind, 'pkmsg')
	const span = pk.body.subarray(1)
	const fields = walkProto(span)
	const baseKeyField = fields.find((field) => field.field === 2)
	assert.ok(baseKeyField)
	const forgedPk = new Uint8Array(pk.body)
	forgedPk.set(LOW_ORDER_U1, 1 + baseKeyField.bytesStart)
	await assert.rejects(() => freshB.decryptFromPeer(A_ID, 'pkmsg', forgedPk), hasCode('signal/invalid-ciphertext'))
	assert.equal(dec.decode(await freshB.decryptFromPeer(A_ID, pk.kind, pk.body)), 'pkmsg body')
})

test('HB-609 add. 76: registrationId 0 is refused at the bundle and pkmsg mirrors and healed in the store', async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	const bundle = await bundleFor(b)
	await assert.rejects(
		() => a.processPeerBundle(B_ID, { ...bundle, registrationId: 0 }),
		hasCode('signal/invalid-bundle')
	)
	await a.processPeerBundle(B_ID, bundle)

	// pkmsg field 5 rewritten to 0, and removed entirely: both
	// are validation outcomes, never planted regId-0 sessions.
	const pk = await a.encryptForPeer(B_ID, enc.encode('regid body'))
	assert.equal(pk.kind, 'pkmsg')
	const rebuild = (mutate) => {
		const span = pk.body.subarray(1)
		const fields = walkProto(span)
		const out = [pk.body[0]]
		for (const field of fields) {
			const replacement = mutate(field)
			if (replacement === null) continue
			if (replacement !== undefined) {
				out.push(...replacement)
			} else {
				out.push(...span.subarray(field.start, field.end))
			}
		}

		return new Uint8Array(out)
	}

	const zeroed = rebuild((field) => (field.field === 5 ? [0x28, 0x00] : undefined))
	await assert.rejects(() => b.decryptFromPeer(A_ID, 'pkmsg', zeroed), hasCode('signal/invalid-ciphertext'))
	const absent = rebuild((field) => (field.field === 5 ? null : undefined))
	await assert.rejects(() => b.decryptFromPeer(A_ID, 'pkmsg', absent), hasCode('signal/invalid-ciphertext'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, pk.kind, pk.body)), 'regid body')

	// A stored 0 heals by re-mint at bootstrap.
	const store = new InMemorySignalStore()
	const first = new EngineSignalProvider(store)
	await first.identityKeyPair()
	const wrapped = Object.create(store)
	let healed = false
	wrapped.loadRegistrationId = async () => (healed ? store.loadRegistrationId() : 0)
	wrapped.saveRegistrationId = async (registrationId) => {
		assert.ok(registrationId >= 1, 'the heal mint must never save 0')
		healed = true
		return store.saveRegistrationId(registrationId)
	}

	const restored = new EngineSignalProvider(wrapped)
	const registrationId = await restored.registrationId()
	assert.ok(registrationId >= 1 && registrationId <= 0x3fff)
	assert.equal(await store.loadRegistrationId(), registrationId)
	// The save domain refuses 0 in both bundled stores.
	await assert.rejects(() => store.saveRegistrationId(0), hasCode('signal/invalid-record'))
})

test('HB-976 add. 2: bootstrap heals a pair-mismatched signed pre-key the signature alone would pass', async () => {
	const donor = new EngineSignalProvider()
	const identity = await donor.identityKeyPair()
	const signed = await donor.generateSignedPreKey(1)
	const other = new EngineSignalProvider()
	const otherSigned = await other.generateSignedPreKey(1)
	// Signature verifies under the identity; the private half is
	// a different key's — the bundle guard refuses this pair.
	const mismatched = {
		keyId: 1,
		keyPair: { publicKey: signed.keyPair.publicKey, privateKey: otherSigned.keyPair.privateKey },
		signature: signed.signature
	}
	const store = new InMemorySignalStore()
	await store.saveIdentity(identity)
	await store.saveRegistrationId(1234)
	const wrapped = Object.create(store)
	let healedMint = false
	wrapped.loadSignedPreKey = async (keyId) => {
		if (keyId === undefined && !healedMint) return mismatched
		return store.loadSignedPreKey(keyId)
	}
	wrapped.saveSignedPreKey = async (record) => {
		healedMint = true
		return store.saveSignedPreKey(record)
	}

	const restored = new EngineSignalProvider(wrapped)
	const bundle = await restored.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, 2, 'the heal minted the next id')
	const again = await restored.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(again.signedPreKey.keyId, 3, 'rotation is not wedged after the heal')
})

test('HB-976 add. 2: bootstrap heals a signed pre-key whose keyId is outside the mintable range', async () => {
	const donor = new EngineSignalProvider()
	const identity = await donor.identityKeyPair()
	const signed = await donor.generateSignedPreKey(1)
	const outOfRange = { ...signed, keyId: MAX_KEY_ID + 1 }
	const store = new InMemorySignalStore()
	await store.saveIdentity(identity)
	await store.saveRegistrationId(1234)
	const wrapped = Object.create(store)
	let healedMint = false
	wrapped.loadSignedPreKey = async (keyId) => {
		if (keyId === undefined && !healedMint) return outOfRange
		return store.loadSignedPreKey(keyId)
	}
	wrapped.saveSignedPreKey = async (record) => {
		healedMint = true
		return store.saveSignedPreKey(record)
	}

	const restored = new EngineSignalProvider(wrapped)
	const bundle = await restored.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, 1, 'the heal minted from the enumeration floor, not the corrupt id')
})

test('HB-660 add. 9: adapter store-write failures classify as store-failed on encrypt and bundle paths', async () => {
	// storeSession write failure inside encrypt.
	const storeA = new InMemorySignalStore()
	const wrappedA = Object.create(storeA)
	const fault = { saveSession: false, savePin: false }
	wrappedA.saveSession = async (address, serialized) => {
		if (fault.saveSession) throw new Error('disk down')
		return storeA.saveSession(address, serialized)
	}

	const { a, b } = await pairedPeers(wrappedA)
	fault.saveSession = true
	await assert.rejects(() => a.encryptForPeer(B_ID, enc.encode('must not burn')), hasCode('signal/store-failed'))
	fault.saveSession = false
	const recovered = await a.encryptForPeer(B_ID, enc.encode('after recovery'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, recovered.kind, recovered.body)), 'after recovery')

	// Pin-commit write failure inside bundle processing.
	const storeC = new InMemorySignalStore()
	const wrappedC = Object.create(storeC)
	wrappedC.savePeerIdentity = async (identifier, identityKey) => {
		if (fault.savePin) throw new Error('disk down')
		return storeC.savePeerIdentity(identifier, identityKey)
	}

	const c = new EngineSignalProvider(wrappedC)
	const cBundle = await bundleFor(b, 900)
	fault.savePin = true
	await assert.rejects(() => c.processPeerBundle(B_ID, cBundle), hasCode('signal/store-failed'))
	fault.savePin = false
	await c.processPeerBundle(B_ID, await bundleFor(b, 1000))
})
