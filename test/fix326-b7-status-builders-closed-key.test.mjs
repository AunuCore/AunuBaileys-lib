// fix326-b7-status-builders-closed-key — batch 3.0.26
// item 107 (HB-729 addendum 40): typo keys on the
// status builders were silently ignored — `ownn`
// skipped the own-status guard, `mediaID` published
// text without media, `allowedHost` dropped the host
// allowlist. Closed key sets now refuse typos. Trials
// fail without the fix; controls pin healthy inputs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildChannelStatusPublishNode } from '../dist/esm/services/newsletter-status.js'
import { buildStatusReactionPlan, buildStatusViewReceiptNode } from '../dist/esm/services/status-interactions.js'
import { buildMusicMessage } from '../dist/esm/services/status-stickers.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363000000000111@newsletter'
const AUTHOR = '628222@s.whatsapp.net'
const OWN = '628111@s.whatsapp.net'

test('item 107: a typo own key refuses instead of skipping the own-status guard', () => {
	assert.throws(
		() => buildStatusViewReceiptNode({ id: 'm1', author: AUTHOR, ownn: AUTHOR }),
		hasCode('status-interactions/invalid-input')
	)
	assert.throws(
		() => buildStatusReactionPlan({ id: 'm1', author: AUTHOR, own: OWN, reactionn: 'x' }),
		hasCode('status-interactions/invalid-input')
	)
})

test('item 107: a typo mediaID key refuses instead of publishing text', () => {
	assert.throws(
		() => buildChannelStatusPublishNode({ jid: CHANNEL, id: 's1', content: { text: 'hi' }, mediaID: 'media-1' }),
		hasCode('newsletter-status/invalid-input')
	)
})

test('item 107: a typo allowedHost key refuses instead of dropping the allowlist', () => {
	assert.throws(
		() => buildMusicMessage({ title: 'Song', url: 'https://evil.example/song.mp3' }, { allowedHost: ['music.example'] }),
		hasCode('content/sticker-invalid-input')
	)
})

test('item 107: controls — recorded keys build and the allowlist still bites', () => {
	const receipt = buildStatusViewReceiptNode({ id: 'm1', author: AUTHOR, own: OWN })
	assert.equal(receipt.attrs.participant, AUTHOR)
	assert.throws(() => buildStatusViewReceiptNode({ id: 'm1', author: AUTHOR, own: AUTHOR }), hasCode('status-interactions/own-status'))
	const published = buildChannelStatusPublishNode({ jid: CHANNEL, id: 's1', content: { text: 'hi' }, mediaId: 'media-1' })
	assert.equal(published.attrs.type, 'media')
	assert.equal(published.attrs.media_id, 'media-1')
	assert.throws(
		() => buildMusicMessage({ title: 'Song', url: 'https://evil.example/song.mp3' }, { allowedHosts: ['music.example'] }),
		hasCode('content/music-host-not-allowed')
	)
})
