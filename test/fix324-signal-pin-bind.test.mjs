// fix324-signal-pin-bind.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-800 add. 4: the load-time pin binding compared pin
//   bytes verbatim, so a malformed TOFU pin (32 bytes, a
//   string) was diagnosed corrupt-session — the session
//   slot blamed for pin-slot corruption — while the trust
//   check's corrupt-peer-identity verdict never got to
//   run. The binding now validates the pin shape first.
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

test('HB-800 add. 4: a malformed pin is corrupt-peer-identity at session load, not corrupt-session', async () => {
	const inner = new InMemorySignalStore()
	const pinOverride = { value: undefined }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadPeerIdentity: async (id) => (pinOverride.value !== undefined ? pinOverride.value : inner.loadPeerIdentity(id))
		})
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleOf(b))
	const seed = await a.encryptForPeer('628222', enc.encode('seed'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', seed.kind, seed.body)), 'seed')

	for (const [label, pin] of [
		['32-byte pin', new Uint8Array(32).fill(3)],
		['string pin', 'not-a-key'],
		['small-order pin', (() => {
			const bytes = new Uint8Array(33)
			bytes[0] = 0x05
			bytes[1] = 0x01
			return bytes
		})()]
	]) {
		pinOverride.value = pin
		assert.equal(
			await codeOf(() => a.encryptForPeer('628222', enc.encode('x'))),
			'signal/corrupt-peer-identity',
			label
		)
	}

	// Control: a well-formed pin naming a different key is
	// still the bind mismatch — corrupt-session.
	const other = new EngineSignalProvider(new InMemorySignalStore())
	pinOverride.value = (await other.identityKeyPair()).publicKey
	assert.equal(await codeOf(() => a.encryptForPeer('628222', enc.encode('x'))), 'signal/corrupt-session')

	pinOverride.value = undefined
	const ok = await a.encryptForPeer('628222', enc.encode('ok'))
	assert.equal(dec.decode(await b.decryptFromPeer('628111', ok.kind, ok.body)), 'ok')
})
