// fix1676 (HB-975 addendum 92): applyMigration's emptiness
// proof probed every enumerable slot except message secrets
// — a previous account's secret in a partially cleared
// target survived under the migrated identity. The proof now
// enumerates the message-secret slot through listIds, like
// every other collection.

import assert from 'node:assert/strict'
import test from 'node:test'

import { applyMigration } from '../dist/esm/migration/convert.js'
import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const secretOld = new Uint8Array(32).fill(0x11)

const rawPair = async () => {
	const pair = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	return { publicKey: new Uint8Array(pair.publicKey).slice(1), privateKey: new Uint8Array(pair.privateKey) }
}

const mkResult = async () => ({
	creds: { identityKey: await rawPair(), noiseKey: await rawPair(), registrationId: 1234 },
	preKeys: [],
	sessions: [],
	peerIdentities: [],
	senderKeys: [],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [],
	report: []
})

test('fix1676: a truly empty target still accepts the migration', async () => {
	const target = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const summary = await applyMigration(await mkResult(), { credsStore: target.credsStore, signalStore: target.signalStore })
	assert.equal(summary.preKeys, 0)
})

test('fix1676: applyMigration refuses a target holding a message secret', async () => {
	const target = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await target.signalStore.saveMessageSecret('chatOld', 'msgOld', secretOld)

	await assert.rejects(
		applyMigration(await mkResult(), { credsStore: target.credsStore, signalStore: target.signalStore }),
		(error) => error !== null && typeof error === 'object' && error.code === 'migration/bad-targets'
	)

	// The refusal lands before the first write: the residue is
	// untouched and no migrated identity was written over it.
	assert.deepEqual(await target.signalStore.loadMessageSecret('chatOld', 'msgOld'), secretOld)
	assert.equal(await target.signalStore.loadIdentity(), undefined)
})
