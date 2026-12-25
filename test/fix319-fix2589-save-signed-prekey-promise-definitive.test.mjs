// fix2589 (HB-1015 addendum 173): a saveSignedPreKey ack inside
// a definitive thenable read as durable and the signed pre-key
// was handed out (keyId 2, sigLen 64) over a private key that
// never landed, when the container stripped its definitive
// field during adoption. The container verdict is now taken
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

const setup = async (saveSignedPreKey) => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	return { inner, provider: new EngineSignalProvider(wrapStore(inner, { saveSignedPreKey })) }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2589: a saveSignedPreKey ack in a definitive ${label} thenable refuses, nothing handed out`, async () => {
		const { inner, provider } = await setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(provider.generateSignedPreKey(2), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadSignedPreKey(2), undefined, 'no signed pre-key landed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2589 control: empty definitive fields ${JSON.stringify(fields)} stay lawful`, async () => {
		const { provider } = await setup(() => emptyThenable(undefined, fields))
		const record = await provider.generateSignedPreKey(2)
		assert.equal(record.keyId, 2)
		assert.equal(record.signature.length, 64)
	})
}

test('fix2589 control: a plain saveSignedPreKey ack stores the record', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(inner)
	await provider.identityKeyPair()
	const record = await provider.generateSignedPreKey(2)
	assert.equal(record.keyId, 2)
	assert.ok(await inner.loadSignedPreKey(2), 'signed pre-key stored')
})

test('fix2589 contrast: an error-only ack record keeps store-failed', async () => {
	const { inner, provider } = await setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(provider.generateSignedPreKey(2), (err) => err.code === 'signal/store-failed')
	assert.equal(await inner.loadSignedPreKey(2), undefined)
})
