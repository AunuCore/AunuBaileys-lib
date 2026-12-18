// fix1364-scheduled-botforwarded-media-count.test.mjs —
// HB-999 addendum 1 (batch 3.0.29 item 97):
// countScheduledMedia recursed through a forward wrapper
// but was blind to the botForwarded wrapper, so an album
// of 5 wrapped in botForwarded counted 0 and encoded past
// the 1-attachment scheduled cap, while the direct and
// forwarded forms threw scheduled/too-many-media. The count
// now descends through botForwarded.message. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { countScheduledMedia, encodeScheduledMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'

const albumOf5 = { album: { expectedImageCount: 5, expectedVideoCount: 0 } }

const schedule = (content) => ({
	chatId: '123@s.whatsapp.net',
	content,
	sendAtSeconds: 1700003600,
	nowSeconds: 1700000000
})

test('fix1364: an album inside botForwarded counts its media', () => {
	assert.equal(countScheduledMedia(albumOf5), 5, 'control: the direct album counts 5')
	assert.equal(countScheduledMedia({ forward: { content: albumOf5 } }), 5, 'control: the forwarded album counts 5')
	assert.equal(countScheduledMedia({ botForwarded: { message: albumOf5 } }), 5, 'the bot-forwarded album counts 5')
})

test('fix1364: a bot-forwarded album over the cap is refused at encode', () => {
	const key = generateRevealKey()
	assert.throws(
		() => encodeScheduledMessage(schedule({ botForwarded: { message: albumOf5 } }), key),
		(err) => err instanceof KernelError && err.code === 'scheduled/too-many-media',
		'the wrapped album hits the same cap as the direct one'
	)
})

test('fix1364: a bot-forwarded single image still schedules, nested wrappers count through', () => {
	const key = generateRevealKey()
	const image = {
		image: {
			url: 'https://mmg.whatsapp.net/o1/v/t62/f2/m232/abc.enc',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(1),
			fileLength: 1234,
			mediaKey: new Uint8Array(32).fill(2),
			fileEncSha256: new Uint8Array(32).fill(3),
			directPath: '/o1/v/t62/f2/m232/abc.enc',
			mediaKeyTimestamp: 1700000000
		}
	}
	assert.equal(countScheduledMedia({ botForwarded: { message: image } }), 1)
	assert.equal(countScheduledMedia({ botForwarded: { message: { forward: { content: albumOf5 } } } }), 5, 'botForwarded around a forward still counts')
	const envelope = encodeScheduledMessage(schedule({ botForwarded: { message: image } }), key)
	assert.ok(envelope.bytes.length > 0, 'a single wrapped image encodes')
})
