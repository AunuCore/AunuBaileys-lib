// fix2587 (HB-1015 addendum 171): a saveIdentity ack inside a
// definitive thenable read as durable (identity served, pubLen
// 33) when the container stripped its definitive field during
// adoption, because callSlot judged the container only after
// settling. The container verdict is now taken before adopt
// and refuses signal/store-failed like the error-only ack.
// Fully offline.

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

for (const [label, fields] of SPELLINGS) {
	test(`fix2587: a saveIdentity ack in a definitive ${label} thenable refuses, nothing durable`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			saveIdentity: () => definitiveThenable(undefined, fields)
		}))
		await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadIdentity(), undefined, 'no identity landed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2587 control: empty definitive fields ${JSON.stringify(fields)} on the thenable stay lawful`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			saveIdentity: () => emptyThenable(undefined, fields)
		}))
		assert.equal((await provider.identityKeyPair()).publicKey.length, 33)
	})
}

test('fix2587 control: a plain saveIdentity ack stores and serves the identity', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(inner)
	assert.equal((await provider.identityKeyPair()).publicKey.length, 33)
	assert.ok(await inner.loadIdentity(), 'identity stored')
})

test('fix2587 contrast: an error-only ack record keeps store-failed', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveIdentity: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.identityKeyPair(), (err) => err.code === 'signal/store-failed')
	assert.equal(await inner.loadIdentity(), undefined)
})
