// Follow-up regression tests for the 3.0.2 batch:
// HB-625 addendum 2 (the addendum-1 save-boundary guard never reached
// six more InMemorySignalStore boundaries, while the auth-state KV
// adapter rejects all of them: a string/fractional pre-key
// high-water mark was stored verbatim and later re-seeded the engine
// into minting with a string-concatenated startId; pre-key, signed
// pre-key and sender-key ids/iterations were never validated; and
// saveSession / savePeerIdentity accepted empty addresses, keying
// records under '' where no real peer would ever match them).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b))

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

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

// Public keys are the 33-byte prefixed form: the store's exact-length
// save guard (HB-625 addendum 7) rejects the raw 32-byte form, so the
// valid-record controls below must carry prefixed keys or they fail
// for the wrong reason and never reach the id validation under test.
// HB-625 addendum 19: saves prove pair consistency, so the
// valid-record controls carry a genuine pair.
const genuinePair = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const preKey = (keyId) => ({
	keyId,
	keyPair: genuinePair
})

const signedPreKey = (keyId) => ({
	...preKey(keyId),
	signature: bytes(64, 3)
})

const senderKeyState = (overrides = {}) => ({
	keyId: 7,
	iteration: 0,
	chainKey: bytes(32, 4),
	signingPublicKey: bytes(33, 5),
	skippedMessageKeys: [],
	...overrides
})

test('HB-625 add.2: InMemorySignalStore rejects a non-integer high-water mark instead of storing it', async () => {
	const store = new InMemorySignalStore()
	const code = 'signal/invalid-record'

	await rejectsWithCode(store.savePreKeyHighWater('200'), code)
	await rejectsWithCode(store.savePreKeyHighWater(35.5), code)
	await rejectsWithCode(store.savePreKeyHighWater(-1), code)
	await rejectsWithCode(store.savePreKeyHighWater(Number.NaN), code)

	assert.equal(await store.loadPreKeyHighWater(), undefined, 'no malformed mark was persisted')

	await store.savePreKeyHighWater(300)
	assert.equal(await store.loadPreKeyHighWater(), 300, 'a valid mark still saves')

	// Monotonicity survives the new guard: a stale writer still
	// never moves the mark backwards.
	await store.savePreKeyHighWater(250)
	assert.equal(await store.loadPreKeyHighWater(), 300, 'the mark was not moved backwards')
})

test('HB-625 add.2: the engine still mints from a repaired high-water mark after rejected saves', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()

	await rejectsWithCode(store.savePreKeyHighWater('200'), 'signal/invalid-record')
	await store.savePreKeyHighWater(300)

	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 2 })
	assert.deepEqual(
		bundle.preKeys.map((record) => record.keyId),
		[301, 302],
		'the bundle mints one-time pre-keys from the repaired mark'
	)
})

test('HB-625 add.2: InMemorySignalStore rejects non-integer pre-key and signed pre-key ids', async () => {
	const store = new InMemorySignalStore()
	const code = 'signal/invalid-record'

	await rejectsWithCode(store.savePreKey(preKey('x')), code)
	await rejectsWithCode(store.savePreKey(preKey(-1)), code)
	await rejectsWithCode(store.savePreKey(preKey(2.5)), code)
	await rejectsWithCode(store.saveSignedPreKey(signedPreKey(1.5)), code)
	await rejectsWithCode(store.saveSignedPreKey(signedPreKey('9')), code)

	assert.deepEqual(await store.preKeyIds(), [], 'no malformed pre-key was persisted')

	await store.savePreKey(preKey(5))
	const loaded = await store.loadPreKey(5)
	assert.equal(loaded.keyId, 5, 'a valid pre-key still saves and loads')
	assert.ok(sameBytes(loaded.keyPair.publicKey, genuinePair.publicKey), 'the stored public key survived')

	await store.saveSignedPreKey(signedPreKey(9))
	const signed = await store.loadSignedPreKey(9)
	assert.equal(signed.keyId, 9, 'a valid signed pre-key still saves and loads')
})

test('HB-625 add.2: InMemorySignalStore rejects non-integer sender-key ids and iterations', async () => {
	const store = new InMemorySignalStore()
	const code = 'signal/invalid-record'
	const key = 'group@g.us.1'

	await rejectsWithCode(store.saveSenderKeyState(key, senderKeyState({ keyId: -1 })), code)
	await rejectsWithCode(store.saveSenderKeyState(key, senderKeyState({ keyId: '7' })), code)
	await rejectsWithCode(store.saveSenderKeyState(key, senderKeyState({ iteration: Number.NaN })), code)
	await rejectsWithCode(store.saveSenderKeyState(key, senderKeyState({ iteration: 0.5 })), code)
	await rejectsWithCode(
		store.saveSenderKeyState(key, senderKeyState({ skippedMessageKeys: [{ iteration: 'x', messageKey: bytes(32, 6) }] })),
		code
	)

	assert.equal(await store.loadSenderKeyState(key), undefined, 'no malformed sender-key state was persisted')

	await store.saveSenderKeyState(key, senderKeyState())
	const loaded = await store.loadSenderKeyState(key)
	assert.equal(loaded.keyId, 7, 'a valid sender-key state still saves and loads')
	assert.equal(loaded.iteration, 0, 'the stored iteration survived')
})

test('HB-625 add.2: InMemorySignalStore rejects empty session addresses and peer identifiers', async () => {
	const store = new InMemorySignalStore()
	const code = 'signal/invalid-record'

	await rejectsWithCode(store.saveSession('', '{"v":1}'), code)
	await rejectsWithCode(store.saveSession(42, '{"v":1}'), code)
	await rejectsWithCode(store.savePeerIdentity('', bytes(33, 5)), code)
	await rejectsWithCode(store.savePeerIdentity(42, bytes(33, 5)), code)

	// Loads of an empty key refuse structured too (the
	// entry-key domain binds reads and writes alike).
	await rejectsWithCode(store.loadSession(''), code)
	await rejectsWithCode(store.loadPeerIdentity(''), code)

	// HB-625 addendum 19: the save guard proves the record
	// shape, so the control carries a genuine session.
	const sessionText = await genuineSessionText()
	await store.saveSession('peer@s.whatsapp.net', sessionText)
	assert.equal(await store.loadSession('peer@s.whatsapp.net'), sessionText, 'a valid session still saves and loads')

	await store.savePeerIdentity('peer@s.whatsapp.net', bytes(33, 5))
	assert.ok(sameBytes(await store.loadPeerIdentity('peer@s.whatsapp.net'), bytes(33, 5)), 'a valid peer identity still saves and loads')
})
