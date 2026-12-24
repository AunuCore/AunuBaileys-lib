// fix2500 (HB-982 addendum 271): a lawful split-payment
// request carrying the definitive failure fields at the
// input, total, participants, entry or amount layers
// still built into an outgoing interactive payload
// although the read was stated failed. Each layer now
// refuses its own path verdict. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildEqualSplitPayment, buildSplitPayment, readMoney } from '../dist/esm/services/payment.js'

const money = (major) => ({ currencyCode: 'IDR', amount1000: major * 1000 })
const split = (extra = {}) => ({
	requestId: 'split-1',
	total: money(90),
	participants: [
		{ participant: '628111@s.whatsapp.net', amount: money(30) },
		{ participant: '628222@s.whatsapp.net', amount: money(60) }
	],
	...extra
})
const equal = (extra = {}) => ({ requestId: 'split-1', total: money(90), participants: ['628111@s.whatsapp.net', '628222@s.whatsapp.net'], ...extra })

test('fix2500 control: lawful split and equal-split build, empty spellings stay non-definitive', () => {
	assert.equal(buildSplitPayment(split()).payload.total.amount1000, 90_000)
	assert.equal(buildSplitPayment({ ...split(), error: '', errors: [], acknowledged: true }).payload.total.amount1000, 90_000)
	assert.equal(buildEqualSplitPayment(equal()).payload.participants.length, 2)
	assert.deepEqual(readMoney(money(90)), money(90))
})

for (const [label, build, code] of [
	['split input with an error field', () => buildSplitPayment(split({ error: 'read failed' })), 'payment/invalid-split-payment'],
	['split total with acknowledged false', () => buildSplitPayment(split({ total: { ...money(90), acknowledged: false } })), 'payment/invalid-split-payment'],
	['participants array with an error field', () => buildSplitPayment(split({ participants: Object.assign([...split().participants], { error: 'read failed' }) })), 'payment/invalid-split-payment'],
	['participant entry with an error field', () => buildSplitPayment(split({ participants: [{ ...split().participants[0], error: 'read failed' }, split().participants[1]] })), 'payment/invalid-split-payment'],
	['participant amount with errors', () => buildSplitPayment(split({ participants: [{ participant: '628111@s.whatsapp.net', amount: { ...money(30), errors: ['read failed'] } }, split().participants[1]] })), 'payment/invalid-split-payment'],
	['equal-split input with an error field', () => buildEqualSplitPayment(equal({ error: 'read failed' })), 'payment/invalid-split-payment'],
	['equal-split total with an error field', () => buildEqualSplitPayment(equal({ total: { ...money(90), error: 'read failed' } })), 'payment/invalid-split-payment'],
	['equal-split participants array with acknowledged false', () => buildEqualSplitPayment(equal({ participants: Object.assign([...equal().participants], { acknowledged: false }) })), 'payment/invalid-split-payment'],
	['readMoney value with an error field', () => readMoney({ ...money(90), error: 'read failed' }), 'payment/invalid-money']
]) {
	test(`fix2500: ${label} refuses ${code}`, () => {
		assert.throws(build, (err) => err.code === code)
	})
}

test('fix2500 contrast: error-only split input refuses payment/invalid-split-payment', () => {
	assert.throws(() => buildSplitPayment({ error: 'read failed' }), (err) => err.code === 'payment/invalid-split-payment')
})
