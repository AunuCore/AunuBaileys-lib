// fix2097 (HB-676 addendum 240): builder surfaces judged
// only primitive/array acks, so a record answering
// acknowledged:false or a non-empty error resolved as
// delivered and echoed to the caller. It now refuses
// builder-sender-failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ButtonBuilder } from '../dist/esm/services/message-builder.js'

const PEER = '628222@s.whatsapp.net'
const makeBuilder = (ack) => new ButtonBuilder({ send: async () => ack })
	.setBody('Pilih aksi.')
	.addReply('Ping', 'ping')

const throwingAck = {}
Object.defineProperty(throwingAck, 'acknowledged', {
	get() {
		throw new Error('boom')
	}
})

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['error-record', { error: { code: 'refused' } }],
	['throwing-acknowledged-getter', throwingAck]
]) {
	test(`fix2097: a builder sender ack of ${label} refuses builder-sender-failed`, async () => {
		await assert.rejects(makeBuilder(ack).send(PEER), (err) => err.code === 'content/builder-sender-failed')
	})
}

test('fix2097 control: void, plain-object, acknowledged-true and empty-error acks still resolve', async () => {
	assert.equal(await makeBuilder(undefined).send(PEER), undefined)
	assert.deepEqual(await makeBuilder({ id: 'M1' }).send(PEER), { id: 'M1' })
	assert.deepEqual(await makeBuilder({ acknowledged: true }).send(PEER), { acknowledged: true })
	assert.deepEqual(await makeBuilder({ error: '' }).send(PEER), { error: '' })
})
