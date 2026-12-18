// fix320-pin-eviction-recency.test.mjs — batch 3.0.20 item 595
// (HB-1046) regression.
//
// A peer identity pin is saved once at first contact and only read
// afterwards, so insertion-order eviction in the in-memory store
// dropped the pins of the most active peers first. After such an
// eviction a different identity bundle for an established peer was
// accepted as first contact, silently voiding the identity-change
// protection. The store now refreshes pin recency on every load
// hit, so eviction tracks last use instead of first contact.

import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? err.code : String(err))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Mirrors MAX_PEER_IDENTITIES in the store: churn must pass the cap
// for eviction to bite at all.
const PIN_CAP = 10_000

// HB-795 add. 43 (3.0.22) companion hardening: the store
// refuses small-order peer identity keys, so churn pins are
// genuine X25519 public keys derived from seeded privates
// (deterministic per seed, 0x05-prefixed wire form).
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const pinKeyCache = new Map()
const pinKey = (seed) => {
	let key = pinKeyCache.get(seed)
	if (!key) {
		const privateBytes = createHash('sha256').update(`pin-${seed}`).digest()
		const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, privateBytes]), format: 'der', type: 'pkcs8' })
		const publicBytes = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32)
		key = new Uint8Array(33)
		key[0] = 5
		key.set(publicBytes, 1)
		pinKeyCache.set(seed, key)
	}

	return key
}

const churnPins = async (store, count, onStep) => {
	for (let i = 0; i < count; i += 1) {
		if (onStep && i % 100 === 0) await onStep(i)
		await store.savePeerIdentity(`628${100000 + i}.1`, pinKey(i + 1))
	}
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 5 })
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const oneTime = bundle.preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	}
}

test('HB-1046: a pin loaded during churn past the cap survives eviction', async () => {
	const store = new InMemorySignalStore()
	const victimKey = pinKey(4242)
	await store.savePeerIdentity('628111.0', victimKey)

	let loads = 0
	await churnPins(store, PIN_CAP + 1, async () => {
		if (await store.loadPeerIdentity('628111.0')) loads += 1
	})

	assert.ok(loads > 0, 'the victim pin was loaded during churn')
	const after = await store.loadPeerIdentity('628111.0')
	assert.ok(after !== undefined, 'an actively loaded pin must not be evicted')
	assert.deepEqual([...after], [...victimKey], 'the surviving pin keeps its key bytes')
})

test('HB-1046: a pin never loaded is evicted before an actively loaded one', async () => {
	const store = new InMemorySignalStore()
	await store.savePeerIdentity('628111.0', pinKey(111))
	await store.savePeerIdentity('628222.0', pinKey(222))

	await churnPins(store, PIN_CAP + 1, async () => {
		await store.loadPeerIdentity('628222.0')
	})

	assert.equal(await store.loadPeerIdentity('628111.0'), undefined, 'the idle pin is evicted')
	assert.ok((await store.loadPeerIdentity('628222.0')) !== undefined, 'the active pin survives')
})

test('HB-1046: an active peer keeps identity-change protection after churn', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.processPeerBundle('628111', await bundleOf(new EngineSignalProvider(new InMemorySignalStore())))
	assert.ok((await store.loadPeerIdentity('628111.0')) !== undefined, 'pin installed at first contact')

	await churnPins(store, PIN_CAP + 1, async () => {
		await store.loadPeerIdentity('628111.0')
	})

	let swapCode = 'ok'
	try {
		await provider.processPeerBundle('628111', await bundleOf(new EngineSignalProvider(new InMemorySignalStore())))
	} catch (err) {
		swapCode = codeOf(err)
	}
	// HB-570 addendum 2: the trust refusal now carries its own
	// identity-changed verdict instead of the generic
	// session-init-failed.
	assert.equal(swapCode, 'signal/identity-changed', 'a different identity is refused while the pin lives')
})

test('HB-1046 control: after a legitimate eviction, first contact runs again', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.processPeerBundle('628111', await bundleOf(new EngineSignalProvider(new InMemorySignalStore())))

	// No loads for the victim: the pin ages out like any idle entry.
	await churnPins(store, PIN_CAP + 1)
	assert.equal(await store.loadPeerIdentity('628111.0'), undefined, 'the idle pin was evicted')

	let swapCode = 'ok'
	try {
		await provider.processPeerBundle('628111', await bundleOf(new EngineSignalProvider(new InMemorySignalStore())))
	} catch (err) {
		swapCode = codeOf(err)
	}
	assert.equal(swapCode, 'ok', 'an evicted idle peer re-pins as first contact')
	assert.ok((await store.loadPeerIdentity('628111.0')) !== undefined, 'the new pin is installed')
})

test('no unhandled rejections', async () => {
	await sleep(10)
	assert.equal(unhandled, 0)
})
