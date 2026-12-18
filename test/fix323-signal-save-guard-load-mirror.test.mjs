// fix323-signal-save-guard-load-mirror.test.mjs — Batch
// 3.0.23 regression tests (group E, signal):
// - HB-636 add. 33: the session save guard drifted from the
//   load guard it claims to mirror — registrationId 0 (the
//   load domain is [1, 0x3fff]) and a skipped-key slot AT
//   the chain counter (the load bound is strict) were
//   accepted at save and refused at every load, overwriting
//   a healthy session with a record that only ever answered
//   corrupt-session. Both checks now mirror the load guard
//   in the shared save-boundary guard, so both bundled
//   stores refuse them.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof Error && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle(B_PEER, {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer(B_PEER, enc.encode('seed'))
	return sa.loadSession(`${B_PEER}.0`)
}

const withRegistrationId = (genuine, registrationId) => {
	const record = JSON.parse(genuine)
	Object.values(record._sessions)[0].registrationId = registrationId
	return JSON.stringify(record)
}

const withSlotAtCounter = (genuine, slot) => {
	const record = JSON.parse(genuine)
	const entry = Object.values(record._sessions)[0]
	const chain = Object.values(entry._chains).find((c) => c.chainType === 2) ?? Object.values(entry._chains)[0]
	chain.chainKey.counter = 5
	chain.messageKeys = { [String(slot)]: Buffer.alloc(32, 7).toString('base64') }
	return JSON.stringify(record)
}

test('HB-636 add. 33: registrationId 0 and a slot at the counter are refused at save by both stores', async () => {
	const genuine = await genuineSessionText()
	assert.ok(genuine)
	const memory = new InMemorySignalStore()
	await memory.saveSession(`${B_PEER}.1`, genuine)
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveSession(`${B_PEER}.1`, genuine)

	for (const [label, text] of [
		['registrationId-0', withRegistrationId(genuine, 0)],
		['slot-at-counter', withSlotAtCounter(genuine, 5)],
		['slot-past-counter', withSlotAtCounter(genuine, 6)]
	]) {
		assert.equal(
			await codeOf(() => memory.saveSession(`${B_PEER}.1`, text)),
			'signal/invalid-record',
			`${label}: the in-memory store refuses what its load guard refuses`
		)
		assert.equal(
			await codeOf(() => auth.signalStore.saveSession(`${B_PEER}.1`, text)),
			'auth-state/invalid-record',
			`${label}: the auth-state adapter refuses it too`
		)
		// The healthy slot survives every refused save.
		assert.equal(await memory.loadSession(`${B_PEER}.1`), genuine, label)
		assert.equal(await auth.signalStore.loadSession(`${B_PEER}.1`), genuine, label)
	}
})

test('HB-636 add. 33 controls: in-domain records still save', async () => {
	const genuine = await genuineSessionText()
	const memory = new InMemorySignalStore()

	await memory.saveSession(`${B_PEER}.1`, genuine)
	// A slot strictly behind the counter is the honest shape.
	await memory.saveSession(`${B_PEER}.1`, withSlotAtCounter(genuine, 4))
	// The genuine registration id (in [1, 0x3fff]) re-saves.
	await memory.saveSession(`${B_PEER}.1`, genuine)
	assert.equal(await memory.loadSession(`${B_PEER}.1`), genuine)
})
