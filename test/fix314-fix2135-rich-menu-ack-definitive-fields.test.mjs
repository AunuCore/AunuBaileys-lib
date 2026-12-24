// fix2135 (HB-676 addendum 254): both rich-menu send arms
// read a definitive record ack ({acknowledged:false} or a
// non-empty error) as delivered — the builder arm even
// echoed the refusal record to the caller as its result.
// It now refuses rich-menu-send-failed on both arms;
// void/plain/empty-error records stay lawful and a throwing
// field getter refuses structured. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RichMenuBuilder, sendRichMenu } from '../dist/esm/services/rich-menu.js'

const PEER = '628222@s.whatsapp.net'
const SPEC = { body: { title: 'Menu', buttons: ['Satu'] } }

const throwingAck = () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	return ack
}

const makeBuilder = (ack) =>
	new RichMenuBuilder({ send: async () => ack }).setBody({ title: 'Pilih', buttons: ['A'] })

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['error-object', { error: { code: 'x' } }],
	['throwing-acknowledged-getter', throwingAck()]
]) {
	test(`fix2135: a builder sender ack of ${label} refuses rich-menu-send-failed`, async () => {
		await assert.rejects(makeBuilder(ack).send(PEER), (err) => err.code === 'content/rich-menu-send-failed')
	})

	test(`fix2135: a sendRichMenu sender ack of ${label} refuses rich-menu-send-failed`, async () => {
		await assert.rejects(
			sendRichMenu({ send: async () => ack }, PEER, SPEC),
			(err) => err.code === 'content/rich-menu-send-failed'
		)
	})
}

test('fix2135 control: void, plain and empty-error acks stay lawful on both arms', async () => {
	for (const ack of [undefined, {}, { id: 'M1' }, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
		assert.deepEqual(await makeBuilder(ack).send(PEER), ack)
		const built = await sendRichMenu({ send: async () => ack }, PEER, SPEC)
		assert.ok(built.content)
	}
})
