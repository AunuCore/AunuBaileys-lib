// fix2025 (HB-676 addendum 226): sendRichMenu judged only
// a false/null sender ack — a primitive/array ack resolved
// the built menu as delivered. Only a void or non-array
// object ack is lawful now; every other ack refuses
// content/rich-menu-send-failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendRichMenu } from '../dist/esm/services/rich-menu.js'

const PEER = '628222@s.whatsapp.net'
const SPEC = { body: { title: 'Menu', buttons: ['Satu'] } }
const label = (ack) => (Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`)

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2025: a sender ack of ${label(ack)} refuses rich-menu-send-failed`, async () => {
		await assert.rejects(
			sendRichMenu({ send: async () => ack }, PEER, SPEC),
			(err) => err.code === 'content/rich-menu-send-failed'
		)
	})
}

test('fix2025 control: void and object sender acks still resolve the built menu', async () => {
	const voidBuilt = await sendRichMenu({ send: async () => undefined }, PEER, SPEC)
	assert.ok(voidBuilt.content)
	const objectBuilt = await sendRichMenu({ send: async () => ({ id: 'M1' }) }, PEER, SPEC)
	assert.ok(objectBuilt.content)
})
