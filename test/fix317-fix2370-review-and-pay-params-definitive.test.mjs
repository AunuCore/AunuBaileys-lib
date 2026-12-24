// fix2370 (HB-975 addendum 114): review_and_pay params
// material (params record, order, items, item, amount,
// payment settings) carrying the definitive failure fields
// was still accepted although the params read was stated
// failed. It now refuses the review-pay-* verdict of its
// own path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { validateReviewAndPayParams } from '../dist/esm/services/native-flow.js'

const withFields = (value, fields) => Object.assign(value, fields)
const amount = (value) => ({ value, offset: 100 })
const params = () => ({
	currency: 'IDR',
	reference_id: 'R1',
	type: 'physical',
	order: {
		items: [{ name: 'a', amount: amount(100) }],
		subtotal: amount(100),
		total_amount: amount(100)
	},
	payment_settings: [{ identifier: 'merchant-1' }]
})

test('fix2370 control: lawful params validate', () => {
	assert.equal(validateReviewAndPayParams(params()).reference_id, 'R1')
	assert.equal(validateReviewAndPayParams({ ...params(), error: '' }).reference_id, 'R1')
})

for (const [label, mutate, code] of [
	['params record with an error field', (p) => ({ ...p, error: 'read failed' }), 'content/review-pay-invalid-currency'],
	['params record with acknowledged false', (p) => ({ ...p, acknowledged: false }), 'content/review-pay-invalid-currency'],
	['order with an error field', (p) => { p.order = { ...p.order, error: 'read failed' }; return p }, 'content/review-pay-invalid-order'],
	['items array with an error field', (p) => { p.order.items = withFields([...p.order.items], { error: 'read failed' }); return p }, 'content/review-pay-invalid-order'],
	['item entry with acknowledged false', (p) => { p.order.items = [{ ...p.order.items[0], acknowledged: false }]; return p }, 'content/review-pay-invalid-order'],
	['item amount with an error field', (p) => { p.order.items = [{ name: 'a', amount: { ...amount(100), error: 'read failed' } }]; return p }, 'content/review-pay-invalid-amount'],
	['subtotal amount with an error field', (p) => { p.order.subtotal = { ...amount(100), error: 'read failed' }; return p }, 'content/review-pay-invalid-amount'],
	['payment settings array with an error field', (p) => { p.payment_settings = withFields([...p.payment_settings], { error: 'read failed' }); return p }, 'content/review-pay-invalid-payment-settings'],
	['payment settings entry with an error field', (p) => { p.payment_settings = [{ identifier: 'merchant-1', error: 'read failed' }]; return p }, 'content/review-pay-invalid-payment-settings'],
	['payment settings record with acknowledged false', (p) => { p.payment_settings = { identifier: 'merchant-1', acknowledged: false }; return p }, 'content/review-pay-invalid-payment-settings']
]) {
	test(`fix2370: ${label} refuses ${code}`, () => {
		assert.throws(() => validateReviewAndPayParams(mutate(params())), (err) => err.code === code)
	})
}

test('fix2370 contrast: error-only params refuse review-pay-invalid-currency', () => {
	assert.throws(() => validateReviewAndPayParams({ error: 'read failed' }), (err) => err.code === 'content/review-pay-invalid-currency')
})
