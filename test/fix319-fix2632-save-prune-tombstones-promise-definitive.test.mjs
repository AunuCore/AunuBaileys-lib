// fix2632 (HB-627 addendum 45): a saveSessionPruneTombstones
// ack inside a definitive thenable read as durable and the
// reset's tombstone persist stayed off the host seam when the
// container stripped its definitive field during adoption.
// The container verdict is taken before adopt, so the persist
// fails on the seam exactly like the error-only ack while the
// reset itself still resolves. Fully offline.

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

const settle = async () => {
	for (let i = 0; i < 5; i += 1) {
		await new Promise((resolve) => setImmediate(resolve))
	}
}

const setup = async (refusedAck) => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const inner = new InMemorySignalStore()
	let refuse = false
	let failures = 0
	const provider = new EngineSignalProvider(
		wrapStore(inner, {
			saveSessionPruneTombstones: (...args) => (refuse ? refusedAck() : inner.saveSessionPruneTombstones(...args))
		}),
		{ onStoreFailure: () => { failures += 1 } }
	)
	await provider.processPeerBundle(BOB, bundle)
	await settle()
	failures = 0
	refuse = true
	return { provider, failures: () => failures }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2632: a saveSessionPruneTombstones ack in a definitive ${label} thenable seams once`, async () => {
		const rig = await setup(() => definitiveThenable(undefined, fields))
		await rig.provider.resetPeer(BOB)
		await settle()
		assert.equal(rig.failures(), 1, 'the refused tombstone persist reached the seam')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2632 control: empty definitive fields ${JSON.stringify(fields)} stay off the seam`, async () => {
		const rig = await setup(() => emptyThenable(undefined, fields))
		await rig.provider.resetPeer(BOB)
		await settle()
		assert.equal(rig.failures(), 0)
	})
}

test('fix2632 control: a plain saveSessionPruneTombstones ack stays off the seam', async () => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	let failures = 0
	const provider = new EngineSignalProvider(new InMemorySignalStore(), {
		onStoreFailure: () => { failures += 1 }
	})
	await provider.processPeerBundle(BOB, bundle)
	await settle()
	failures = 0
	await provider.resetPeer(BOB)
	await settle()
	assert.equal(failures, 0)
})

test('fix2632 contrast: an error-only ack record seams once', async () => {
	const rig = await setup(async () => ({ error: 'store unavailable' }))
	await rig.provider.resetPeer(BOB)
	await settle()
	assert.equal(rig.failures(), 1)
})
