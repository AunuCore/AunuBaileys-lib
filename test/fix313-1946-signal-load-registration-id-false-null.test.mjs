// fix1946 (HB-1015 addendum 82): a loadRegistrationId answer of
// false/null is a definitive store refusal (absent is undefined),
// not a corrupt stored value — it used to take the domain heal and
// re-mint over the stored id. It now refuses identity-failed;
// undefined and out-of-domain stored values still heal. Offline.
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

for (const answer of [false, null]) {
	test(`fix1946: loadRegistrationId ${String(answer)} refuses, stored id intact`, async () => {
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

test('fix1946 control: a stored id is served without a save', async () => {
	const inner = new InMemorySignalStore()
	await new EngineSignalProvider(inner).identityKeyPair()
	await inner.saveRegistrationId(4242)
	assert.equal(await new EngineSignalProvider(inner).registrationId(), 4242)
})

test('fix1946 control: an out-of-domain stored value still heals by re-mint', async () => {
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
