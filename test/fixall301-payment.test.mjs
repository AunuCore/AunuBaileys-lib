// Fix-All 3.0.1 regression tests for D-1475-C: the payment reminder +
// split-payment builders in src/services/payment.ts.
//
// Honest-shape note (verified by grep before implementation):
// spec/content-catalog.md has 0 hits for payment/reminder/split and
// src/services/message-proto.ts carries no native payment, payment
// invite or reminder field. The builders therefore ride the shapes
// this tree does encode: money follows the product shape's
// currencyCode + amount1000 convention, and the payment payloads ride
// the interactive shape (message field 45) as structured JSON in its
// params slot, so every builder output round-trips through
// buildMessageProto -> parseMessageProto -> readPaymentContent.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	PAYMENT_FIELD_OFFSET,
	REMINDER_FREQUENCIES,
	REMINDER_STATUSES,
	SPLIT_PAYMENT_STATUSES,
	buildPaymentReminder,
	buildSplitPayment,
	buildSplitPaymentUpdate,
	isReminderFrequency,
	isReminderStatus,
	isSplitPaymentStatus,
	money,
	readMoney,
	readPaymentContent
} from '../dist/esm/services/payment.js'

const isPaymentError = (code) => (err) => err instanceof KernelError && err.code === code

const roundTrip = (content) => {
	const bytes = buildMessageProto(content)
	const parsed = parseMessageProto(bytes)
	return readPaymentContent(parsed.content)
}

// ---- money / readMoney -------------------------------------------------------

test('money builds the tree money shape (currencyCode + amount1000)', () => {
	assert.deepEqual(money(50, 'IDR'), { currencyCode: 'IDR', amount1000: 50000 })
	assert.deepEqual(money(12.5, 'USD'), { currencyCode: 'USD', amount1000: 12500 })
	assert.deepEqual(money(0.001, 'EUR'), { currencyCode: 'EUR', amount1000: 1 })
	assert.deepEqual(money(0, 'IDR'), { currencyCode: 'IDR', amount1000: 0 })
})

test('money rejects damaged amounts and currencies with structured errors', () => {
	for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.0001, 0.0009]) {
		assert.throws(() => money(bad, 'IDR'), isPaymentError('payment/invalid-money'), `amount ${bad}`)
	}

	for (const bad of ['', 'id', 'ID', 'IDRX', 'I1R', 42, undefined]) {
		assert.throws(() => money(10, bad), isPaymentError('payment/invalid-money'), `currency ${String(bad)}`)
	}

	assert.throws(() => money('50', 'IDR'), isPaymentError('payment/invalid-money'))
})

test('readMoney round-trips money() output and the product money shape', () => {
	const built = money(75.25, 'IDR')
	assert.deepEqual(readMoney(built), built)
	assert.deepEqual(readMoney({ currencyCode: 'IDR', priceAmount1000: 75250 }), built)
	assert.deepEqual(readMoney({ currency: 'IDR', amount: 75.25 }), built)
	assert.deepEqual(readMoney({ currencyCode: 'IDR', amount1000: 75250 }), built)
})

test('readMoney rejects damaged shapes with structured errors', () => {
	const badInputs = [
		undefined,
		null,
		'IDR 50',
		{},
		{ currencyCode: 'IDR' },
		{ currencyCode: 'IDR', amount1000: -5 },
		{ currencyCode: 'IDR', amount1000: 1.5 },
		{ currencyCode: 'IDR', amount1000: Number.NaN },
		{ currencyCode: 'idr', amount1000: 5000 },
		{ currencyCode: 'IDR', amount: -1 },
		{ currencyCode: 'IDR', amount: 1.2345 }
	]
	for (const bad of badInputs) {
		assert.throws(() => readMoney(bad), isPaymentError('payment/invalid-money'), JSON.stringify(bad))
	}
})

// ---- enums -------------------------------------------------------------------

test('enums expose exactly the valid values, offset by the payment field offset', () => {
	assert.equal(PAYMENT_FIELD_OFFSET, 1000)
	assert.deepEqual([...SPLIT_PAYMENT_STATUSES], ['pending', 'partially-paid', 'paid', 'cancelled', 'expired'])
	assert.deepEqual([...REMINDER_FREQUENCIES], ['once', 'daily', 'weekly', 'monthly'])
	assert.deepEqual([...REMINDER_STATUSES], ['scheduled', 'sent', 'cancelled', 'completed'])
	for (const value of SPLIT_PAYMENT_STATUSES) {
		assert.equal(isSplitPaymentStatus(value), true)
	}

	for (const value of REMINDER_FREQUENCIES) {
		assert.equal(isReminderFrequency(value), true)
	}

	for (const value of REMINDER_STATUSES) {
		assert.equal(isReminderStatus(value), true)
	}

	assert.equal(isSplitPaymentStatus('done'), false)
	assert.equal(isSplitPaymentStatus(1000), false)
	assert.equal(isReminderFrequency('yearly'), false)
	assert.equal(isReminderStatus('pending'), false)
	assert.equal(isReminderStatus(undefined), false)
})

// ---- buildSplitPayment ---------------------------------------------------------

const splitInput = () => ({
	requestId: 'split-1',
	title: 'Dinner split',
	total: money(90, 'IDR'),
	participants: [
		{ participant: '628111@s.whatsapp.net', amount: money(30, 'IDR') },
		{ participant: '628222@s.whatsapp.net', amount: money(60, 'IDR') }
	],
	note: 'Pay your share please'
})

test('buildSplitPayment encodes and decodes through the tree proto path', () => {
	const built = buildSplitPayment(splitInput())
	assert.equal(built.payload.kind, 'split-payment')
	assert.equal(built.payload.status, 'pending')
	assert.equal(built.payload.statusCode, PAYMENT_FIELD_OFFSET + 0)
	const decoded = roundTrip(built.content)
	assert.deepEqual(decoded, built.payload)
})

test('buildSplitPayment rejects damaged input with structured errors', () => {
	assert.throws(() => buildSplitPayment(undefined), isPaymentError('payment/invalid-split-payment'))
	assert.throws(() => buildSplitPayment({ ...splitInput(), requestId: '' }), isPaymentError('payment/invalid-split-payment'))
	assert.throws(() => buildSplitPayment({ ...splitInput(), participants: [] }), isPaymentError('payment/invalid-split-payment'))
	// Shares must add up to the total.
	assert.throws(
		() => buildSplitPayment({ ...splitInput(), participants: [{ participant: '628111@s.whatsapp.net', amount: money(10, 'IDR') }] }),
		isPaymentError('payment/invalid-split-payment')
	)
	// Duplicate participants are rejected.
	assert.throws(
		() =>
			buildSplitPayment({
				...splitInput(),
				participants: [
					{ participant: '628111@s.whatsapp.net', amount: money(45, 'IDR') },
					{ participant: '628111@s.whatsapp.net', amount: money(45, 'IDR') }
				]
			}),
		isPaymentError('payment/invalid-split-payment')
	)
	// Mixed currencies are rejected.
	assert.throws(
		() =>
			buildSplitPayment({
				...splitInput(),
				participants: [
					{ participant: '628111@s.whatsapp.net', amount: money(30, 'USD') },
					{ participant: '628222@s.whatsapp.net', amount: money(60, 'IDR') }
				]
			}),
		isPaymentError('payment/invalid-split-payment')
	)
	// Zero-value shares and totals are rejected.
	assert.throws(
		() => buildSplitPayment({ ...splitInput(), total: money(0, 'IDR') }),
		isPaymentError('payment/invalid-split-payment')
	)
	// A damaged status is rejected through the enum guard.
	assert.throws(() => buildSplitPayment({ ...splitInput(), status: 'done' }), isPaymentError('payment/invalid-status'))
	// Damaged timestamps are rejected at the boundary.
	assert.throws(
		() => buildSplitPayment({ ...splitInput(), expiresAt: Number.NaN }),
		isPaymentError('payment/invalid-split-payment')
	)
})

// ---- buildSplitPaymentUpdate ---------------------------------------------------

test('buildSplitPaymentUpdate encodes and decodes through the tree proto path', () => {
	const built = buildSplitPaymentUpdate({
		requestId: 'split-1',
		status: 'partially-paid',
		participant: '628111@s.whatsapp.net',
		amount: money(30, 'IDR'),
		note: 'First share received'
	})
	assert.equal(built.payload.kind, 'split-payment-update')
	assert.equal(built.payload.statusCode, PAYMENT_FIELD_OFFSET + 1)
	assert.deepEqual(roundTrip(built.content), built.payload)
})

test('buildSplitPaymentUpdate rejects damaged input with structured errors', () => {
	assert.throws(() => buildSplitPaymentUpdate({ requestId: 'split-1' }), isPaymentError('payment/invalid-split-payment'))
	assert.throws(
		() => buildSplitPaymentUpdate({ requestId: 'split-1', status: 'unknown' }),
		isPaymentError('payment/invalid-status')
	)
	assert.throws(
		() => buildSplitPaymentUpdate({ requestId: '', status: 'paid' }),
		isPaymentError('payment/invalid-split-payment')
	)
	assert.throws(
		() => buildSplitPaymentUpdate({ requestId: 'split-1', status: 'paid', amount: { currencyCode: 'IDR', amount1000: -1 } }),
		isPaymentError('payment/invalid-money')
	)
})

// ---- buildPaymentReminder --------------------------------------------------------

test('buildPaymentReminder encodes and decodes through the tree proto path', () => {
	const built = buildPaymentReminder({
		referenceId: 'invoice-7',
		amount: money(150, 'IDR'),
		frequency: 'weekly',
		recipient: '628111@s.whatsapp.net',
		dueAt: 1735689600, // epoch seconds; HB-974 add. 46 ceiling domain (batch 3.0.24)
		note: 'Subscription renewal'
	})
	assert.equal(built.payload.kind, 'payment-reminder')
	assert.equal(built.payload.status, 'scheduled')
	assert.equal(built.payload.frequencyCode, PAYMENT_FIELD_OFFSET + 2)
	assert.deepEqual(roundTrip(built.content), built.payload)
})

test('buildPaymentReminder rejects damaged input with structured errors', () => {
	const base = { referenceId: 'invoice-7', amount: money(150, 'IDR'), frequency: 'weekly' }
	assert.throws(() => buildPaymentReminder({ ...base, frequency: 'yearly' }), isPaymentError('payment/invalid-reminder'))
	assert.throws(() => buildPaymentReminder({ ...base, status: 'pending' }), isPaymentError('payment/invalid-status'))
	assert.throws(() => buildPaymentReminder({ ...base, referenceId: '' }), isPaymentError('payment/invalid-reminder'))
	assert.throws(() => buildPaymentReminder({ ...base, amount: money(0, 'IDR') }), isPaymentError('payment/invalid-reminder'))
	assert.throws(() => buildPaymentReminder({ ...base, dueAt: -1 }), isPaymentError('payment/invalid-reminder'))
	assert.throws(() => buildPaymentReminder(undefined), isPaymentError('payment/invalid-reminder'))
})

// ---- readPaymentContent ----------------------------------------------------------

test('readPaymentContent rejects non-payment content with structured errors', () => {
	assert.throws(() => readPaymentContent({ text: 'hello' }), isPaymentError('payment/invalid-payload'))
	assert.throws(() => readPaymentContent({ interactive: { bodyText: 'no params' } }), isPaymentError('payment/invalid-payload'))
	assert.throws(
		() => readPaymentContent({ interactive: { bodyText: 'x', messageParamsJson: '{not json' } }),
		isPaymentError('payment/invalid-payload')
	)
	assert.throws(
		() => readPaymentContent({ interactive: { bodyText: 'x', messageParamsJson: '{"kind":"other","version":1}' } }),
		isPaymentError('payment/invalid-payload')
	)
	assert.throws(() => readPaymentContent(undefined), isPaymentError('payment/invalid-payload'))
})
