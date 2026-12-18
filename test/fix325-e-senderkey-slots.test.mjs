// fix325-e-senderkey-slots.test.mjs — Batch 3.0.25
// regression tests (group E, signal):
// - HB-695 add. 11 (item 63): the promotion heal left a
//   stale same-chain copy in the fallback slot; after a
//   second CURRENT corruption the consumed message
//   decrypted again through it.
// - HB-695 add. 12 (item 64): a shape-corrupt retired-id
//   slot threw corrupt-sender-key-state on every
//   distribution, wedging the group like a corrupt CURRENT.
// - HB-695 add. 14 (item 158): a rotation demotion
//   overwrote the fallback chain and retired its id only
//   after the CURRENT save; a CURRENT-save failure left
//   the overwritten chain decryptable.
// - HB-1044 add. 12 (item 104): a corrupt group-holders
//   slot threw on every encrypt-for-group, wedging the
//   group forever.
// - HB-627 add. 18 (item 214): a sender-key state whose
//   eviction watermark covers a retained skipped key was
//   accepted, and the consumed key resurrected.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const SENDER = '628111'
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const wrapStore = (inner, overrides = {}) => ({
	loadIdentity: () => inner.loadIdentity(),
	saveIdentity: (v) => inner.saveIdentity(v),
	loadRegistrationId: () => inner.loadRegistrationId(),
	saveRegistrationId: (v) => inner.saveRegistrationId(v),
	loadPreKey: (id) => inner.loadPreKey(id),
	savePreKey: (r) => inner.savePreKey(r),
	removePreKey: (id) => inner.removePreKey(id),
	preKeyIds: () => inner.preKeyIds(),
	loadSignedPreKey: (id) => inner.loadSignedPreKey(id),
	saveSignedPreKey: (r) => inner.saveSignedPreKey(r),
	signedPreKeyIds: () => inner.signedPreKeyIds(),
	loadSession: (a) => inner.loadSession(a),
	saveSession: (a, s) => inner.saveSession(a, s),
	sessionAddresses: () => inner.sessionAddresses(),
	peerIdentityIds: () => inner.peerIdentityIds(),
	loadPeerIdentity: (id) => inner.loadPeerIdentity(id),
	savePeerIdentity: (id, k) => inner.savePeerIdentity(id, k),
	removeSession: (a) => inner.removeSession(a),
	removePeerIdentity: (id) => inner.removePeerIdentity(id),
	loadPreKeyHighWater: () => inner.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => inner.savePreKeyHighWater(m),
	loadSenderKeyState: (k) => inner.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => inner.saveSenderKeyState(k, s),
	senderKeyStateKeys: () => inner.senderKeyStateKeys(),
	loadRetiredSenderKeyIds: (k) => inner.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => inner.saveRetiredSenderKeyIds(k, ids),
	loadGroupSenderKeyHolders: (g) => inner.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => inner.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => inner.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => inner.saveSessionPruneTombstones(a, t),
	...overrides
})

// A receiver whose CURRENT peer slot reads back corrupt
// while armed; the durable slot underneath stays healthy.
const corruptibleReceiver = () => {
	const inner = new InMemorySignalStore()
	const corrupt = { current: false }
	const store = wrapStore(inner, {
		loadSenderKeyState: async (key) => {
			const state = await inner.loadSenderKeyState(key)
			if (state === undefined) return state
			if (corrupt.current && key.startsWith('peer:') && !key.includes(':previous:')) {
				return { ...state, chainKey: new Uint8Array(16) }
			}
			return state
		}
	})
	return { inner, corrupt, provider: new EngineSignalProvider(store) }
}

test('HB-695 add. 11: promoted chain traffic stays consumed when CURRENT corrupts again', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { corrupt, provider: receiver } = corruptibleReceiver()

	// Install A, then B (A demotes to the fallback slot,
	// still at iteration 0).
	const distA = await sender.createGroupSession(GROUP)
	const m0 = await sender.encryptForGroup(GROUP, enc.encode('m0'))
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	const distB = await sender.rotateGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)

	// CURRENT corrupts; the delayed A distribution promotes
	// A back to CURRENT.
	corrupt.current = true
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	corrupt.current = false

	// m0 decrypts through the promoted CURRENT.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, m0)), 'm0')

	// Corrupt CURRENT a second time: the replay of m0 must
	// not decrypt through a stale fallback copy of the A
	// chain. Pre-fix: decrypted 'm0' a second time.
	corrupt.current = true
	assert.equal(
		await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, m0)),
		'signal/replayed-message'
	)
})

test('HB-695 add. 12: a shape-corrupt retired-id slot heals on the next distribution instead of wedging the group', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const inner = new InMemorySignalStore()
	const corrupt = { retired: true }
	const failures = []
	const store = wrapStore(inner, {
		loadRetiredSenderKeyIds: async (key) => {
			if (corrupt.retired) return [42, 'not-an-id']
			return inner.loadRetiredSenderKeyIds(key)
		}
	})
	const receiver = new EngineSignalProvider(store, { onStoreFailure: (err) => failures.push(err.code) })

	const distA = await sender.createGroupSession(GROUP)
	// Pre-fix: signal/corrupt-sender-key-state.
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')
	assert.ok(failures.includes('signal/corrupt-sender-key-state'), 'the corruption is surfaced on the host seam')

	// The slot is overwritten once a state save lands: the
	// durable retired list now reads back clean.
	corrupt.retired = false
	const keys = await inner.senderKeyStateKeys()
	const peerKey = keys.find((key) => key.startsWith('peer:'))
	assert.ok(peerKey !== undefined)
	assert.deepEqual(await inner.loadRetiredSenderKeyIds(peerKey), [42], 'HB-695 add. 17: the heal salvages the valid retired id and drops the corrupt entry')

	// A rotation still retires the replaced id afterwards.
	const distB = await sender.rotateGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)),
		'signal/distribution-stale'
	)
})

test('HB-695 add. 14: a rotation whose CURRENT save fails still retires the overwritten fallback chain', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const inner = new InMemorySignalStore()
	const fail = { currentSave: false }
	const store = wrapStore(inner, {
		saveSenderKeyState: async (key, state) => {
			if (fail.currentSave && key.startsWith('peer:') && !key.includes(':previous:')) {
				throw new Error('durable write refused')
			}
			return inner.saveSenderKeyState(key, state)
		}
	})
	const receiver = new EngineSignalProvider(store)

	const distA = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')
	const distB = await sender.rotateGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')
	// CURRENT=B, fallback=A.

	// Rotate to C with the CURRENT save failing: the demotion
	// of B overwrites A in the fallback slot.
	const distC = await sender.rotateGroupSession(GROUP)
	fail.currentSave = true
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, SENDER, distC.distributionMessage)),
		'signal/store-failed'
	)
	fail.currentSave = false

	// A's distribution must now be stale backlog, not a
	// promotion candidate: its id was retired the moment
	// the demotion overwrote it. Pre-fix: the promotion arm
	// re-installed A as CURRENT.
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)),
		'signal/distribution-stale'
	)
	// And the C distribution still lands cleanly.
	await receiver.processGroupDistribution(GROUP, SENDER, distC.distributionMessage)
	const c0 = await sender.encryptForGroup(GROUP, enc.encode('c0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, c0)), 'c0')
})

test('HB-1044 add. 12: a corrupt group-holders slot rotates the own chain instead of wedging encrypt', async () => {
	const inner = new InMemorySignalStore()
	const corrupt = { holders: false }
	const failures = []
	const store = wrapStore(inner, {
		loadGroupSenderKeyHolders: async (group) => {
			if (corrupt.holders) return { keyId: 'not-a-number', holders: 'not-a-list' }
			return inner.loadGroupSenderKeyHolders(group)
		}
	})
	const sender = new EngineSignalProvider(store, { onStoreFailure: (err) => failures.push(err.code) })
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	const distA = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')

	// A fresh provider life (empty holders cache) meets the
	// corrupt slot on its first holders load — the call the
	// messaging layer makes before every group send.
	corrupt.holders = true
	const restarted = new EngineSignalProvider(store, { onStoreFailure: (err) => failures.push(err.code) })
	// Pre-fix: signal/corrupt-sender-key-state, wedging
	// every group send.
	const healed = await restarted.loadGroupSenderKeyHolders(GROUP)
	assert.ok(healed !== undefined && healed.keyId !== distA.keyId, 'the heal rotated the own chain')
	assert.deepEqual(healed.holders, [])
	assert.ok(failures.includes('signal/corrupt-sender-key-state'), 'the corruption is surfaced on the host seam')
	// The heal rotated the chain: the envelope names a new
	// keyId, so the receiver needs the fresh distribution
	// before it can read again.
	const distB = await restarted.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	const b0 = await restarted.encryptForGroup(GROUP, enc.encode('b0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')
	const afterHeal = await restarted.encryptForGroup(GROUP, enc.encode('after-heal'))
	void afterHeal

	// The durable holders slot was overwritten with a valid
	// baseline naming the rotated chain.
	corrupt.holders = false
	const holders = await inner.loadGroupSenderKeyHolders(GROUP)
	assert.ok(holders !== undefined && Number.isInteger(holders.keyId))
})

test('HB-627 add. 18: a sender-key state whose watermark covers a retained skipped key is refused', async () => {
	const store = new InMemorySignalStore()
	const signing = new Uint8Array(33)
	signing[0] = 0x05
	signing[1] = 9
	const state = {
		keyId: 4242,
		chainKey: new Uint8Array(32).fill(1),
		iteration: 60,
		skippedMessageKeys: [{ iteration: 30, messageKey: new Uint8Array(32).fill(2) }],
		skippedEvictedThrough: 50,
		signingPublicKey: signing
	}
	// Pre-fix: accepted; the iteration-30 key resurrected.
	assert.equal(await codeOf(() => store.saveSenderKeyState('peer:x', state)), 'signal/invalid-record')
	// Control: a watermark below the oldest retained key is
	// the consistent shape.
	await store.saveSenderKeyState('peer:x', { ...state, skippedEvictedThrough: 29 })

	// Load boundary: a host store returning the covered
	// shape answers corrupt-sender-key-state for traffic
	// naming that chain.
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const inner = new InMemorySignalStore()
	const tamper = { cover: false }
	const receiverStore = wrapStore(inner, {
		loadSenderKeyState: async (key) => {
			const loaded = await inner.loadSenderKeyState(key)
			if (loaded === undefined || !tamper.cover) return loaded
			return {
				...loaded,
				iteration: 60,
				skippedMessageKeys: [{ iteration: 30, messageKey: new Uint8Array(32).fill(2) }],
				skippedEvictedThrough: 50
			}
		}
	})
	const receiver = new EngineSignalProvider(receiverStore)
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, dist.distributionMessage)
	const g0 = await sender.encryptForGroup(GROUP, enc.encode('g0'))
	tamper.cover = true
	assert.equal(
		await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, g0)),
		'signal/corrupt-sender-key-state'
	)
	tamper.cover = false
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, g0)), 'g0')
})
