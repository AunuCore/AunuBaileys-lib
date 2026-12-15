// fix324-send-payment-timestamp.test.mjs — HB-974 addendum
// 46 regression (batch 3.0.24 SEND): the payment builders
// accepted any safe-integer timestamp, so a millisecond-epoch
// value (~1.7e12) or MAX_SAFE_INTEGER rode into the payload
// verbatim as an absurd expiry a peer would clamp or
// reinterpret in silence. Timestamps now stay inside the
// epoch domain the receive side already enforces
// (0..4102444800, 2100-01-01T00:00:00Z). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPaymentReminder, buildSplitPayment, buildSplitPaymentUpdate } from '../dist/esm/services/payment.js'

const CEILING = 4_102_444_800
const MS_EPOCH = 1_735_689_600_000

const splitInput = (expiresAt) => ({
	requestId: 'req-1',
	total: { amount1000: 100_000, currencyCode: 'IDR' },
	participants: [
		{ participant: '628111@s.whatsapp.net', amount: { amount1000: 50_000, currencyCode: 'IDR' } },
		{ participant: '628222@s.whatsapp.net', amount: { amount1000: 50_000, currencyCode: 'IDR' } }
	],
	...(expiresAt !== undefined ? { expiresAt } : {})
})

test('HB-974 addendum 46: split-payment expiresAt refuses out-of-domain timestamps', () => {
	for (const bad of [MS_EPOCH, Number.MAX_SAFE_INTEGER, CEILING + 1, -1, 1.5, Number.NaN]) {
		assert.throws(
			() => buildSplitPayment(splitInput(bad)),
			(error) => error.code === 'payment/invalid-split-payment',
			`expiresAt=${bad}`
		)
	}
	assert.equal(buildSplitPayment(splitInput(CEILING)).payload.expiresAt, CEILING, 'the ceiling itself is in domain')
	assert.equal(buildSplitPayment(splitInput(1_735_689_600)).payload.expiresAt, 1_735_689_600, 'a real epoch second rides verbatim')
	assert.equal(buildSplitPayment(splitInput(undefined)).payload.expiresAt, undefined, 'an absent expiry stays absent')
})

test('HB-974 addendum 46: split-update updatedAt refuses out-of-domain timestamps', () => {
	const update = (updatedAt) => ({ requestId: 'req-1', status: 'paid', updatedAt })
	for (const bad of [MS_EPOCH, Number.MAX_SAFE_INTEGER, CEILING + 1]) {
		assert.throws(
			() => buildSplitPaymentUpdate(update(bad)),
			(error) => error.code === 'payment/invalid-split-payment',
			`updatedAt=${bad}`
		)
	}
	assert.equal(buildSplitPaymentUpdate(update(CEILING)).payload.updatedAt, CEILING)
})

test('HB-974 addendum 46: reminder dueAt refuses out-of-domain timestamps', () => {
	const reminder = (dueAt) => ({
		referenceId: 'ref-1',
		amount: { amount1000: 50_000, currencyCode: 'IDR' },
		frequency: 'once',
		dueAt
	})
	for (const bad of [MS_EPOCH, Number.MAX_SAFE_INTEGER, CEILING + 1]) {
		assert.throws(
			() => buildPaymentReminder(reminder(bad)),
			(error) => error.code === 'payment/invalid-reminder',
			`dueAt=${bad}`
		)
	}
	assert.equal(buildPaymentReminder(reminder(CEILING)).payload.dueAt, CEILING)
})
