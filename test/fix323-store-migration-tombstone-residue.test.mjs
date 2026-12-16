// fix323-store-migration-tombstone-residue.test.mjs — Batch
// 3.0.23 regression tests (group F1, store/auth):
// - HB-975 add. 65: applyMigration's emptiness proof probed
//   the derived slots addendum 64 added (pairing window,
//   retired sender-key ids, group holders) but never the
//   session prune tombstone slot both bundled stores
//   persist — a leftover tombstone for a migrated session
//   address survived the migration and classified the new
//   identity's messages against the previous account's
//   eviction watermark. The proof now probes
//   loadSessionPruneTombstones for every migrated address.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const ADDRESS = '628111.1'
// Batch 3.0.25 (HB-627 add. 17): tombstone chainIds are
// canonical public keys (0x05 || u, u = 9 here).
const CHAIN_OLD = Buffer.from(Uint8Array.from([0x05, 9, ...new Array(31).fill(0)])).toString('base64')
const enc = new TextEncoder()

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const genuineSerializedSession = async () => {
	const aStore = new InMemorySignalStore()
	const bStore = new InMemorySignalStore()
	const a = new EngineSignalProvider(aStore)
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle('628222', await bundleFor(b))
	await b.processPeerBundle('628111', await bundleFor(a, 600))
	const message = await a.encryptForPeer('628222', enc.encode('hello'))
	await b.decryptFromPeer('628111', message.kind, message.body)
	const serialized = await bStore.loadSession(ADDRESS)
	assert.ok(serialized, 'a genuine serialized session was established')
	return serialized
}

const migrationResult = async () => {
	const identity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	return {
		creds: normalizeCredentials({
			identityKey: { public: identity.publicKey.slice(1), private: identity.privateKey },
			noiseKey: { public: noise.publicKey.slice(1), private: noise.privateKey },
			registrationId: 1234
		}),
		preKeys: [],
		sessions: [{ address: ADDRESS, serialized: await genuineSerializedSession() }],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
}

test('HB-975 add.65: a tombstone residue for a migrated address refuses before any write', async () => {
	const target = new InMemorySignalStore()
	await target.saveSessionPruneTombstones(ADDRESS, [{ chainId: CHAIN_OLD, evictedThrough: 42, wholeChain: false }])
	const credsStore = new MemoryCredsStore()

	const err = await applyMigration(await migrationResult(), { credsStore, signalStore: target }).then(
		() => undefined,
		(e) => e
	)
	assert.equal(err?.code, 'migration/bad-targets')
	assert.equal(err?.context?.slot, 'session prune tombstones')
	assert.equal(await credsStore.load(), undefined, 'no creds were written')
	assert.equal(await target.loadSession(ADDRESS), undefined, 'no session was written')
	assert.equal(await target.loadIdentity(), undefined, 'no identity was written')
})

test('HB-975 add.65: a fresh target applies cleanly and the session lands', async () => {
	const target = new InMemorySignalStore()
	const summary = await applyMigration(await migrationResult(), { credsStore: new MemoryCredsStore(), signalStore: target })
	assert.equal(summary.sessions, 1)
	assert.ok(await target.loadSession(ADDRESS))
})

test('HB-975 add.65: tombstones for other addresses and empty lists are no residue', async () => {
	const other = new InMemorySignalStore()
	await other.saveSessionPruneTombstones('628999.1', [{ chainId: CHAIN_OLD, evictedThrough: 42, wholeChain: false }])
	await applyMigration(await migrationResult(), { credsStore: new MemoryCredsStore(), signalStore: other })
	assert.ok(await other.loadSession(ADDRESS), 'a foreign-address tombstone does not block the migrated address')

	const empty = new InMemorySignalStore()
	await empty.saveSessionPruneTombstones(ADDRESS, [])
	await applyMigration(await migrationResult(), { credsStore: new MemoryCredsStore(), signalStore: empty })
	assert.ok(await empty.loadSession(ADDRESS), 'an empty tombstone list classifies nothing and does not block')
})

test('HB-975 add.65: a store without the tombstone slot still migrates', async () => {
	const base = new InMemorySignalStore()
	const withoutSlot = {
		loadIdentity: () => base.loadIdentity(),
		saveIdentity: (id) => base.saveIdentity(id),
		loadRegistrationId: () => base.loadRegistrationId(),
		saveRegistrationId: (id) => base.saveRegistrationId(id),
		loadPreKey: (id) => base.loadPreKey(id),
		savePreKey: (r) => base.savePreKey(r),
		removePreKey: (id) => base.removePreKey(id),
		preKeyIds: () => base.preKeyIds(),
		loadSignedPreKey: (id) => base.loadSignedPreKey(id),
		saveSignedPreKey: (r) => base.saveSignedPreKey(r),
		signedPreKeyIds: () => base.signedPreKeyIds(),
		loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
		savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
		loadSession: (a) => base.loadSession(a),
		saveSession: (a, s) => base.saveSession(a, s),
		removeSession: (a) => base.removeSession(a),
		sessionAddresses: () => base.sessionAddresses(),
		loadPeerIdentity: (i) => base.loadPeerIdentity(i),
		savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
		removePeerIdentity: (i) => base.removePeerIdentity(i),
		peerIdentityIds: () => base.peerIdentityIds(),
		loadSenderKeyState: (k) => base.loadSenderKeyState(k),
		saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
		senderKeyStateKeys: () => base.senderKeyStateKeys(),
		loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
		saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
		loadGroupSenderKeyHolders: (g) => base.loadGroupSenderKeyHolders(g),
		saveGroupSenderKeyHolders: (g, h) => base.saveGroupSenderKeyHolders(g, h)
	}
	await applyMigration(await migrationResult(), { credsStore: new MemoryCredsStore(), signalStore: withoutSlot })
	assert.ok(await base.loadSession(ADDRESS))
})

test('HB-975 add.65: the addendum-64 retired-ids residue control still refuses', async () => {
	const target = new InMemorySignalStore()
	await target.saveRetiredSenderKeyIds('own:120363001@g.us', [7])
	const result = await migrationResult()
	result.senderKeys = [
		{
			stateKey: 'own:120363001@g.us',
			state: {
				keyId: 1,
				iteration: 0,
				chainKey: new Uint8Array(32).fill(3),
				signingPublicKey: (await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()).publicKey,
				skippedMessageKeys: []
			}
		}
	]
	await rejectsWithCode(applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: target }), 'migration/bad-targets')
})
