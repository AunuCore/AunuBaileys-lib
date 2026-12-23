// fix1919 (HB-676 addendum 192): sendRichMenu discarded the
// sender ack, so a sender answering false/null resolved the
// built menu as delivered. A false/null ack now refuses
// rich-menu-send-failed; void and object acks stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendRichMenu } from '../dist/esm/services/rich-menu.js'

const PEER = '628222@s.whatsapp.net'
const SPEC = { body: { title: 'Menu', buttons: ['Satu'] } }

for (const ack of [false, null]) {
	test(`fix1919: a sender ack of ${String(ack)} refuses rich-menu-send-failed`, async () => {
		await assert.rejects(
			sendRichMenu({ send: async () => ack }, PEER, SPEC),
			(err) => err.code === 'content/rich-menu-send-failed'
		)
	})
}

test('fix1919 control: void and object sender acks still resolve the built menu', async () => {
	const voidBuilt = await sendRichMenu({ send: async () => undefined }, PEER, SPEC)
	assert.ok(voidBuilt.content)
	const objectBuilt = await sendRichMenu({ send: async () => ({ id: 'M1' }) }, PEER, SPEC)
	assert.ok(objectBuilt.content)
})
