// Item 33 (HB-729 add. 30): applyMigration rebuilt sender-key
// states from named fields only, silently dropping
// skippedEvictedThrough/Ranges and unknown keys. The rebuild
// now carries and validates the eviction fields and refuses
// keys outside the recorded set.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const genuineResult = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		creds: {
			identityKey: { publicKey: identity.publicKey.slice(1), privateKey: identity.privateKey },
			noiseKey: { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey },
			registrationId: 1234
		},
		preKeys: bundle.preKeys.map((record) => ({
			keyId: record.keyId,
			keyPair: { publicKey: record.keyPair.publicKey.slice(1), privateKey: record.keyPair.privateKey }
		})),
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			keyPair: { publicKey: bundle.signedPreKey.keyPair.publicKey.slice(1), privateKey: bundle.signedPreKey.keyPair.privateKey },
			signature: bundle.signedPreKey.signature
		},
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
}

const aliasOf = (public32) => {
	const alias = new Uint8Array(public32)
	alias[31] |= 0x80
	return alias
}

const prefixed = (public32) => new Uint8Array([0x05, ...public32])

const stateWithEviction = (result) => ({
	keyId: 1,
	iteration: 10,
	chainKey: new Uint8Array(32).fill(7),
	signingPublicKey: prefixed(result.creds.identityKey.publicKey),
	skippedMessageKeys: [{ iteration: 8, messageKey: new Uint8Array(32).fill(3) }],
	skippedEvictedThrough: 5,
	skippedEvictedRanges: [{ from: 0, through: 5 }]
})

test('item 33: eviction watermark and ranges survive apply', async () => {
	const result = await genuineResult()
	const signalStore = new InMemorySignalStore()
	await applyMigration(
		{ ...result, senderKeys: [{ stateKey: 'peer:120363000000000000@g.us:628222.1', state: stateWithEviction(result) }] },
		{ credsStore: new MemoryCredsStore(), signalStore }
	)
	const loaded = await signalStore.loadSenderKeyState('peer:120363000000000000@g.us:628222.1')
	assert.equal(loaded?.skippedEvictedThrough, 5)
	assert.deepEqual(loaded?.skippedEvictedRanges, [{ from: 0, through: 5 }])
})

test('item 33: an unknown sender-key state key refuses as bad-result', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		applyMigration(
			{ ...result, senderKeys: [{ stateKey: 'peer:120363000000000000@g.us:628222.1', state: { ...stateWithEviction(result), skippedEvictedThrouh: 5 } }] },
			{ credsStore, signalStore: new InMemorySignalStore() }
		),
		(error) => error?.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'nothing was written')
})
