// fix2434 (HB-975 addendum 119): a lawful rich-menu sender
// or send slot carrying definitive failure fields was
// accepted and the send ran, on both surfaces. It now
// refuses content/rich-menu-invalid-sender before sending.
// Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RichMenuBuilder, sendRichMenu } from '../dist/esm/services/rich-menu.js'

const JID = '628123456789@s.whatsapp.net'
const SPEC = { body: { title: 'Pilih', buttons: ['A'] } }
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2434 control: lawful sender sends on both surfaces', async () => {
	let calls = 0
	const sender = { send: async () => { calls += 1; return { id: 'M1' } } }
	assert.ok((await sendRichMenu(sender, JID, SPEC)).protoBytes.length > 0)
	assert.deepEqual(await new RichMenuBuilder(sender).setBody(SPEC.body).send(JID), { id: 'M1' })
	assert.equal(calls, 2)
})

for (const [label, makeSender] of [
	['sender with an error field', (send) => ({ send, error: 'read failed' })],
	['send slot with acknowledged false', (send) => ({ send: withFields(send, { acknowledged: false }) })]
]) {
	test(`fix2434: sendRichMenu ${label} refuses before sending`, async () => {
		let calls = 0
		const sender = makeSender(async () => { calls += 1 })
		await assert.rejects(sendRichMenu(sender, JID, SPEC), (err) => err.code === 'content/rich-menu-invalid-sender')
		assert.equal(calls, 0)
	})

	test(`fix2434: RichMenuBuilder ${label} refuses before sending`, async () => {
		let calls = 0
		const sender = makeSender(async () => { calls += 1 })
		await assert.rejects(
			new RichMenuBuilder(sender).setBody(SPEC.body).send(JID),
			(err) => err.code === 'content/rich-menu-invalid-sender'
		)
		assert.equal(calls, 0)
	})
}

test('fix2434 contrast: error-only sender refuses content/rich-menu-invalid-sender', async () => {
	await assert.rejects(sendRichMenu({ error: 'read failed' }, JID, SPEC), (err) => err.code === 'content/rich-menu-invalid-sender')
})
