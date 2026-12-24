// fix2522 (HB-795 addendum 169): a lawful message-secret id
// list inside a Promise carrying a definitive field was
// trusted and the purge removed over it, because callSlot
// judged only the settled answer. The container is now
// judged too and refuses signal/store-failed like the
// definitive array, removing nothing. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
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
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)
const secret = new Uint8Array(32).fill(7)

const setup = async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).rememberMessageSecret(CHAT, 'M1', secret)
	return inner
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2522: listIds in a definitive ${label} Promise refuses store-failed, removes nothing`, async () => {
		const inner = await setup()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			listIds: () => definitivePromise([`${CHAT}:M1`], fields)
		}))
		await assert.rejects(provider.purgeMessageSecretsForChat(CHAT), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await new EngineSignalProvider(inner).loadMessageSecret(CHAT, 'M1'), secret, 'secret not purged')
	})
}

test('fix2522 control: a plain Promise enumeration still purges', async () => {
	const inner = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		listIds: () => Promise.resolve([`${CHAT}:M1`])
	}))
	assert.equal(await provider.purgeMessageSecretsForChat(CHAT), 1)
})

test('fix2522 control: empty definitive fields on the Promise stay lawful', async () => {
	const inner = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		listIds: () => definitivePromise([`${CHAT}:M1`], { error: '', errors: [], acknowledged: true })
	}))
	assert.equal(await provider.purgeMessageSecretsForChat(CHAT), 1)
})

test('fix2522 contrast: a definitive array keeps store-failed, removes nothing', async () => {
	const inner = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		listIds: async () => Object.assign([`${CHAT}:M1`], { error: 'store unavailable' })
	}))
	await assert.rejects(provider.purgeMessageSecretsForChat(CHAT), (err) => err.code === 'signal/store-failed')
	assert.deepEqual(await new EngineSignalProvider(inner).loadMessageSecret(CHAT, 'M1'), secret)
})
