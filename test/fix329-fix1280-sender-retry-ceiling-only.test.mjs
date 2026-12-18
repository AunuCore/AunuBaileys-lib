// fix1280 (HB-725 addendum 13): the sender-key trim-retry loop
// retried every KernelError up to 64 times — a non-ceiling
// failure (backend down) hit the backend 65 sets + 64 listings
// deep. Retry+trim now runs only on a ceiling verdict; other
// errors propagate at once.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const provider = new EngineSignalProvider(new InMemorySignalStore())
const pair = await provider.identityKeyPair()
const senderState = {
	keyId: 1,
	iteration: 0,
	chainKey: new Uint8Array(randomBytes(32)),
	signingPublicKey: pair.publicKey,
	skippedMessageKeys: []
}

const failingSetBackend = () => {
	const inner = new MemoryAuthKeyValueStore()
	const counts = { set: 0, list: 0 }
	return {
		counts,
		async get(key) { return inner.get(key) },
		async set() { counts.set += 1; throw new Error('backend down') },
		async delete(key) { return inner.delete(key) },
		async list(prefix) { counts.list += 1; return inner.list(prefix) }
	}
}

test('fix1280: a non-ceiling sender-key save failure is not retried', async () => {
	const backend = failingSetBackend()
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(
		auth.signalStore.saveSenderKeyState('group@g.us:peer@s.whatsapp.net', senderState),
		(err) => err?.code === 'auth-state/backend-failed'
	)
	assert.equal(backend.counts.set, 1)
	assert.equal(backend.counts.list, 0)
	auth.dispose()
})

test('fix1280: a non-ceiling session save failure is not retried either', async () => {
	const backend = failingSetBackend()
	const auth = makeAuthStateFromStore(backend)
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
	const genuineSession = await bobStore.loadSession((await bobStore.sessionAddresses())[0])
	await assert.rejects(
		auth.signalStore.saveSession('peer@s.whatsapp.net', genuineSession),
		(err) => err?.code === 'auth-state/backend-failed'
	)
	assert.equal(backend.counts.set, 1)
	assert.equal(backend.counts.list, 0)
	auth.dispose()
})
