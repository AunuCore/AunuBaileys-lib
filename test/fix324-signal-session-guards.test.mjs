// fix324-signal-session-guards.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-636 add. 37: a sending chain counter at the uint32
//   ceiling loaded cleanly; the next encrypt persisted
//   2^32, the save guard answered invalid-record, and the
//   rollback parked the record at the ceiling forever with
//   no corrupt-session verdict to trigger send-side
//   recovery. The ceiling is now corrupt-session at load
//   and save, and encrypt refuses one step earlier.
// - HB-636 add. 38: a record whose current receiving
//   chain (keyed by lastRemoteEphemeralKey) was absent
//   loaded cleanly and genuine messages failed
//   invalid-ciphertext, the silent-ack class.
// - HB-636 add. 39: a current receiving chain with
//   key=false loaded cleanly and genuine messages failed
//   decrypt-failed (a strike) instead of corrupt-session.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()
const MAX_WIRE = 4294967295

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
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

// A live A<->B session where A holds a current receiving
// chain for B, with A's stored record tamperable at load.
const livePair = async () => {
	const inner = new InMemorySignalStore()
	const tamper = { apply: undefined }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				const raw = await inner.loadSession(address)
				if (raw === undefined || tamper.apply === undefined) return raw
				return tamper.apply(raw)
			}
		})
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	return { inner, tamper, a, b }
}

const tamperRecord = (raw, mutate) => {
	const record = JSON.parse(raw)
	const entry = Object.values(record._sessions)[0]
	mutate(entry)
	return JSON.stringify(record)
}

test('HB-636 add. 37: a sending counter at the wire ceiling is corrupt-session, not invalid-record', async () => {
	const { inner, tamper, a } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.0`)

	for (const counter of [MAX_WIRE, MAX_WIRE - 1]) {
		tamper.apply = (raw) =>
			tamperRecord(raw, (entry) => {
				const sending = Object.values(entry._chains).find((chain) => chain.chainType === 1)
				sending.chainKey.counter = counter
			})
		assert.equal(
			await codeOf(() => a.encryptForPeer(B_PEER, enc.encode('ceiling'))),
			'signal/corrupt-session',
			`sending counter ${counter} takes the corrupt-session verdict`
		)
	}
	tamper.apply = undefined

	// The save guard mirrors the ceiling: a record at MAX
	// is refused at save instead of overwriting the slot.
	const atCeiling = tamperRecord(genuine, (entry) => {
		const sending = Object.values(entry._chains).find((chain) => chain.chainType === 1)
		sending.chainKey.counter = MAX_WIRE
	})
	const store = new InMemorySignalStore()
	await store.saveSession(`${B_PEER}.0`, genuine)
	assert.equal(await codeOf(() => store.saveSession(`${B_PEER}.0`, atCeiling)), 'signal/invalid-record')
	assert.equal(await store.loadSession(`${B_PEER}.0`), genuine)

	// Control: the untampered session still encrypts.
	const ok = await a.encryptForPeer(B_PEER, enc.encode('still-ok'))
	assert.ok(ok.body.length > 0)
})

test('HB-636 add. 38: an absent current receiving chain is corrupt-session at load and save', async () => {
	const { inner, tamper, a, b } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.0`)
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))

	tamper.apply = (raw) =>
		tamperRecord(raw, (entry) => {
			delete entry._chains[entry.currentRatchet.lastRemoteEphemeralKey]
		})
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, next.kind, next.body)), 'signal/corrupt-session')
	tamper.apply = undefined
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')

	const absent = tamperRecord(genuine, (entry) => {
		delete entry._chains[entry.currentRatchet.lastRemoteEphemeralKey]
	})
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveSession(`${B_PEER}.0`, absent)), 'signal/invalid-record')
})

test('HB-636 add. 39: a current receiving chain without key material is corrupt-session', async () => {
	const { inner, tamper, a, b } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.0`)
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))

	tamper.apply = (raw) =>
		tamperRecord(raw, (entry) => {
			entry._chains[entry.currentRatchet.lastRemoteEphemeralKey].chainKey.key = false
		})
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, next.kind, next.body)), 'signal/corrupt-session')
	tamper.apply = undefined
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')

	const materialless = tamperRecord(genuine, (entry) => {
		entry._chains[entry.currentRatchet.lastRemoteEphemeralKey].chainKey.key = false
	})
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveSession(`${B_PEER}.0`, materialless)), 'signal/invalid-record')
})
