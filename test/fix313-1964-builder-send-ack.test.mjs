// fix1964 (HB-676 addendum 201): builder sendVia and
// sendReviewAndPay discarded the sender ack, so a false/null
// or primitive/array "not sent" verdict resolved as delivered.
// Void/object acks stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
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
const makeBuilder = (ack) => new ButtonBuilder({ send: async () => ack })
	.setBody('Pilih aksi.')
	.addReply('Ping', 'ping')

for (const ack of [false, null, 0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix1964: a builder sender ack of ${String(ack)} refuses builder-sender-failed`, async () => {
		await assert.rejects(makeBuilder(ack).send(PEER), (err) => err.code === 'content/builder-sender-failed')
	})

	test(`fix1964: a review-and-pay sender ack of ${String(ack)} refuses native-flow-sender-failed`, async () => {
		await assert.rejects(
			sendReviewAndPay({ send: async () => ack }, PEER, REVIEW),
			(err) => err.code === 'content/native-flow-sender-failed'
		)
	})
}

test('fix1964 control: void and object acks still resolve', async () => {
	assert.equal(await makeBuilder(undefined).send(PEER), undefined)
	assert.deepEqual(await makeBuilder({ id: 'M1' }).send(PEER), { id: 'M1' })
	assert.equal(await sendReviewAndPay({ send: async () => {} }, PEER, REVIEW), undefined)
	assert.deepEqual(await sendReviewAndPay({ send: async () => ({ id: 'M2' }) }, PEER, REVIEW), { id: 'M2' })
})

test('fix1964 control: a throwing sender keeps the structured failure', async () => {
	const throwing = new ButtonBuilder({ send: async () => { throw new Error('boom') } })
		.setBody('Pilih aksi.')
		.addReply('Ping', 'ping')
	await assert.rejects(throwing.send(PEER), (err) => err.code === 'content/builder-sender-failed')
})

// fix1964 third arm (parent): RichMenuBuilder.send judged
// nothing either; a primitive/array ack now refuses
// rich-menu-send-failed, void/object stay lawful.
import { RichMenuBuilder } from '../dist/esm/services/rich-menu.js'

const makeRichMenu = (ack) => new RichMenuBuilder({ send: async () => ack })
	.setBody({ title: 'Pilih', buttons: ['A'] })

for (const ack of [false, null, 0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix1964: a rich-menu builder sender ack of ${String(ack)} refuses rich-menu-send-failed`, async () => {
		await assert.rejects(makeRichMenu(ack).send(PEER), (err) => err.code === 'content/rich-menu-send-failed')
	})
}

test('fix1964 control: void and object rich-menu builder acks stay lawful', async () => {
	assert.equal(await makeRichMenu(undefined).send(PEER), undefined)
	assert.deepEqual(await makeRichMenu({ id: 'x' }).send(PEER), { id: 'x' })
})
