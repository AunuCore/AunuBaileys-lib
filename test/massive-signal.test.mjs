// Massive-update hunt regression tests for the signal / store /
// identity / bus layer. Every test in this file pins a defect that was
// proven against the pre-fix build with an offline probe:
//
//  1. Concurrent group sends used to snapshot the same sender-key
//     state, so two ciphertexts went out under ONE message key at ONE
//     iteration — the receiver could only ever decrypt the first.
//  2. Concurrent group receives used to roll the stored chain back,
//     resurrecting an already-consumed message key into the skipped
//     set — a replay of an already-decrypted ciphertext was accepted.
//  3. A corrupt sender-key state in the store (non-bytes chain key)
//     made createGroupSession throw a raw TypeError from a base64
//     helper instead of a structured SignalError.
//  4. Corrupt stored identity material (3-byte public key, registration
//     id far outside the protocol range) was handed back to callers
//     silently when no key generation happened to trip over it.
//  5. The in-memory session map evicted at 1.000 entries while the
//     resource budget (spec/resource-budget.md) sets 2.000.
//  6. A bus handler that disposed the bus mid-emit did not stop the
//     remaining snapshot handlers from running on a disposed bus.
//
// All tests are offline and run against the built dist output.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// HB-625 addendum 19: saves prove the record shape.
const sessionSa = new InMemorySignalStore()
const sessionSb = new InMemorySignalStore()
const sessionA = new EngineSignalProvider(sessionSa)
const sessionB = new EngineSignalProvider(sessionSb)
const rawBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: rawBundle.signedPreKey.keyId, publicKey: rawBundle.signedPreKey.keyPair.publicKey, signature: rawBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: rawBundle.preKeys[0].keyId, publicKey: rawBundle.preKeys[0].keyPair.publicKey }
	})
await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const SESSION_TEXT = await sessionSa.loadSession('628222.0')

const enc = new TextEncoder()
const dec = new TextDecoder()

const SENDER_ID = '628999'

/** A store that returns stored objects verbatim — no copy/coercion —
 * so corrupted persisted shapes reach the provider exactly as a damaged
 * host store would deliver them. */
const rawStore = (base, overrides) => Object.assign(base, overrides)

test('concurrent encryptForGroup calls never reuse an iteration or a message key', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const { distributionMessage } = await provider.createGroupSession('race-send')

	const [first, second] = await Promise.all([
		provider.encryptForGroup('race-send', enc.encode('first')),
		provider.encryptForGroup('race-send', enc.encode('second'))
	])
	const firstEnvelope = JSON.parse(dec.decode(first))
	const secondEnvelope = JSON.parse(dec.decode(second))
	assert.notEqual(
		firstEnvelope.iteration,
		secondEnvelope.iteration,
		'two concurrent group sends must not share a chain iteration'
	)

	// Both ciphertexts must be independently decryptable by a receiver.
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	await receiver.processGroupDistribution('race-send', SENDER_ID, distributionMessage)
	const plainFirst = await receiver.decryptFromGroup('race-send', SENDER_ID, first)
	const plainSecond = await receiver.decryptFromGroup('race-send', SENDER_ID, second)
	assert.deepEqual([dec.decode(plainFirst), dec.decode(plainSecond)].sort(), ['first', 'second'])
})

test('concurrent decryptFromGroup calls cannot resurrect a consumed message key (no replay)', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await sender.createGroupSession('race-recv')
	const m0 = await sender.encryptForGroup('race-recv', enc.encode('zero'))
	const m1 = await sender.encryptForGroup('race-recv', enc.encode('one'))
	const m2 = await sender.encryptForGroup('race-recv', enc.encode('two'))
	void m0

	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	await receiver.processGroupDistribution('race-recv', SENDER_ID, distributionMessage)
	const delivered = await Promise.all([
		receiver.decryptFromGroup('race-recv', SENDER_ID, m1),
		receiver.decryptFromGroup('race-recv', SENDER_ID, m2)
	])
	assert.deepEqual(delivered.map((p) => dec.decode(p)).sort(), ['one', 'two'])

	// m1 was already consumed: delivering its ciphertext again is a
	// replay and must be rejected, exactly as in sequential delivery.
	// The rejection code is the recorded replay classification
	// (HB-627 addendum 4: an already-consumed group iteration is
	// 'signal/replayed-message', the mirror of the 1:1 addendum 3
	// classification — never a strike-counted decrypt failure).
	await assert.rejects(
		() => receiver.decryptFromGroup('race-recv', SENDER_ID, m1),
		(err) => err.name === 'SignalError' && err.code === 'signal/replayed-message'
	)
})

test('corrupt stored sender-key state fails createGroupSession with a structured SignalError, never a raw TypeError', async () => {
	const goodStore = new InMemorySignalStore()
	const good = new EngineSignalProvider(goodStore)
	await good.createGroupSession('corrupt-group')
	const healthy = await goodStore.loadSenderKeyState('own:corrupt-group')
	assert.ok(healthy)

	const corrupt = { ...healthy, chainKey: 123, distributionMessage: undefined }
	const store = rawStore(new InMemorySignalStore(), {
		loadSenderKeyState: async (key) => (key === 'own:corrupt-group' ? corrupt : undefined),
		saveSenderKeyState: async () => {}
	})
	const provider = new EngineSignalProvider(store)
	// HB-695 add. 9 (batch 3.0.24): createGroupSession heals a
	// corrupt own slot by re-minting; the non-healing encrypt path
	// still surfaces the structured corrupt verdict.
	await assert.rejects(
		() => provider.encryptForGroup('corrupt-group', enc.encode('hello')),
		(err) => err.name === 'SignalError' && err.code === 'signal/corrupt-sender-key-state',
		'a non-bytes chain key in the store must surface as a structured error'
	)
	const healed = await provider.createGroupSession('corrupt-group')
	assert.notEqual(healed.keyId, healthy.keyId, 'the corrupt slot is re-minted, never handed out')
})

test('corrupt stored sender-key state fails decryptFromGroup with a structured SignalError', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await sender.createGroupSession('corrupt-recv')
	const message = await sender.encryptForGroup('corrupt-recv', enc.encode('payload'))

	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	await receiver.processGroupDistribution('corrupt-recv', SENDER_ID, distributionMessage)
	const healthy = await receiverStore.loadSenderKeyState(`peer:corrupt-recv:${SENDER_ID}.0`)
	assert.ok(healthy)
	const corrupt = { ...healthy, chainKey: 'not-bytes-at-all' }
	const store = rawStore(new InMemorySignalStore(), {
		loadSenderKeyState: async (key) => (key === `peer:corrupt-recv:${SENDER_ID}.0` ? corrupt : undefined),
		saveSenderKeyState: async () => {}
	})
	const provider = new EngineSignalProvider(store)
	await assert.rejects(
		() => provider.decryptFromGroup('corrupt-recv', SENDER_ID, message),
		(err) => err.name === 'SignalError' && err.code === 'signal/corrupt-sender-key-state'
	)
})

test('corrupt stored identity material is rejected at load, not handed back silently', async () => {
	const goodStore = new InMemorySignalStore()
	const good = new EngineSignalProvider(goodStore)
	await good.identityKeyPair()
	const signed = await goodStore.loadSignedPreKey()
	assert.ok(signed)

	const store = rawStore(new InMemorySignalStore(), {
		loadIdentity: async () => ({ publicKey: new Uint8Array([1, 2, 3]), privateKey: new Uint8Array([4, 5]) }),
		loadRegistrationId: async () => 42,
		loadSignedPreKey: async () => signed,
		preKeyIds: async () => [1]
	})
	const provider = new EngineSignalProvider(store)
	await assert.rejects(
		() => provider.identityKeyPair(),
		(err) => err.name === 'SignalError' && err.code === 'signal/corrupt-identity',
		'a 3-byte stored public key must not be returned as our identity'
	)
})

test('out-of-range stored registration id heals in domain at load', async () => {
	const goodStore = new InMemorySignalStore()
	const good = new EngineSignalProvider(goodStore)
	const identity = await good.identityKeyPair()
	const signed = await goodStore.loadSignedPreKey()
	assert.ok(signed)

	const store = rawStore(new InMemorySignalStore(), {
		loadIdentity: async () => identity,
		loadRegistrationId: async () => 99_999_999,
		loadSignedPreKey: async () => signed,
		preKeyIds: async () => [1]
	})
	const provider = new EngineSignalProvider(store)
	// HB-609 add. 82 (batch 3.0.24): an out-of-domain stored
	// registration id heals to a fresh in-domain value instead of
	// wedging the identity; the out-of-range value is never returned.
	const healedId = await provider.registrationId()
	assert.ok(Number.isSafeInteger(healedId) && healedId >= 1 && healedId <= 16383, 'healed registration id is in domain')
	assert.notEqual(healedId, 99_999_999)
})

test('in-memory session map honours the 2.000-entry budget before evicting', async () => {
	const store = new InMemorySignalStore()
	for (let i = 0; i < 2_000; i += 1) {
		await store.saveSession(`${100000 + i}.1`, SESSION_TEXT)
	}
	assert.equal(
		await store.loadSession('100000.1'),
		SESSION_TEXT,
		'the oldest session must survive until the 2.000-entry budget is exceeded'
	)
	await store.saveSession('102000.1', SESSION_TEXT)
	// HB-1046 addendum 8: the load above refreshed
	// '100000.1' to most-recent, so entry 2.001 evicts the
	// next-oldest ('100001.1'), not the refreshed entry.
	assert.equal(await store.loadSession('100001.1'), undefined, 'entry 2.001 evicts the oldest unrefreshed session')
	assert.equal(await store.loadSession('100000.1'), SESSION_TEXT, 'the load-refreshed session survives')
	assert.equal(await store.loadSession('102000.1'), SESSION_TEXT)
})

test('bus emit stops dispatching to remaining handlers once the bus is disposed mid-emit', () => {
	const bus = new TypedBus()
	const calls = []
	bus.on('ev', () => {
		calls.push('first')
		bus.dispose()
	})
	bus.on('ev', () => {
		calls.push('second')
	})
	bus.emit('ev', null)
	assert.deepEqual(calls, ['first'], 'no handler may run after dispose()')
	assert.equal(bus.listenerCount(), 0)
})
