// fix2595 (HB-795 addendum 170): a lawful 32-byte message
// secret inside a definitive thenable was returned (len 32,
// fill 7) when the container stripped its definitive field
// during adoption. The container verdict is now taken before
// adopt and refuses signal/store-failed like the error-only
// record. Fully offline.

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

const setup = async (loadMessageSecret) => {
	const inner = new InMemorySignalStore()
	await inner.saveMessageSecret('chat1', 'msg1', new Uint8Array(32).fill(7))
	const secret = await inner.loadMessageSecret('chat1', 'msg1')
	return new EngineSignalProvider(wrapStore(inner, {
		loadMessageSecret: () => loadMessageSecret(secret)
	}))
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2595: a message secret in a definitive ${label} thenable refuses store-failed`, async () => {
		const provider = await setup((secret) => definitiveThenable(secret, fields))
		await assert.rejects(provider.loadMessageSecret('chat1', 'msg1'), (err) => err.code === 'signal/store-failed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2595 control: empty definitive fields ${JSON.stringify(fields)} still return the secret`, async () => {
		const provider = await setup((secret) => emptyThenable(secret, fields))
		const out = await provider.loadMessageSecret('chat1', 'msg1')
		assert.equal(out.length, 32)
		assert.equal(out[0], 7)
	})
}

test('fix2595 control: a plain secret load returns the secret', async () => {
	const provider = await setup((secret) => Promise.resolve(secret))
	const out = await provider.loadMessageSecret('chat1', 'msg1')
	assert.equal(out.length, 32)
	assert.equal(out[0], 7)
})

test('fix2595 contrast: an error-only record keeps store-failed', async () => {
	const provider = await setup(() => Promise.resolve({ error: 'store unavailable' }))
	await assert.rejects(provider.loadMessageSecret('chat1', 'msg1'), (err) => err.code === 'signal/store-failed')
})
