// fix2435 (HB-975 addendum 120): lawful review_and_pay
// builder input/items/item/amount/messageParamsJson
// carrying definitive failure fields still built, the
// field serialising into the wire params. It now refuses
// the review-pay verdict of its path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildReviewAndPayMessage } from '../dist/esm/services/native-flow.js'

const input = () => ({
	currency: 'IDR',
	referenceId: 'ORDER-1',
	type: 'physical',
	items: [{ name: 'Kopi', amount: { value: 25000, offset: 1000 } }],
	paymentSettings: [{ identifier: 'merchant-001' }]
})
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2435 control: lawful input builds', () => {
	const built = buildReviewAndPayMessage({ ...input(), messageParamsJson: { note: 'ok' } })
	assert.equal(built.payload.reference_id, 'ORDER-1')
	assert.ok(built.protoBytes.length > 0)
	assert.equal(buildReviewAndPayMessage({ ...input(), error: '' }).payload.currency, 'IDR')
})

for (const [label, mutate, code] of [
	['input with an error field', (i) => ({ ...i, error: 'read failed' }), 'content/review-pay-invalid-currency'],
	['input with acknowledged false', (i) => ({ ...i, acknowledged: false }), 'content/review-pay-invalid-currency'],
	['items list with an error field', (i) => { i.items = withFields([...i.items], { error: 'read failed' }); return i }, 'content/review-pay-invalid-order'],
	['item entry with an error field', (i) => { i.items = [{ ...i.items[0], error: 'read failed' }]; return i }, 'content/review-pay-invalid-order'],
	['item amount with an error field', (i) => { i.items = [{ name: 'Kopi', amount: { value: 25000, offset: 1000, error: 'read failed' } }]; return i }, 'content/review-pay-invalid-amount'],
	['messageParamsJson with an error field', (i) => ({ ...i, messageParamsJson: { note: 'ok', error: 'read failed' } }), 'content/native-flow-invalid-message-params']
]) {
	test(`fix2435: ${label} refuses ${code}`, () => {
		assert.throws(() => buildReviewAndPayMessage(mutate(input())), (err) => err.code === code)
	})
}

test('fix2435 contrast: error-only input refuses content/review-pay-invalid-currency', () => {
	assert.throws(() => buildReviewAndPayMessage({ error: 'read failed' }), (err) => err.code === 'content/review-pay-invalid-currency')
})
