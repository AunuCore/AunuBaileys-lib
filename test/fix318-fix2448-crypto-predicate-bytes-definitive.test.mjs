// fix2448 (HB-1004 addendum 404): lawful key/point bytes
// carrying a definitive refusal field were judged by the
// X25519 predicates exactly like the clean control, so a
// declared-failed private key read as not publicly
// derivable and a declared-failed point as not
// blacklisted. Both predicates now fail closed (true),
// the verdict their callers refuse on. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	generateX25519KeyPair,
	isBlacklistedCurvePoint,
	isPubliclyDerivableX25519PrivateKey
} from '../dist/esm/kernel/session/crypto.js'

const FIELDS = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]

const withField = (bytes, field, value) => Object.assign(Buffer.from(bytes), { [field]: value })

test('fix2448 control: clean lawful bytes keep their verdicts', () => {
	assert.equal(isPubliclyDerivableX25519PrivateKey(generateX25519KeyPair().privateKey), false)
	assert.equal(isBlacklistedCurvePoint(Buffer.alloc(32, 7)), false)
	// Legacy no-data fields stay lawful in this domain.
	const key = generateX25519KeyPair().privateKey
	assert.equal(isPubliclyDerivableX25519PrivateKey(withField(key, 'error', 0)), false)
	assert.equal(isBlacklistedCurvePoint(withField(Buffer.alloc(32, 7), 'errors', [])), false)
})

for (const [field, value] of FIELDS) {
	test(`fix2448: a lawful private key with definitive ${field} fails closed`, () => {
		const key = generateX25519KeyPair().privateKey
		assert.equal(isPubliclyDerivableX25519PrivateKey(withField(key, field, value)), true)
	})

	test(`fix2448: a lawful curve point with definitive ${field} fails closed`, () => {
		assert.equal(isBlacklistedCurvePoint(withField(Buffer.alloc(32, 7), field, value)), true)
	})
}

test('fix2448 contrast: error-only shapes keep the old false verdict', () => {
	assert.equal(isBlacklistedCurvePoint({ error: 'read failed' }), false)
	assert.equal(isPubliclyDerivableX25519PrivateKey({ error: 'read failed' }), false)
})
