// fix2627 (HB-625 addendum 51): a savePreKeyHighWater ack
// inside a definitive thenable read as a durable mark and the
// bundle was served when the container stripped its definitive
// field during adoption. The container verdict is taken
// before adopt and refuses signal/store-failed like the
// error-only ack. Fully offline.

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

const setup = (ack) => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		savePreKeyHighWater: () => ack()
	}))
	return { inner, provider }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2627: a savePreKeyHighWater ack in a definitive ${label} thenable refuses store-failed`, async () => {
		const { inner, provider } = setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadPreKeyHighWater(), undefined, 'no mark landed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2627 control: empty definitive fields ${JSON.stringify(fields)} still serve the bundle`, async () => {
		const { provider } = setup(() => emptyThenable(undefined, fields))
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
		assert.equal(bundle.preKeys.length, 1)
	})
}

test('fix2627 control: a plain savePreKeyHighWater ack serves the bundle and lands the mark', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(inner)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.preKeys.length, 1)
	assert.ok((await inner.loadPreKeyHighWater()) >= bundle.preKeys[0].keyId)
})

test('fix2627 contrast: an error-only ack record keeps store-failed', async () => {
	const { provider } = setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(provider.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => err.code === 'signal/store-failed')
})
