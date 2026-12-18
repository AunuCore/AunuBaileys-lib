// fix1278 (HB-975 addendum 88): applyMigration's emptiness
// proof probed sessions/peer-identities/sender-key states only
// when the target store carried the optional enumeration — a
// custom store without it passed with a previous account's
// records still stored. Without enumeration each migrated key
// is now probed directly, the signed-pre-key fallback.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const donor = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await donor.identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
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
const SESSION_TEXT = await sessionSa.loadSession((await sessionSa.sessionAddresses())[0])
const SESSION_ADDRESS = (await sessionSa.sessionAddresses())[0]

const sampleCreds = () => normalizeCredentials({
	identityKey: { public: Buffer.from(genuineIdentity.publicKey.slice(1)), private: Buffer.from(genuineIdentity.privateKey) },
	noiseKey: { public: Buffer.from(genuineNoise.publicKey.slice(1)), private: Buffer.from(genuineNoise.privateKey) },
	registrationId: 1234,
	me: { id: '628111@s.whatsapp.net', name: 'Uji' }
})

const makeResult = () => ({
	creds: sampleCreds(),
	preKeys: [],
	sessions: [{ address: SESSION_ADDRESS, serialized: SESSION_TEXT }],
	peerIdentities: [{ identifier: '628222.1', identityKey: genuineIdentity.publicKey }],
	senderKeys: [],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [],
	report: []
})

const withoutEnumeration = (inner) => ({
	loadIdentity: (...a) => inner.loadIdentity(...a),
	saveIdentity: (...a) => inner.saveIdentity(...a),
	loadRegistrationId: (...a) => inner.loadRegistrationId(...a),
	saveRegistrationId: (...a) => inner.saveRegistrationId(...a),
	loadPreKey: (...a) => inner.loadPreKey(...a),
	savePreKey: (...a) => inner.savePreKey(...a),
	removePreKey: (...a) => inner.removePreKey(...a),
	preKeyIds: (...a) => inner.preKeyIds(...a),
	loadSignedPreKey: (...a) => inner.loadSignedPreKey(...a),
	saveSignedPreKey: (...a) => inner.saveSignedPreKey(...a),
	loadSession: (...a) => inner.loadSession(...a),
	saveSession: (...a) => inner.saveSession(...a),
	removeSession: (...a) => inner.removeSession(...a),
	loadPeerIdentity: (...a) => inner.loadPeerIdentity(...a),
	savePeerIdentity: (...a) => inner.savePeerIdentity(...a),
	removePeerIdentity: (...a) => inner.removePeerIdentity(...a),
	loadPreKeyHighWater: (...a) => inner.loadPreKeyHighWater(...a),
	savePreKeyHighWater: (...a) => inner.savePreKeyHighWater(...a),
	loadSenderKeyState: (...a) => inner.loadSenderKeyState(...a),
	saveSenderKeyState: (...a) => inner.saveSenderKeyState(...a)
})

const codeOf = async (fn) => {
	try {
		await fn()
		return 'applied'
	} catch (err) {
		return err?.code ?? String(err)
	}
}

test('fix1278: session residue at a migrated address refuses without enumeration', async () => {
	const inner = new InMemorySignalStore()
	await inner.saveSession(SESSION_ADDRESS, SESSION_TEXT)
	assert.equal(
		await codeOf(() => applyMigration(makeResult(), { credsStore: new MemoryCredsStore(), signalStore: withoutEnumeration(inner) })),
		'migration/bad-targets'
	)
})

test('fix1278: peer-identity residue at a migrated identifier refuses without enumeration', async () => {
	const inner = new InMemorySignalStore()
	await inner.savePeerIdentity('628222.1', genuineIdentity.publicKey)
	assert.equal(
		await codeOf(() => applyMigration(makeResult(), { credsStore: new MemoryCredsStore(), signalStore: withoutEnumeration(inner) })),
		'migration/bad-targets'
	)
})

test('fix1278: sender-key residue at a migrated state key refuses without enumeration', async () => {
	const senderState = {
		keyId: 7,
		iteration: 0,
		chainKey: new Uint8Array(32).fill(0x21),
		signingPublicKey: genuineIdentity.publicKey,
		signingPrivateKey: genuineIdentity.privateKey,
		skippedMessageKeys: []
	}
	const inner = new InMemorySignalStore()
	await inner.saveSenderKeyState('own:120363999@g.us', senderState)
	const result = { ...makeResult(), senderKeys: [{ stateKey: 'own:120363999@g.us', state: senderState }] }
	assert.equal(
		await codeOf(() => applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: withoutEnumeration(inner) })),
		'migration/bad-targets'
	)
})

test('fix1278 control: an empty target without enumeration still applies cleanly', async () => {
	const inner = new InMemorySignalStore()
	const summary = await applyMigration(makeResult(), { credsStore: new MemoryCredsStore(), signalStore: withoutEnumeration(inner) })
	assert.equal(summary.sessions, 1)
	assert.equal(await inner.loadSession(SESSION_ADDRESS), SESSION_TEXT)
})
