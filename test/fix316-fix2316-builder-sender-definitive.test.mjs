// fix2316 (HB-975 addendum 108): a lawful builder sender
// object or send function carrying definitive failure
// fields was accepted at the shared sendVia gate (AIRich,
// Button, ButtonV2, Carousel). It now refuses
// builder-invalid-sender before any send. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AIRichBuilder, ButtonBuilder, ButtonV2Builder, CarouselBuilder } from '../dist/esm/services/message-builder.js'

const PEER = '628222@s.whatsapp.net'
const withFields = (value, fields) => Object.assign(value, fields)

const builders = [
	['AIRich', (sender) => new AIRichBuilder(sender).addText('Jawaban kaya')],
	['Button', (sender) => new ButtonBuilder(sender).setBody('Pilih aksi.').addReply('Ping', 'ping')],
	['ButtonV2', (sender) => new ButtonV2Builder(sender).setBody('Pilih satu').addButton('Satu', 's1')],
	['Carousel', (sender) => new CarouselBuilder(sender).setBody('Geser').addCard([
		new ButtonBuilder().setImage('https://mmg.whatsapp.net/i.png').setBody('Kartu satu').addReply('Buka', 'k1').toCard()
	])]
]

for (const [label, make] of builders) {
	test(`fix2316 control: a lawful ${label} sender sends`, async () => {
		assert.deepEqual(await make({ send: async () => ({ acknowledged: true }) }).send(PEER), { acknowledged: true })
	})

	test(`fix2316: a ${label} sender object with an error field refuses builder-invalid-sender`, async () => {
		let sends = 0
		const sender = withFields({ send: async () => { sends += 1 } }, { error: 'sender read failed' })
		await assert.rejects(make(sender).send(PEER), (err) => err.code === 'content/builder-invalid-sender')
		assert.equal(sends, 0)
	})

	test(`fix2316: a ${label} send function with acknowledged false refuses builder-invalid-sender`, async () => {
		let sends = 0
		const send = withFields(async () => { sends += 1 }, { acknowledged: false })
		await assert.rejects(make({ send }).send(PEER), (err) => err.code === 'content/builder-invalid-sender')
		assert.equal(sends, 0)
	})
}
