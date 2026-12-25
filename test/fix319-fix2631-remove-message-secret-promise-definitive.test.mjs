// fix2631 (HB-795 addendum 172): a removeMessageSecret ack
// inside a definitive thenable read as forgotten when the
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

const setup = async (ack) => {
	const inner = new InMemorySignalStore()
	await inner.saveMessageSecret(CHAT, 'M1', secret(7))
	const provider = new EngineSignalProvider(wrapStore(inner, {
		removeMessageSecret: () => ack()
	}))
	return { inner, provider }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2631: a removeMessageSecret ack in a definitive ${label} thenable refuses store-failed`, async () => {
		const { inner, provider } = await setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(provider.forgetMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await inner.loadMessageSecret(CHAT, 'M1'), secret(7), 'the unremoved secret is still there')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2631 control: empty definitive fields ${JSON.stringify(fields)} stay lawful`, async () => {
		const { provider } = await setup(() => emptyThenable(undefined, fields))
		await provider.forgetMessageSecret(CHAT, 'M1')
	})
}

test('fix2631 control: a plain removeMessageSecret ack forgets the secret', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	await provider.forgetMessageSecret(CHAT, 'M1')
	assert.equal(await provider.loadMessageSecret(CHAT, 'M1'), undefined)
})

test('fix2631 contrast: an error-only ack record keeps store-failed', async () => {
	const { inner, provider } = await setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(provider.forgetMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/store-failed')
	assert.deepEqual(await inner.loadMessageSecret(CHAT, 'M1'), secret(7), 'the unremoved secret is still there')
})
