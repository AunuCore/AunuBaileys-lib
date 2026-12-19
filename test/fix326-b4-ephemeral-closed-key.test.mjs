// Item 63 (HB-975 add. 72): MemoryCredsStore.save rebuilt
// the pairing ephemeral pair from its fields, so an unknown
// key vanished there while snapshotCredentials refused the
// same object. The save now takes the closed key set too.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore, snapshotCredentials } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('item 63: an ephemeral pair with an unknown key refuses at memory save like at snapshot', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await provider.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const ephemeral = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const creds = {
		identityKey: { publicKey: identity.publicKey.slice(1), privateKey: identity.privateKey },
		noiseKey: { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey },
		registrationId: 1234,
		// fix1533: the ephemeral rides with its code so the
		// closed-key refusal is the one that decides.
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: {
			publicKey: ephemeral.publicKey.slice(1),
			privateKey: ephemeral.privateKey,
			extra: 1
		}
	}
	assert.throws(() => snapshotCredentials(creds), (error) => error?.code === 'session/bad-credentials')
	const store = new MemoryCredsStore()
	await assert.rejects(store.save(creds), (error) => error?.code === 'session/bad-credentials')
	assert.equal(await store.load(), undefined, 'nothing was stored')

	const { extra, ...cleanPair } = creds.pairingEphemeralKeyPair
	await store.save({ ...creds, pairingEphemeralKeyPair: cleanPair })
	assert.ok((await store.load())?.pairingEphemeralKeyPair, 'the clean pair saves')
})
