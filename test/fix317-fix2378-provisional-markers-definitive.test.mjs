// fix2378 (HB-611 addendum 4): clean creds carrying a
// definitive field answered false, read as a lawful
// registration although the read declared itself failed.
// They now refuse bad-credentials.

import assert from 'node:assert/strict'
import test from 'node:test'

import { hasProvisionalPairingMarkers } from '../dist/esm/kernel/session/pairing-code.js'

const badCreds = (err) => err.code === 'session/bad-credentials'

test('fix2378: definitive clean creds refuse instead of answering false', () => {
	assert.equal(hasProvisionalPairingMarkers({}), false)
	assert.throws(() => hasProvisionalPairingMarkers({ acknowledged: false }), badCreds)
	assert.throws(() => hasProvisionalPairingMarkers({ error: 'read failed' }), badCreds)
	assert.throws(() => hasProvisionalPairingMarkers({ errors: [{ message: 'read failed' }] }), badCreds)
})

test('fix2378: definitive marked creds refuse instead of answering true', () => {
	assert.equal(hasProvisionalPairingMarkers({ pairingCode: 'ABCD1234' }), true)
	assert.throws(() => hasProvisionalPairingMarkers({ pairingCode: 'ABCD1234', acknowledged: false }), badCreds)
})

test('fix2378 control: empty definitive fields stay lawful', () => {
	assert.equal(hasProvisionalPairingMarkers({ error: '', errors: [], acknowledged: true }), false)
	assert.equal(hasProvisionalPairingMarkers({ error: 0 }), false)
})
