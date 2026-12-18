// fix328-fix1213 — HB-975 addendum 85: applyMigration
// pre-validation judged destination keys only by store-key
// fit, so sessions/pins/sender-key states landed under
// ghost spellings ('00628222.5', bare names, bogus state
// keys) the provider never queries — counted as applied
// while unreachable. Pre-validation now mirrors the
// canonical provider domain and refuses before any write.
// Trials fail without the fix; controls pin canonical keys.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const aliceStore = new InMemorySignalStore()
const bobStore = new InMemorySignalStore()
const alice = new EngineSignalProvider(aliceStore)
const bob = new EngineSignalProvider(bobStore)
const bundleFor = async (provider) => {
	const identity = await provider.identityKeyPair()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(1, 1)
	return {
		registrationId: await provider.registrationId(),
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}
await alice.processPeerBundle('628222', await bundleFor(bob))
await alice.encryptForPeer('628222', new TextEncoder().encode('probe'))
const genuineSerialized = await aliceStore.loadSession((await aliceStore.sessionAddresses())[0])
const bobIdentity = await bob.identityKeyPair()

const groupStore = new InMemorySignalStore()
const groupProvider = new EngineSignalProvider(groupStore)
await groupProvider.createGroupSession('120363000000000000@g.us')
const ownKeys = await groupStore.senderKeyStateKeys()
const ownState = await groupStore.loadSenderKeyState(ownKeys[0])

const baseResult = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		creds: {
			identityKey: { publicKey: identity.publicKey, privateKey: identity.privateKey },
			noiseKey: { publicKey: noise.publicKey, privateKey: noise.privateKey },
			registrationId: 4242,
			me: { id: '628111@s.whatsapp.net', name: 'Probe' }
		},
		preKeys: [],
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
}

const applyExpectBadResult = async (mutate) => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const result = baseResult()
	mutate(result)
	await assert.rejects(
		() => applyMigration(result, { credsStore, signalStore }),
		(err) => err.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'no write may land before the refusal')
	assert.deepEqual(await signalStore.sessionAddresses(), [])
}

test('fix1213: leading-zero session and pin addresses are refused before any write', async () => {
	await applyExpectBadResult((result) => {
		result.sessions = [{ address: '00628222.5', serialized: genuineSerialized }]
		result.peerIdentities = [{ identifier: '00628222.5', identityKey: bobIdentity.publicKey }]
		result.senderKeys = [{ stateKey: 'totally-bogus-key', state: ownState }]
	})
})

test('fix1213: bare names and a ghost peer sender-key key are refused', async () => {
	await applyExpectBadResult((result) => {
		result.sessions = [{ address: '628222', serialized: genuineSerialized }]
		result.peerIdentities = [{ identifier: '628222', identityKey: bobIdentity.publicKey }]
		result.senderKeys = [{ stateKey: 'peer:120363000000000000@g.us:00628222.5', state: ownState }]
	})
})

test('fix1213: an out-of-range device is refused', async () => {
	await applyExpectBadResult((result) => {
		result.sessions = [{ address: '628222.999', serialized: genuineSerialized }]
	})
})

test('fix1213 control: canonical keys apply and are found by canonical lookup', async () => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const result = baseResult()
	result.sessions = [{ address: '628222.5', serialized: genuineSerialized }]
	result.peerIdentities = [{ identifier: '628222.5', identityKey: bobIdentity.publicKey }]
	result.senderKeys = [{ stateKey: ownKeys[0], state: ownState }]
	const summary = await applyMigration(result, { credsStore, signalStore })
	assert.equal(summary.sessions, 1)
	assert.equal(summary.peerIdentities, 1)
	assert.equal(summary.senderKeys, 1)
	assert.notEqual(await signalStore.loadSession('628222.5'), undefined)
	assert.notEqual(await signalStore.loadPeerIdentity('628222.5'), undefined)
	assert.notEqual(await signalStore.loadSenderKeyState(ownKeys[0]), undefined)
})
