// fix1940 (HB-746 addendum 6): the keep binding's interop
// arm checked no server and no device, so ghost keep keys
// (interop-shaped user on channel/group/broadcast/foreign
// domains, device :999) reached the port verbatim, while a
// lawful interop participant was refused outright. Both
// arms now bind like fix1773. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { validateKeepMessageKey } from '../dist/esm/services/relay-extras.js'

const keyWithChat = (chat) => ({ chat, id: 'M1' })

for (const chat of [
	'1-628222@newsletter',
	'1-628222@evil.example',
	'1-628222@broadcast',
	'1-628222:999@interop'
]) {
	test(`fix1940: a ghost interop keep chat ${chat} refuses`, () => {
		assert.throws(() => validateKeepMessageKey(keyWithChat(chat)), (err) => err.code === 'service/keep-in-chat-invalid-key')
	})
}

test('fix1940: a lawful interop chat and participant state whole', () => {
	const key = validateKeepMessageKey({ chat: '1-628222@interop', id: 'M1', participant: '1-628333@interop' })
	assert.equal(key.chat, '1-628222@interop')
	assert.equal(key.participant, '1-628333@interop')
	const device = validateKeepMessageKey({ chat: '1-628222:5@interop', id: 'M1', participant: '1-628333:5@s.whatsapp.net' })
	assert.equal(device.participant, '1-628333:5@s.whatsapp.net')
})

test('fix1940 control: plain peer and group keep keys still validate', () => {
	assert.equal(validateKeepMessageKey(keyWithChat('628222@s.whatsapp.net')).chat, '628222@s.whatsapp.net')
	assert.equal(validateKeepMessageKey({ chat: '120363333@g.us', id: 'M1', participant: '628222@s.whatsapp.net' }).chat, '120363333@g.us')
	// The dash form on g.us is the legacy creator-timestamp
	// group spelling, judged by the group arm itself.
	assert.equal(validateKeepMessageKey(keyWithChat('1-628222@g.us')).chat, '1-628222@g.us')
	assert.throws(
		() => validateKeepMessageKey({ chat: '628222@s.whatsapp.net', id: 'M1', participant: '1-628333@newsletter' }),
		(err) => err.code === 'service/keep-in-chat-invalid-key',
		'a ghost interop participant refuses'
	)
})
