// fix326-b3-bundle-unknown-option.test.mjs — batch 3.0.26
// B3 item 73 (HB-729 addendum 33): unknown ownPreKeyBundle
// option keys were ignored — a typo'd rotateSignedPrekey
// silently skipped the rotation. They are now refused.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

test('item 73: a typo rotateSignedPrekey is refused', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(
		await codeOf(() => provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPrekey: true })),
		'signal/invalid-argument'
	)
})

test('item 73: a typo reuseUnconsumedOneTimekey is refused', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(
		await codeOf(() => provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimekey: true })),
		'signal/invalid-argument'
	)
})

test('item 73 control: a genuine rotation still reports the change', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const first = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	const rotated = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(rotated.signedPreKeyChanged, true)
	assert.notEqual(rotated.signedPreKey.keyId, first.signedPreKey.keyId)
})
