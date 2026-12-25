// fix2593 (HB-625 addendum 49): a lawful signedPreKeyIds
// enumeration inside a definitive thenable was trusted and the
// rotation proceeded (spk 2, changed, one pre-key) when the
// container stripped its definitive field during adoption. The
// container verdict is now taken before adopt and refuses
// signal/store-failed like a definitive array answer. Fully
// offline.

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

const setup = async (signedPreKeyIds) => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	const ids = await inner.signedPreKeyIds()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		signedPreKeyIds: () => signedPreKeyIds([...ids])
	}))
	return provider
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2593: a signedPreKeyIds list in a definitive ${label} thenable refuses store-failed`, async () => {
		const provider = await setup((ids) => definitiveThenable(ids, fields))
		await assert.rejects(
			provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }),
			(err) => err.code === 'signal/store-failed'
		)
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2593 control: empty definitive fields ${JSON.stringify(fields)} still rotate`, async () => {
		const provider = await setup((ids) => emptyThenable(ids, fields))
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true })
		assert.equal(bundle.signedPreKey.keyId, 2)
		assert.equal(bundle.signedPreKeyChanged, true)
		assert.equal(bundle.preKeys.length, 1)
	})
}

test('fix2593 control: a plain enumeration still rotates', async () => {
	const provider = await setup((ids) => Promise.resolve(ids))
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true })
	assert.equal(bundle.signedPreKey.keyId, 2)
	assert.equal(bundle.signedPreKeyChanged, true)
})

test('fix2593 contrast: a definitive array answer keeps store-failed', async () => {
	const provider = await setup((ids) => {
		ids.error = 'store unavailable'
		return Promise.resolve(ids)
	})
	await assert.rejects(
		provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }),
		(err) => err.code === 'signal/store-failed'
	)
})
