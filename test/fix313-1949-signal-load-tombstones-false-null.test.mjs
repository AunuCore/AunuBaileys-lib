// fix1949 (HB-627 addendum 39): a loadSessionPruneTombstones
// answer of false/null is a definitive refusal, not a corrupt
// slot — it used to hydrate empty and heal-overwrite the stored
// tombstones away. It now takes the load-failure path (seam,
// un-hydrated, no overwrite); a corrupt slot still heals. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const PEER_B = '628222'
const PEER_A = '628111'
const enc = (s) => new TextEncoder().encode(s)
const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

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

const setup = async () => {
	const inner = new InMemorySignalStore()
	const a = new EngineSignalProvider(inner)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await b.processPeerBundle(PEER_A, await bundleFor(a))
	await a.processPeerBundle(PEER_B, await bundleFor(b))
	const message = await b.encryptForPeer(PEER_A, enc('hello'))
	const identity = await a.identityKeyPair()
	const chainId = Buffer.from(identity.publicKey).toString('base64')
	await inner.saveSessionPruneTombstones('628222.0', [{ chainId, evictedThrough: 5, wholeChain: false }])
	return { inner, message }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

for (const answer of [false, null]) {
	test(`fix1949: load tombstones ${String(answer)} seams and keeps the stored tombstone`, async () => {
		const { inner, message } = await setup()
		const seams = []
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadSessionPruneTombstones: async () => answer
		}), { onStoreFailure: (err) => seams.push(err) })
		const plain = await provider.decryptFromPeer(PEER_B, message.kind, message.body)
		assert.equal(new TextDecoder().decode(plain), 'hello')
		await tick()
		assert.ok(seams.some((err) => err.code === 'signal/store-failed'), 'the refusal seams like a load throw')
		const stored = await inner.loadSessionPruneTombstones('628222.0')
		assert.equal(stored.length, 1, 'no heal-overwrite emptied the slot')
	})
}

test('fix1949 control: a stored tombstone loads with no seam', async () => {
	const { inner, message } = await setup()
	const seams = []
	const provider = new EngineSignalProvider(inner, { onStoreFailure: (err) => seams.push(err) })
	const plain = await provider.decryptFromPeer(PEER_B, message.kind, message.body)
	assert.equal(new TextDecoder().decode(plain), 'hello')
	await tick()
	assert.equal(seams.length, 0)
	assert.equal((await inner.loadSessionPruneTombstones('628222.0')).length, 1)
})

test('fix1949 control: a corrupt-shaped slot still heals and overwrites', async () => {
	const { inner, message } = await setup()
	const seams = []
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSessionPruneTombstones: async () => 'garbage'
	}), { onStoreFailure: (err) => seams.push(err) })
	const plain = await provider.decryptFromPeer(PEER_B, message.kind, message.body)
	assert.equal(new TextDecoder().decode(plain), 'hello')
	await tick()
	assert.ok(seams.some((err) => err.code === 'signal/corrupt-session'), 'the corrupt heal seams its own verdict')
	const stored = await inner.loadSessionPruneTombstones('628222.0')
	assert.ok(stored === undefined || stored.length === 0, 'the heal overwrite emptied the corrupt slot')
})
