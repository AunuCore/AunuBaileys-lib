// fix2004 (HB-676 addendum 215): sendViaPort judged only
// false/null, so a primitive/array sender ack read as a landed
// handoff. It now refuses service/sender-failed; void/object
// acks stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendViewOnceText } from '../dist/esm/services/relay-extras.js'

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2004: a view-once sender ack of ${String(ack)} refuses sender-failed`, async () => {
		await assert.rejects(
			sendViewOnceText(async () => ack, '628111@s.whatsapp.net', 'halo'),
			(err) => err.code === 'service/sender-failed'
		)
	})
}

test('fix2004 control: void and object acks still send', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const built = await sendViewOnceText(async () => ack, '628111@s.whatsapp.net', 'halo')
		assert.ok(built.protoBytes.length > 0)
	}
})
