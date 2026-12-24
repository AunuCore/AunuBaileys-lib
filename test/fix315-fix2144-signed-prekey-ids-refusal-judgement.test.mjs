// fix2144 (HB-625 addendum 28): signedPreKeyIds had no
// refusal judgement, so a definitive failed enumeration
// (false/null or a definitive record) read as
// signal/corrupt-signed-pre-key on the rotation path. It
// now refuses signal/store-failed; a lawful enumeration
// and a genuinely corrupt answer keep their verdicts.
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

const providerAnswering = async (answer) => {
	const store = new InMemorySignalStore()
	await new EngineSignalProvider(store).identityKeyPair()
	return new EngineSignalProvider(wrapStore(store, {
		signedPreKeyIds: async () => answer
	}))
}

for (const [label, answer] of [
	['false', false],
	['null', null],
	['acknowledged-false record', { acknowledged: false }],
	['error record', { error: 'store unavailable' }]
]) {
	test(`fix2144: a ${label} signedPreKeyIds answer refuses store-failed`, async () => {
		const provider = await providerAnswering(answer)
		await assert.rejects(
			provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }),
			(err) => err.code === 'signal/store-failed'
		)
	})
}

test('fix2144 control: an empty enumeration still rotates', async () => {
	const provider = await providerAnswering([])
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true })
	assert.ok(bundle.signedPreKey.keyId > 1)
})

test('fix2144 control: a corrupt enumeration still reads corrupt-signed-pre-key', async () => {
	const provider = await providerAnswering('x')
	await assert.rejects(
		provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }),
		(err) => err.code === 'signal/corrupt-signed-pre-key'
	)
})
