// HB-1015 addendum 25 (batch 3.0.23 adjudication): the signal
// memory store mirrors the auth-state duplicate-key refusal — a
// session record text carrying the same JSON key twice is refused
// at the save boundary instead of loading last-wins.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const B_PEER = '628222'
const enc = new TextEncoder()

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
	return sa.loadSession(`${B_PEER}.1`)
}

test('HB-1015 add. 25: memory store refuses a duplicate-key session record', async () => {
	const genuine = await genuineSessionText()
	const store = new InMemorySignalStore()
	await store.saveSession(`${B_PEER}.1`, genuine)
	assert.equal(await store.loadSession(`${B_PEER}.1`), genuine)
	// Inject a duplicate registrationId key into the session entry
	// textually (JSON.parse would silently keep the last value).
	const dup = genuine.replace('"registrationId":', '"registrationId":9999,"registrationId":')
	assert.notEqual(dup, genuine)
	await assert.rejects(store.saveSession(`${B_PEER}.1`, dup), (e) => e.code === 'signal/invalid-record')
	assert.equal(await store.loadSession(`${B_PEER}.1`), genuine, 'the healthy record survives the refused save')
})
