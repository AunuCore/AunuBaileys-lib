// fix2486 (HB-1035 addendum 65): lawful app-state
// keyId/keyData bytes carrying a definitive refusal
// field still derived the five working keys. They now
// refuse service/requires-app-state-keys, the error-only
// verdict; empty refusal fields stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { deriveAppStateKeyMaterial } from '../dist/esm/services/appstate.js'

const hasCode = (code) => (err) => err && err.code === code
const keyId = () => new Uint8Array([1, 2, 3, 4])
const keyData = () => new Uint8Array(32).fill(7)
const withFields = (bytes, refusal) => Object.assign(bytes, refusal)

test('fix2486 control: clean and empty-refusal bytes derive the key material', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const material = deriveAppStateKeyMaterial(withFields(keyId(), refusal), withFields(keyData(), refusal))
		assert.deepEqual([...material.keyId], [1, 2, 3, 4])
		assert.equal(material.indexKey.length, 32)
		assert.equal(material.patchMacKey.length, 32)
	}
})

test('fix2486: definitive keyId or keyData bytes refuse requires-app-state-keys', () => {
	for (const refusal of [{ error: 'key read failed' }, { acknowledged: false }, { errors: [{ message: 'key read failed' }] }]) {
		assert.throws(() => deriveAppStateKeyMaterial(withFields(keyId(), refusal), keyData()), hasCode('service/requires-app-state-keys'))
		assert.throws(() => deriveAppStateKeyMaterial(keyId(), withFields(keyData(), refusal)), hasCode('service/requires-app-state-keys'))
	}
})

test('fix2486 contrast: error-only key material keeps the requires-app-state-keys verdict', () => {
	assert.throws(() => deriveAppStateKeyMaterial(keyId(), { error: 'key read failed' }), hasCode('service/requires-app-state-keys'))
})
