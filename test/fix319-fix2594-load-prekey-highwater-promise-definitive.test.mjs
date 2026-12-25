// fix2594 (HB-625 addendum 50): a lawful pre-key high-water
// mark inside a definitive thenable was trusted and the bundle
// minted above it (one pre-key, id 31) when the container
// stripped its definitive field during adoption. The container
// verdict is now taken before adopt and refuses
// signal/store-failed like the error-only record. Fully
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

const setup = async (loadPreKeyHighWater) => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).generatePreKeys(1, 30)
	const mark = await inner.loadPreKeyHighWater()
	assert.equal(mark, 30)
	return new EngineSignalProvider(wrapStore(inner, {
		loadPreKeyHighWater: () => loadPreKeyHighWater(mark)
	}))
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2594: a high-water mark in a definitive ${label} thenable refuses store-failed`, async () => {
		const provider = await setup((mark) => definitiveThenable(mark, fields))
		await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/store-failed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2594 control: empty definitive fields ${JSON.stringify(fields)} still mint above the mark`, async () => {
		const provider = await setup((mark) => emptyThenable(mark, fields))
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
		assert.equal(bundle.preKeys.length, 1)
		assert.equal(bundle.preKeys[0].keyId, 31)
	})
}

test('fix2594 control: a plain mark still mints above it', async () => {
	const provider = await setup((mark) => Promise.resolve(mark))
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.preKeys[0].keyId, 31)
})

test('fix2594 contrast: an error-only record keeps store-failed', async () => {
	const provider = await setup(() => Promise.resolve({ error: 'store unavailable' }))
	await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/store-failed')
})
