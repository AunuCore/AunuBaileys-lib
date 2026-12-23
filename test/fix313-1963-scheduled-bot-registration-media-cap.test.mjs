// fix1963 (HB-999 addendum 3): media inside a
// botPlatformRegistrationSuccess wrapper counted 0 toward the
// scheduled 1-media cap. It now recurses like botForwarded.

import assert from 'node:assert/strict'
import test from 'node:test'

import { countScheduledMedia, encodeScheduledMessage } from '../dist/esm/services/scheduled.js'

const album2 = { album: { items: [{ image: {} }, { image: {} }] } }
const wrap = (inner) => ({ botPlatformRegistrationSuccess: { message: inner } })

test('fix1963: wrapped media counts toward the cap', () => {
	assert.equal(countScheduledMedia(album2), 2)
	assert.equal(countScheduledMedia({ botForwarded: { message: album2 } }), 2)
	assert.equal(countScheduledMedia(wrap(album2)), 2)
	assert.equal(countScheduledMedia(wrap({ image: {} })), 1)
	assert.equal(countScheduledMedia(wrap(wrap(album2))), 2)
})

test('fix1963: scheduling a wrapped album refuses too-many-media', () => {
	const now = Math.floor(Date.now() / 1000)
	assert.throws(
		() => encodeScheduledMessage(
			{ chatId: '628222@s.whatsapp.net', content: wrap(album2), sendAtSeconds: now + 3600, nowSeconds: now },
			new Uint8Array(32)
		),
		(err) => err.code === 'scheduled/too-many-media'
	)
})

test('fix1963 control: a wrapped text counts 0 and a malformed wrapper refuses structured', () => {
	assert.equal(countScheduledMedia(wrap({ text: 'halo' })), 0)
	assert.throws(
		() => countScheduledMedia({ botPlatformRegistrationSuccess: { message: null } }),
		(err) => err.code === 'content/invalid-shape'
	)
})
