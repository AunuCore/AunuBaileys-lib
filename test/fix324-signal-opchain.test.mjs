// fix324-signal-opchain.test.mjs — Batch 3.0.24 regression
// tests (group E, signal):
// - HB-1059: the per-key operation chains had no depth cap
//   and the operation timeout bounded only the caller's
//   wait — an operation still queued when its timeout fired
//   ran later as a zombie, consuming a message key its
//   caller had already given up on, so the redelivery
//   answered replayed-message. Queued operations now carry
//   a start deadline (expired ones never run) and each
//   chain caps its depth with a structured lock-timeout.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-1059: a queued decrypt whose wait expires never runs as a zombie', async () => {
	const inner = new InMemorySignalStore()
	const gate = { slow: false }
	const gatedStore = wrapStore(inner, {
		loadSession: async (address) => {
			if (gate.slow) await sleep(300)
			return inner.loadSession(address)
		}
	})
	// Setup runs on the default-timeout provider so suite
	// load cannot expire its waits; the gated provider
	// (100ms waits) shares the store and runs only the
	// queued pair.
	const a = new EngineSignalProvider(gatedStore)
	const gated = new EngineSignalProvider(gatedStore, { operationTimeoutMs: 100 })
	const b = new EngineSignalProvider(new InMemorySignalStore())

	await a.processPeerBundle('628222', await bundleOf(b))
	const first = await a.encryptForPeer('628222', enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer('628111', enc.encode('reply'))

	// Arm the slow store: the blocker encrypt starts at once
	// and runs long; the decrypt queues behind it and its
	// 100ms wait expires while still queued.
	gate.slow = true
	const blocker = gated.encryptForPeer('628222', enc.encode('blocker')).catch((err) => err)
	const queued = gated.decryptFromPeer('628222', reply.kind, reply.body)
	assert.equal(await codeOf(() => queued), 'signal/lock-timeout')
	await blocker
	// Give any zombie execution its chance to land.
	gate.slow = false
	await sleep(600)

	// Pre-fix the zombie decrypt consumed the message key
	// and this redelivery answered replayed-message.
	assert.equal(dec.decode(await a.decryptFromPeer('628222', reply.kind, reply.body)), 'reply')
})

test('HB-1059: a chain past its depth cap refuses new operations with lock-timeout', async () => {
	const inner = new InMemorySignalStore()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const gateState = { held: false }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				if (gateState.held) await gate
				return inner.loadSession(address)
			}
		}),
		{ operationTimeoutMs: 10_000 }
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleOf(b))

	gateState.held = true
	const outcomes = []
	const pending = []
	for (let index = 0; index < 80; index += 1) {
		pending.push(
			a.encryptForPeer('628222', enc.encode(`m${index}`)).then(
				() => outcomes.push('ok'),
				(err) => outcomes.push(err instanceof SignalError ? err.code : `RAW:${String(err)}`)
			)
		)
	}
	// Refusals for the over-cap operations land without the
	// gate ever opening; queued operations stay pending.
	await sleep(300)
	const refusedEarly = outcomes.filter((code) => code === 'signal/lock-timeout').length
	assert.ok(refusedEarly >= 80 - 64, `expected at least 16 early lock-timeout refusals, got ${refusedEarly}`)

	release()
	await Promise.all(pending)
	const ok = outcomes.filter((code) => code === 'ok').length
	assert.ok(ok <= 64, `expected at most 64 executed operations, got ${ok}`)
	assert.equal(outcomes.length, 80)
})
