// fix2516 (HB-1015 addendum 153): a stored registration id
// inside a Promise carrying a definitive field was accepted
// without heal or re-mint, because callSlot judged only the
// settled answer. The container is now judged too and
// refuses signal/identity-failed like the error-only record.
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
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

for (const [label, fields] of SPELLINGS) {
	test(`fix2516: loadRegistrationId in a definitive ${label} Promise refuses identity-failed`, async () => {
		const inner = new InMemorySignalStore()
		await new EngineSignalProvider(inner).identityKeyPair()
		await inner.saveRegistrationId(4242)
		let saves = 0
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadRegistrationId: () => definitivePromise(4242, fields),
			saveRegistrationId: async () => { saves += 1 }
		}))
		await assert.rejects(provider.registrationId(), (err) => err.code === 'signal/identity-failed')
		assert.equal(saves, 0, 'no re-mint save')
		assert.equal(await inner.loadRegistrationId(), 4242)
	})
}

test('fix2516 control: a plain Promise registration id is served', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	await inner.saveRegistrationId(4242)
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadRegistrationId: () => Promise.resolve(4242)
	}))
	assert.equal(await provider.registrationId(), 4242)
})

test('fix2516 control: empty definitive fields on the Promise stay lawful', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	await inner.saveRegistrationId(4242)
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadRegistrationId: () => definitivePromise(4242, { error: '', errors: [], acknowledged: true })
	}))
	assert.equal(await provider.registrationId(), 4242)
})

test('fix2516 contrast: an error-only record keeps identity-failed', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	await inner.saveRegistrationId(4242)
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadRegistrationId: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.registrationId(), (err) => err.code === 'signal/identity-failed')
	assert.equal(await inner.loadRegistrationId(), 4242)
})
