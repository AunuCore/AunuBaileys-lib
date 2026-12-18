// fix1279 (HB-725 addendum 12): seven collection saves wrote
// set-then-trim, so a backend at its 50.000-entry ceiling
// refused the new key before the trim — the only slot-freeing
// path — could run, wedging every later save identically. All
// collection saves now trim-retry on a ceiling verdict.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const mintGenuineSession = async () => {
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const bundle = await bob.ownPreKeyBundle({ oneTimeCount: 1 })
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle('bob', {
		registrationId: await bob.registrationId(),
		identityKey: (await bob.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const pk = await alice.encryptForPeer('bob', new TextEncoder().encode('hello'))
	await bob.decryptFromPeer('alice', pk.kind, pk.body)
	const addresses = await bobStore.sessionAddresses()
	return bobStore.loadSession(addresses[0])
}

const genuineSession = await mintGenuineSession()

const flood = async (backend, innerPrefix, count) => {
	for (let i = 0; i < count; i += 1) {
		await backend.set(`default:${innerPrefix}flood${String(i).padStart(6, '0')}`, '{}')
	}
}

test('fix1279: a session save recovers at the backend ceiling via trim-retry', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await flood(backend, 'session:', 50_000)
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveSession('peer@s.whatsapp.net', genuineSession)
	assert.equal(await auth.signalStore.loadSession('peer@s.whatsapp.net'), genuineSession)
	assert.ok((await backend.list('default:session:')).length < 50_000)
	auth.dispose()
})

test('fix1279: a peer-identity save recovers at the backend ceiling via trim-retry', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await flood(backend, 'peer-identity:', 50_000)
	const auth = makeAuthStateFromStore(backend)
	const pin = new Uint8Array(33).fill(5)
	await auth.signalStore.savePeerIdentity('628222', pin)
	assert.deepEqual([...(await auth.signalStore.loadPeerIdentity('628222'))], [...pin])
	auth.dispose()
})

test('fix1279 control: a clean session save round-trips without any ceiling', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveSession('peer@s.whatsapp.net', genuineSession)
	assert.equal(await auth.signalStore.loadSession('peer@s.whatsapp.net'), genuineSession)
	auth.dispose()
})

test('fix1279: a sender-key save still recovers at the ceiling (the original loop)', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const pair = await provider.identityKeyPair()
	const senderState = {
		keyId: 1,
		iteration: 0,
		chainKey: new Uint8Array(randomBytes(32)),
		signingPublicKey: pair.publicKey,
		skippedMessageKeys: []
	}
	const backend = new MemoryAuthKeyValueStore()
	await flood(backend, 'sender-key:', 50_000)
	const auth = makeAuthStateFromStore(backend)
	await auth.signalStore.saveSenderKeyState('group@g.us:peer@s.whatsapp.net', senderState)
	assert.notEqual(await auth.signalStore.loadSenderKeyState('group@g.us:peer@s.whatsapp.net'), undefined)
	auth.dispose()
})
