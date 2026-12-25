// fix2592 (HB-660 addendum 24): a savePeerIdentity ack inside a
// definitive thenable read as durable and the encrypt resolved
// as pkmsg over a pin that never landed, when the container
// stripped its definitive field during adoption. The container
// verdict is now taken before adopt and refuses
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
// adoption (the old callSlot order) reads a clean container and
// trusts the answer, so the verdict must be taken before adopt.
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

const setup = async (savePeerIdentity) => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, { savePeerIdentity }))
	return { inner, provider, bundle }
}

const processAndEncrypt = async (provider, bundle) => {
	await provider.processPeerBundle(BOB, bundle)
	return provider.encryptForPeer(BOB, new TextEncoder().encode('hi'))
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2592: a savePeerIdentity ack in a definitive ${label} thenable refuses store-failed`, async () => {
		const { provider, bundle } = await setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(processAndEncrypt(provider, bundle), (err) => err.code === 'signal/store-failed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2592 control: empty definitive fields ${JSON.stringify(fields)} stay lawful`, async () => {
		const { provider, bundle } = await setup(() => emptyThenable(undefined, fields))
		assert.equal((await processAndEncrypt(provider, bundle)).kind, 'pkmsg')
	})
}

test('fix2592 control: a plain savePeerIdentity ack encrypts as pkmsg', async () => {
	const bundle = await bundleFor(new EngineSignalProvider(new InMemorySignalStore()))
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal((await processAndEncrypt(provider, bundle)).kind, 'pkmsg')
})

test('fix2592 contrast: an error-only ack record keeps store-failed', async () => {
	const { provider, bundle } = await setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(processAndEncrypt(provider, bundle), (err) => err.code === 'signal/store-failed')
})
