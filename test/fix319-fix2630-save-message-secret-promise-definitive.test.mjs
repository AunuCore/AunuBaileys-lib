// fix2630 (HB-795 addendum 171): a saveMessageSecret ack
// inside a definitive thenable read as retained when the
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

const CHAT = '628111@s.whatsapp.net'
const secret = (fill) => new Uint8Array(32).fill(fill)

const setup = (ack) => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveMessageSecret: () => ack()
	}))
	return { inner, provider }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2630: a saveMessageSecret ack in a definitive ${label} thenable refuses store-failed`, async () => {
		const { inner, provider } = setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(provider.rememberMessageSecret(CHAT, 'M1', secret(7)), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadMessageSecret(CHAT, 'M1'), undefined, 'no secret landed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2630 control: empty definitive fields ${JSON.stringify(fields)} stay lawful`, async () => {
		const { provider } = setup(() => emptyThenable(undefined, fields))
		await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	})
}

test('fix2630 control: a plain saveMessageSecret ack retains the secret', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	const loaded = await provider.loadMessageSecret(CHAT, 'M1')
	assert.equal(loaded.length, 32)
	assert.deepEqual(loaded, secret(7))
})

test('fix2630 contrast: an error-only ack record keeps store-failed', async () => {
	const { inner, provider } = setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(provider.rememberMessageSecret(CHAT, 'M1', secret(7)), (err) => err.code === 'signal/store-failed')
	assert.equal(await inner.loadMessageSecret(CHAT, 'M1'), undefined)
})
