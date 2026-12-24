// fix2108 (HB-1015 addendum 109): a loadRegistrationId
// definitive record answer fell into the corrupt heal,
// re-minting over the stored id. It now refuses
// signal/identity-failed like false/null; a stored id and
// the out-of-domain heal stay lawful. Fully offline.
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

const DEFINITIVE = [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'disk full' }]
]

for (const [label, answer] of DEFINITIVE) {
	test(`fix2108: loadRegistrationId ${label} record refuses, stored id intact`, async () => {
		const inner = new InMemorySignalStore()
		await new EngineSignalProvider(inner).identityKeyPair()
		await inner.saveRegistrationId(4242)
		let saves = 0
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadRegistrationId: async () => answer,
			saveRegistrationId: async () => { saves += 1 }
		}))
		await assert.rejects(provider.registrationId(), (err) => err.code === 'signal/identity-failed')
		assert.equal(saves, 0, 'no re-mint save')
		assert.equal(await inner.loadRegistrationId(), 4242)
	})
}

test('fix2108 control: a stored id is served without a save', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	await inner.saveRegistrationId(4242)
	assert.equal(await new EngineSignalProvider(inner).registrationId(), 4242)
})

test('fix2108 control: an out-of-domain stored value still heals by re-mint', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	let saved
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadRegistrationId: async () => 0,
		saveRegistrationId: async (id) => { saved = id; await inner.saveRegistrationId(id) }
	}))
	const healed = await provider.registrationId()
	assert.ok(healed >= 1 && healed <= 16383)
	assert.equal(saved, healed)
})
