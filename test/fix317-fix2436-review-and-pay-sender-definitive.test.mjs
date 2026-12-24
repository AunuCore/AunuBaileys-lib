// fix2436 (HB-975 addendum 121): a lawful review_and_pay
// sender or send slot carrying definitive failure fields
// was accepted and the send ran. It now refuses
// content/native-flow-no-sender before building or sending.
// Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendReviewAndPay } from '../dist/esm/services/native-flow.js'

const JID = '628123456789@s.whatsapp.net'
const INPUT = {
	currency: 'IDR',
	referenceId: 'ORDER-1',
	type: 'physical',
	items: [{ name: 'Kopi', amount: { value: 25000, offset: 1000 } }],
	paymentSettings: [{ identifier: 'merchant-001' }]
}
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2436 control: lawful sender sends', async () => {
	assert.deepEqual(await sendReviewAndPay({ send: async () => ({ id: 'M1' }) }, JID, INPUT), { id: 'M1' })
})

for (const [label, makeSender] of [
	['sender with an error field', (send) => ({ send, error: 'read failed' })],
	['send slot with acknowledged false', (send) => ({ send: withFields(send, { acknowledged: false }) })]
]) {
	test(`fix2436: ${label} refuses before sending`, async () => {
		let calls = 0
		const sender = makeSender(async () => { calls += 1 })
		await assert.rejects(sendReviewAndPay(sender, JID, INPUT), (err) => err.code === 'content/native-flow-no-sender')
		assert.equal(calls, 0)
	})
}

test('fix2436 contrast: error-only sender refuses content/native-flow-no-sender', async () => {
	await assert.rejects(sendReviewAndPay({ error: 'read failed' }, JID, INPUT), (err) => err.code === 'content/native-flow-no-sender')
})
