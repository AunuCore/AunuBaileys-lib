// fix321-media-inspect-descent-completeness.test.mjs — batch
// 3.0.21 item 86 (HB-984 addendum 4): the descent choice counted
// an incomplete media candidate as verdict-reaching, so a branch
// carrying incomplete media won the descent over a sibling
// branch carrying complete media — and getMediaType landed on
// the incomplete branch too. The descent now prefers a branch
// reaching a complete verdict (complete media or a location);
// an incomplete branch is followed only when no complete one is
// reachable within budget.

import assert from 'node:assert/strict'
import test from 'node:test'

import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(7)
const URL = 'https://mmg.whatsapp.net/x'
const incompleteImage = () => ({ imageMessage: { mediaKey: KEY } })
const SHA = new Uint8Array(32).fill(5)
const completeVideo = () => ({ videoMessage: { mediaKey: KEY, url: URL, fileSha256: SHA } })

test('item 86: a complete branch wins the descent over an incomplete sibling branch', () => {
	const message = {
		ephemeralMessage: { message: incompleteImage() },
		viewOnceMessage: { message: completeVideo() }
	}
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'video')
	assert.equal(result.viewOnce, true)
	assert.equal(getMediaType(message), 'video')
})

test('item 86: completeness is judged through nested descents, not just the first level', () => {
	const message = {
		ephemeralMessage: { message: incompleteImage() },
		editedMessage: { message: { ephemeralMessage: { message: completeVideo() } } }
	}
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'video')
})

test('item 86 controls: an incomplete-only descent still earns its verdict and type', () => {
	const message = { ephemeralMessage: { message: incompleteImage() } }
	const result = inspectMediaDownload(message)
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-location')
	assert.equal(result.mediaType, 'image')
	assert.equal(getMediaType(message), 'image')
	const direct = inspectMediaDownload({ viewOnceMessage: { message: completeVideo() } })
	assert.equal(direct.status, 'ready')
	assert.equal(direct.mediaType, 'video')
})
