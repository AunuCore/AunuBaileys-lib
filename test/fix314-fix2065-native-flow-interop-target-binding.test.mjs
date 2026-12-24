// fix2065 (HB-858 addendum 33): sendReviewAndPay bound neither
// the interop server/device nor the target length, so a
// payment card reached the sender port addressed to ghost
// domains, unkeyable devices and 100.000-char servers.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendReviewAndPay } from '../dist/esm/services/native-flow.js'

const REVIEW = {
	currency: 'IDR',
	referenceId: 'ORDER-1',
	type: 'physical',
	items: [{ name: 'Kopi Susu', amount: { value: 25000, offset: 1000 } }],
	paymentSettings: [{ identifier: 'merchant-001' }],
	bodyText: 'pay now please'
}

for (const ghost of [
	'1-628222@newsletter',
	'1-628222@evil.example',
	'1-628222:999@interop',
	`1-628222@${'a'.repeat(100000)}`
]) {
	test(`fix2065: target ${ghost.slice(0, 32)} is refused before the sender`, async () => {
		const sent = []
		await assert.rejects(
			sendReviewAndPay(
				{
					send: async (jid) => {
						sent.push(jid)
					}
				},
				ghost,
				REVIEW
			),
			(err) => err.code === 'content/native-flow-invalid-target'
		)
		assert.deepEqual(sent, [])
	})
}

test('fix2065 control: interop and named-device interop targets send', async () => {
	const sent = []
	const sender = {
		send: async (jid) => {
			sent.push(jid)
		}
	}
	await sendReviewAndPay(sender, '1-628222@interop', REVIEW)
	await sendReviewAndPay(sender, '1-628222:5@interop', REVIEW)
	assert.deepEqual(sent, ['1-628222@interop', '1-628222:5@interop'])
})
