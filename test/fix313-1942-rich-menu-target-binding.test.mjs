// fix1942 (HB-858 addendum 30): the rich-menu send-target copy
// only tested digit user parts, so ghosts reached the sender
// verbatim and lawful dash-group/interop targets were refused.
// It now mirrors the send-path binding. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { sendRichMenu } from '../dist/esm/services/rich-menu.js'

const SPEC = { body: { title: 'Menu', buttons: ['Satu'] } }

for (const ghost of [
	'0@s.whatsapp.net',
	`${'1'.repeat(40)}@s.whatsapp.net`,
	'628222:999@s.whatsapp.net',
	'120363999:5@newsletter',
	'120363000000000000:5@g.us',
	'status@broadcast',
	'999@evil.example'
]) {
	test(`fix1942: ghost target ${ghost.slice(0, 24)} is refused before the sender`, async () => {
		let sent = 0
		await assert.rejects(
			sendRichMenu({ send: async () => { sent += 1 } }, ghost, SPEC),
			(err) => err.code === 'content/rich-menu-invalid-spec'
		)
		assert.equal(sent, 0)
	})
}

test('fix1942 control: peer, dash group, interop, newsletter and keyable device targets send', async () => {
	for (const target of [
		'628222@s.whatsapp.net',
		'628222:5@s.whatsapp.net',
		'120363000000000000-1234567890@g.us',
		'1-628222@interop',
		'120363999@newsletter'
	]) {
		let sentTo
		const built = await sendRichMenu({ send: async (jid) => { sentTo = jid } }, target, SPEC)
		assert.ok(built.content, target)
		assert.equal(sentTo, target)
	}
})
