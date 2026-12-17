// fix315-l-signal.test.mjs — 3.0.15 regression tests (heartbeat
// run-2563, signal focus):
// - HB-625 add. 10: both SignalStore save boundaries accepted
//   out-of-range ids and non-prefixed public keys the provider
//   then refused on every load.
// - HB-636 add. 16: an empty session record {_sessions:{}}
//   slipped past the shape guard; encrypt failed generically.
// - HB-905 add. 1: peerSessionInfo returned an out-of-range
//   registrationId and a non-key baseKey.
// Fully offline: in-memory stores only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const pub = (prefix = 0x05) => {
	const bytes = new Uint8Array(33)
	bytes[0] = prefix
	bytes.fill(7, 1)
	return bytes
}
const bytes = (length, value = 3) => new Uint8Array(length).fill(value)
const hasCode = (code) => (err) => err && err.code === code

test('HB-625 add. 10: save boundaries refuse out-of-range ids and bad public-key prefixes', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const healthy = await provider.createGroupSession('g1')
	assert.ok(healthy.keyId >= 0 && healthy.keyId <= 0xffffffff, 'C1 healthy group keyId in range')
	const state = await store.loadSenderKeyState('own:g1')

	// T1a: sender keyId past the u32 wire field.
	await assert.rejects(store.saveSenderKeyState('own:g1', { ...state, keyId: 0x100000000 }), hasCode('signal/invalid-record'))
	// The healthy slot survives: encrypt and re-create still work.
	await provider.encryptForGroup('g1', new Uint8Array([1]))
	await provider.createGroupSession('g1')
	// T1d: iteration past MAX_KEY_ID, and duplicate skipped entries.
	const badIteration = {
		keyId: 5,
		iteration: 0x80000000,
		chainKey: bytes(32),
		signingPublicKey: pub(),
		skippedMessageKeys: [
			{ iteration: 9, messageKey: bytes(32) },
			{ iteration: 9, messageKey: bytes(32) }
		]
	}
	await assert.rejects(store.saveSenderKeyState('peer:g2:peer.1', badIteration), hasCode('signal/invalid-record'))
	await assert.rejects(
		store.saveSenderKeyState('peer:g2:peer.1', { ...badIteration, iteration: 10 }),
		hasCode('signal/invalid-record'),
		'duplicate skipped iterations alone are refused'
	)
	// T1e/T1m: pre-key and signed pre-key id 0.
	await assert.rejects(
		store.saveSignedPreKey({ keyId: 0, keyPair: { publicKey: pub(), privateKey: bytes(32) }, signature: bytes(64) }),
		hasCode('signal/invalid-record')
	)
	await assert.rejects(
		store.savePreKey({ keyId: 0, keyPair: { publicKey: pub(), privateKey: bytes(32) } }),
		hasCode('signal/invalid-record')
	)
	// T1f: registrationId past the 14-bit domain.
	await assert.rejects(store.saveRegistrationId(16384), hasCode('signal/invalid-record'))
	// T1g/T1h: public keys without the 0x05 prefix.
	await assert.rejects(store.saveIdentity({ publicKey: pub(0x06), privateKey: bytes(32) }), hasCode('signal/invalid-record'))
	await assert.rejects(store.savePeerIdentity('peer.1', pub(0x06)), hasCode('signal/invalid-record'))
	// T1l: retired sender-key id past u32.
	await assert.rejects(store.saveRetiredSenderKeyIds('peer:g2:peer.1', [0x100000000]), hasCode('signal/invalid-record'))
	// C1b: the pre-existing exact-length refusal still fires.
	await assert.rejects(store.saveSenderKeyState('own:g9', { ...state, chainKey: bytes(1) }), hasCode('signal/invalid-record'))
	// T1i: a fresh provider still bootstraps — nothing corrupt landed.
	const fresh = new EngineSignalProvider(store)
	await fresh.identityKeyPair()

	// Adapter mirror (T1j/T1k).
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore
	await assert.rejects(
		adapter.saveSenderKeyState('own:g1', {
			keyId: 0x100000000,
			iteration: 0,
			chainKey: bytes(32),
			signingPublicKey: pub(0x06),
			skippedMessageKeys: []
		}),
		(err) => err && err.code.startsWith('auth-state/')
	)
	await assert.rejects(adapter.saveRegistrationId(16384), hasCode('auth-state/invalid-id'))
	await assert.rejects(adapter.savePeerIdentity('peer.1', pub(0x06)), hasCode('auth-state/invalid-record'))
	await assert.rejects(
		adapter.savePreKey({ keyId: 0, keyPair: { publicKey: pub(), privateKey: bytes(32) } }),
		(err) => err && err.code.startsWith('auth-state/')
	)
	await assert.rejects(adapter.saveRetiredSenderKeyIds('peer:g2:peer.1', [0x100000000]), hasCode('auth-state/invalid-id'))
})

test('HB-636 add. 16: an empty session record is corrupt-session, not a generic encrypt failure', async () => {
	const store = new InMemorySignalStore()
	// HB-625 addendum 19: saveSession refuses the empty record,
	// so the corrupt load shape is injected at the store port.
	let injected
	const injectedStore = new Proxy(store, {
		get(target, prop) {
			if (prop === 'loadSession') return async () => injected
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const provider = new EngineSignalProvider(injectedStore)
	await provider.identityKeyPair()
	// C2: no record at all is the named no-session verdict
	// (HB-636 addendum 44 supersedes the generic failure).
	await assert.rejects(provider.encryptForPeer('peer', new Uint8Array([1])), hasCode('signal/no-session'))
	injected = JSON.stringify({ _sessions: {} })
	// T2: the empty record is named corrupt at load.
	await assert.rejects(provider.encryptForPeer('peer', new Uint8Array([1])), hasCode('signal/corrupt-session'))
})

test('HB-905 add. 1: peerSessionInfo answers undefined for out-of-shape registrationId/baseKey', async () => {
	const store = new InMemorySignalStore()
	// HB-625 addendum 19: saveSession refuses these deep
	// shapes, so each record is injected at the store port.
	let injected
	const injectedStore = new Proxy(store, {
		get(target, prop) {
			if (prop === 'loadSession') return async () => injected
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const provider = new EngineSignalProvider(injectedStore)
	// T3: registrationId out of range and an empty baseKey.
	injected = JSON.stringify({ _sessions: { '': { registrationId: 999999999, indexInfo: { closed: -1, used: 5 } } } })
	assert.equal(await provider.peerSessionInfo('peer'), undefined)
	// A baseKey that is not a prefixed public key, in-range id.
	const badKey = Buffer.from(pub(0x06)).toString('base64')
	injected = JSON.stringify({ _sessions: { [badKey]: { registrationId: 42, indexInfo: { closed: -1, used: 5, baseKey: badKey } } } })
	assert.equal(await provider.peerSessionInfo('peer'), undefined)
	// C3: wrong-typed registrationId stays undefined. Batch
	// 3.0.27 (HB-636 add.54): peerSessionInfo is gated by the
	// load domain, so a record with no ratchet/chains — a
	// corrupt-session at load — stays silent too; only a
	// record the loader accepts speaks for the peer.
	injected = JSON.stringify({ _sessions: { AAAA: { registrationId: 'x', indexInfo: { closed: -1 } } } })
	assert.equal(await provider.peerSessionInfo('peer'), undefined)
	const goodKey = Buffer.from(pub()).toString('base64')
	injected = JSON.stringify({ _sessions: { [goodKey]: { registrationId: 42, indexInfo: { closed: -1, used: 5, baseKey: goodKey } } } })
	assert.equal(await provider.peerSessionInfo('peer'), undefined)
})
