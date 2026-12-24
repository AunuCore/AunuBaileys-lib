// fix2501 (HB-982 addendum 272): a lawful split-payment
// update or payment reminder carrying the definitive
// failure fields at the input or amount layer still
// built into an outgoing payload although the read was
// stated failed. Each layer now refuses its own path
// verdict. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPaymentReminder, buildSplitPaymentUpdate } from '../dist/esm/services/payment.js'

const money = (major) => ({ currencyCode: 'IDR', amount1000: major * 1000 })
const update = (extra = {}) => ({ requestId: 'split-1', status: 'paid', amount: money(30), ...extra })
const reminder = (extra = {}) => ({ referenceId: 'rem-1', amount: money(30), frequency: 'once', ...extra })

test('fix2501 control: lawful update and reminder build, empty spellings stay non-definitive', () => {
	assert.equal(buildSplitPaymentUpdate(update()).payload.amount.amount1000, 30_000)
	assert.equal(buildSplitPaymentUpdate({ ...update(), error: '', errors: [], acknowledged: true }).payload.amount.amount1000, 30_000)
	assert.equal(buildPaymentReminder(reminder()).payload.amount.amount1000, 30_000)
})

for (const [label, build, code] of [
	['update input with an error field', () => buildSplitPaymentUpdate(update({ error: 'read failed' })), 'payment/invalid-split-payment'],
	['update amount with acknowledged false', () => buildSplitPaymentUpdate(update({ amount: { ...money(30), acknowledged: false } })), 'payment/invalid-split-payment'],
	['reminder input with errors', () => buildPaymentReminder(reminder({ errors: ['read failed'] })), 'payment/invalid-reminder'],
	['reminder amount with an error field', () => buildPaymentReminder(reminder({ amount: { ...money(30), error: 'read failed' } })), 'payment/invalid-reminder']
]) {
	test(`fix2501: ${label} refuses ${code}`, () => {
		assert.throws(build, (err) => err.code === code)
	})
}

test('fix2501 contrast: error-only update refuses payment/invalid-split-payment', () => {
	assert.throws(() => buildSplitPaymentUpdate({ error: 'read failed' }), (err) => err.code === 'payment/invalid-split-payment')
})
