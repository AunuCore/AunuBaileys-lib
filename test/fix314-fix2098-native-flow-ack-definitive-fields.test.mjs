// fix2098 (HB-676 addendum 241): sendReviewAndPay judged
// only primitive/array acks, so a record answering
// acknowledged:false or a non-empty error resolved the
// payment card as sent. It now refuses
// native-flow-sender-failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendReviewAndPay } from '../dist/esm/services/native-flow.js'

const PEER = '628222@s.whatsapp.net'
const REVIEW = {
	currency: 'IDR',
	referenceId: 'ORDER-1',
	type: 'physical',
	items: [{ name: 'Kopi Susu', amount: { value: 25000, offset: 1000 } }],
	paymentSettings: [{ identifier: 'merchant-001' }],
	bodyText: 'pay now please'
}

const throwingAck = {}
Object.defineProperty(throwingAck, 'error', {
	get() {
		throw new Error('boom')
	}
})

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['error-record', { error: { code: 'refused' } }],
	['throwing-error-getter', throwingAck]
]) {
	test(`fix2098: a review-and-pay sender ack of ${label} refuses native-flow-sender-failed`, async () => {
		await assert.rejects(
			sendReviewAndPay({ send: async () => ack }, PEER, REVIEW),
			(err) => err.code === 'content/native-flow-sender-failed'
		)
	})
}

test('fix2098 control: void, plain-object, acknowledged-true and empty-error acks still resolve', async () => {
	assert.equal(await sendReviewAndPay({ send: async () => {} }, PEER, REVIEW), undefined)
	assert.deepEqual(await sendReviewAndPay({ send: async () => ({ id: 'M2' }) }, PEER, REVIEW), { id: 'M2' })
	assert.deepEqual(await sendReviewAndPay({ send: async () => ({ acknowledged: true }) }, PEER, REVIEW), { acknowledged: true })
	assert.deepEqual(await sendReviewAndPay({ send: async () => ({ error: '' }) }, PEER, REVIEW), { error: '' })
})
