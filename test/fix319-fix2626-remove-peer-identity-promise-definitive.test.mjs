// fix2626 (HB-913 addendum 12): a removePeerIdentity ack
// inside a definitive thenable read as pin-removed and
// resetPeer resolved over a pin that stood, when the
// container stripped its definitive field during adoption.
// The container verdict is taken before adopt and refuses
// signal/store-failed like the error-only ack. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const SPELLINGS = [
	['error', { error: 'store unavailable' }],
	['errors', { errors: [{ message: 'store unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]

// A definitive thenable whose then() strips its own definitive
// fields before fulfilling: judging the container only after
// adoption reads a clean container and trusts the answer, so
// the verdict must be taken before adopt.
const definitiveThenable = (value, fields) => {
	const answer = {
		...fields,
		then(onFulfilled) {
			delete answer.error
			delete answer.errors
			answer.acknowledged = true
			onFulfilled(value)
		}
	}
	return answer
}

const EMPTY_SPELLINGS = [
	{ error: 0 },
	{ error: '', errors: [], acknowledged: true }
]

const emptyThenable = (value, fields) => ({
	...fields,
	then(onFulfilled) {
		onFulfilled(value)
	}
})

const bundleFor = async (provider) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(1, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}

const BOB = '628222'

const setup = async (refusedAck) => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const inner = new InMemorySignalStore()
	let refuse = false
	const provider = new EngineSignalProvider(wrapStore(inner, {
		removePeerIdentity: (...args) => (refuse ? refusedAck() : inner.removePeerIdentity(...args))
	}))
	await provider.processPeerBundle(BOB, bundle)
	assert.ok(await inner.loadPeerIdentity('628222.0'), 'pin stands before the reset')
	refuse = true
	return { inner, provider }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2626: a removePeerIdentity ack in a definitive ${label} thenable refuses the reset`, async () => {
		const { inner, provider } = await setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(provider.resetPeer(BOB), (err) => err.code === 'signal/store-failed')
		assert.ok(await inner.loadPeerIdentity('628222.0'), 'the unremoved pin is still there')
		assert.ok(await provider.peerSessionInfo(BOB), 'the session is still there')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2626 control: empty definitive fields ${JSON.stringify(fields)} stay lawful`, async () => {
		const { provider } = await setup(() => emptyThenable(undefined, fields))
		await provider.resetPeer(BOB)
	})
}

test('fix2626 control: a plain removePeerIdentity ack resets the peer', async () => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(inner)
	await provider.processPeerBundle(BOB, bundle)
	await provider.resetPeer(BOB)
	assert.equal(await inner.loadPeerIdentity('628222.0'), undefined)
	assert.equal(await provider.peerSessionInfo(BOB), undefined)
})

test('fix2626 contrast: an error-only ack record keeps store-failed', async () => {
	const { inner, provider } = await setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(provider.resetPeer(BOB), (err) => err.code === 'signal/store-failed')
	assert.ok(await inner.loadPeerIdentity('628222.0'), 'the unremoved pin is still there')
})
