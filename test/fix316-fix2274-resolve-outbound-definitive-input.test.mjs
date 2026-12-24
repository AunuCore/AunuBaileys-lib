// fix2274 (HB-1018 addendum 129): a lawful outbound
// address input carrying a definitive field still
// rewrote LID to PN as if the caller had not declared
// the input failed. The input record is now judged.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveOutboundAddress } from '../dist/esm/identity/identity.js'

const lawfulInput = () => ({
	contentKind: 'interactive',
	address: '123456789@lid',
	alternateAddress: '628111000001@s.whatsapp.net'
})

const definitiveFields = [
	['error', 'lookup failed'],
	['errors', [{ message: 'lookup failed' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2274: an input with a definitive ${field} field refuses invalid-outbound-input`, () => {
		assert.throws(
			() => resolveOutboundAddress({ ...lawfulInput(), [field]: value }),
			(err) => err.code === 'identity/invalid-outbound-input'
		)
	})
}

test('fix2274 control: a plain input still rewrites LID to PN', () => {
	assert.deepEqual(resolveOutboundAddress(lawfulInput()), {
		address: '628111000001@s.whatsapp.net',
		rewritten: true,
		rule: 'pn-only-content'
	})
})

test('fix2274 control: empty definitive fields stay lawful', () => {
	const decision = resolveOutboundAddress({ ...lawfulInput(), error: '', errors: [], acknowledged: true })
	assert.equal(decision.rewritten, true)
})

test('fix2274 contrast: an error-only input keeps invalid-outbound-input', () => {
	assert.throws(() => resolveOutboundAddress({ error: 'lookup failed' }), (err) => err.code === 'identity/invalid-outbound-input')
})
