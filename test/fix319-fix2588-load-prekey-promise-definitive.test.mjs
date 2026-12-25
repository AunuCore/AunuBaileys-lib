// fix2588 (HB-1015 addendum 172): a lawful one-time pre-key
// private record inside a definitive thenable was used to
// decrypt the pkmsg when the container stripped its definitive
// field during adoption. The container verdict is now taken
// before adopt and refuses signal/store-failed like the
// error-only record. Fully offline.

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

const ALICE = '628111'

const setup = async (loadPreKey) => {
	const bobInner = new InMemorySignalStore()
	const bundle = await bundleFor(new EngineSignalProvider(bobInner))
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(BOB, bundle)
	const enc = await alice.encryptForPeer(BOB, new TextEncoder().encode('inbound-hi'))
	assert.equal(enc.kind, 'pkmsg')
	const record = await bobInner.loadPreKey(1)
	const bob = new EngineSignalProvider(wrapStore(bobInner, {
		loadPreKey: () => loadPreKey(record)
	}))
	return { bob, enc }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2588: a loadPreKey record in a definitive ${label} thenable refuses store-failed`, async () => {
		const { bob, enc } = await setup((record) => definitiveThenable(record, fields))
		await assert.rejects(bob.decryptFromPeer(ALICE, enc.kind, enc.body), (err) => err.code === 'signal/store-failed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2588 control: empty definitive fields ${JSON.stringify(fields)} still decrypt`, async () => {
		const { bob, enc } = await setup((record) => emptyThenable(record, fields))
		const plain = await bob.decryptFromPeer(ALICE, enc.kind, enc.body)
		assert.equal(new TextDecoder().decode(plain), 'inbound-hi')
	})
}

test('fix2588 control: a plain stored pre-key still decrypts the pkmsg', async () => {
	const { bob, enc } = await setup((record) => Promise.resolve(record))
	const plain = await bob.decryptFromPeer(ALICE, enc.kind, enc.body)
	assert.equal(new TextDecoder().decode(plain), 'inbound-hi')
})

test('fix2588 contrast: an error-only record keeps store-failed', async () => {
	const { bob, enc } = await setup(() => Promise.resolve({ error: 'store unavailable' }))
	await assert.rejects(bob.decryptFromPeer(ALICE, enc.kind, enc.body), (err) => err.code === 'signal/store-failed')
})
