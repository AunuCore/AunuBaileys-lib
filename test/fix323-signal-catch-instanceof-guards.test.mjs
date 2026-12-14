// fix323-signal-catch-instanceof-guards.test.mjs — Batch
// 3.0.23 regression tests (group E, signal):
// - HB-1004 add. 230: `instanceof` inside catch blocks on
//   the signal/memory-store surface threw a raw TypeError
//   when the caught host value was a revoked Proxy
//   (getPrototypeOf trap), replacing the structured verdict
//   the catch existed to produce. The classifications are
//   now guarded (try → false), so a revoked throw takes the
//   wrapping branch like any other host throw.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof Error && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const revokedValue = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

// A real array whose iterator throws the given value: the
// IsArray probe passes, the walk's catch is what classifies.
const arrayThrowingOnIterate = (thrown) => {
	const target = [1]
	return new Proxy(target, {
		get(t, prop, receiver) {
			if (prop === Symbol.iterator) {
				return () => ({
					next() {
						throw thrown
					}
				})
			}
			return Reflect.get(t, prop, receiver)
		}
	})
}

const genuineKeyPair = async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return bundle.preKeys[0].keyPair
}

const genuineSenderState = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, '628111', distributionMessage)
	const state = await receiverStore.loadSenderKeyState(`peer:${GROUP}:628111.1`)
	assert.ok(state)
	return state
}

test('HB-1004 add. 230: a revoked throw from a record getter answers structured invalid-record', async () => {
	const store = new InMemorySignalStore()
	const keyPair = await genuineKeyPair()
	const record = {
		keyId: 1,
		keyPair,
		get signature() {
			throw revokedValue()
		}
	}
	assert.equal(await codeOf(() => store.saveSignedPreKey(record)), 'signal/invalid-record')

	// Control: a plain Error throw takes the same verdict.
	const plain = {
		keyId: 1,
		keyPair,
		get signature() {
			throw new Error('getter went away')
		}
	}
	assert.equal(await codeOf(() => store.saveSignedPreKey(plain)), 'signal/invalid-record')
})

test('HB-1004 add. 230: revoked throws inside list walks answer structured invalid-record', async () => {
	const store = new InMemorySignalStore()
	const state = await genuineSenderState()
	const thrown = revokedValue()

	assert.equal(
		await codeOf(() =>
			store.saveSenderKeyState('k', { ...state, skippedMessageKeys: arrayThrowingOnIterate(thrown) })
		),
		'signal/invalid-record',
		'skippedMessageKeys walk'
	)
	assert.equal(
		await codeOf(() => store.saveRetiredSenderKeyIds('k', arrayThrowingOnIterate(thrown))),
		'signal/invalid-record',
		'retired ids walk'
	)
	assert.equal(
		await codeOf(() =>
			store.saveGroupSenderKeyHolders(GROUP, { keyId: 1, holders: arrayThrowingOnIterate(thrown) })
		),
		'signal/invalid-record',
		'holders walk'
	)
	assert.equal(
		await codeOf(() => store.saveSessionPruneTombstones('628111.1', arrayThrowingOnIterate(thrown))),
		'signal/invalid-record',
		'tombstones walk'
	)

	// Controls: plain Error throws take the same verdicts.
	assert.equal(
		await codeOf(() => store.saveRetiredSenderKeyIds('k', arrayThrowingOnIterate(new Error('walk broke')))),
		'signal/invalid-record'
	)
	await store.saveRetiredSenderKeyIds('k', [7])
	assert.deepEqual(await store.loadRetiredSenderKeyIds('k'), [7])
})

test('HB-1004 add. 230: a revoked high-water load failure answers structured prekey-failed', async () => {
	const base = new InMemorySignalStore()
	const wrap = (loadPreKeyHighWater) => ({
		loadIdentity: () => base.loadIdentity(),
		saveIdentity: (id) => base.saveIdentity(id),
		loadRegistrationId: () => base.loadRegistrationId(),
		saveRegistrationId: (id) => base.saveRegistrationId(id),
		loadPreKey: (id) => base.loadPreKey(id),
		savePreKey: (r) => base.savePreKey(r),
		removePreKey: (id) => base.removePreKey(id),
		preKeyIds: () => base.preKeyIds(),
		loadSignedPreKey: (id) => base.loadSignedPreKey(id),
		saveSignedPreKey: (r) => base.saveSignedPreKey(r),
		signedPreKeyIds: () => base.signedPreKeyIds(),
		loadPreKeyHighWater,
		savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
		loadSession: (a) => base.loadSession(a),
		saveSession: (a, s) => base.saveSession(a, s),
		removeSession: (a) => base.removeSession(a),
		sessionAddresses: () => base.sessionAddresses(),
		loadPeerIdentity: (i) => base.loadPeerIdentity(i),
		savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
		removePeerIdentity: (i) => base.removePeerIdentity(i),
		peerIdentityIds: () => base.peerIdentityIds(),
		loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
		saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
		loadSenderKeyState: (k) => base.loadSenderKeyState(k),
		saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
		loadGroupSenderKeyHolders: (g) => base.loadGroupSenderKeyHolders(g),
		saveGroupSenderKeyHolders: (g, h) => base.saveGroupSenderKeyHolders(g, h),
		loadSessionPruneTombstones: (a) => base.loadSessionPruneTombstones(a),
		saveSessionPruneTombstones: (a, t) => base.saveSessionPruneTombstones(a, t)
	})

	let failure
	const provider = new EngineSignalProvider(
		wrap(async () => {
			if (failure) throw failure
			return base.loadPreKeyHighWater()
		})
	)
	await provider.identityKeyPair()

	failure = revokedValue()
	assert.equal(
		await codeOf(() => provider.generatePreKeys(1, 1)),
		'signal/prekey-failed',
		'a revoked store throw keeps the structured prekey verdict'
	)

	failure = new Error('store went away')
	assert.equal(await codeOf(() => provider.generatePreKeys(1, 1)), 'signal/prekey-failed')
})
