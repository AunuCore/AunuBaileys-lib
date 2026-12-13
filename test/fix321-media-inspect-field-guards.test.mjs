// fix321-media-inspect-field-guards.test.mjs — batch 3.0.21
// item 28 (HB-1004 addendum 182): the inspector read spoilerOf
// and stubReason before findMedia, unguarded — a throwing
// contextInfo getter degraded the whole inspection to
// message-absent and a complete media at the same node was
// never judged. The per-field reads are now guarded (unreadable
// reads as absent), so the media verdict survives.

import assert from 'node:assert/strict'
import test from 'node:test'

import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'

const KEY = new Uint8Array(32).fill(7)
const URL = 'https://mmg.whatsapp.net/x'
const completeImage = () => ({ mediaKey: KEY, url: URL, fileSha256: new Uint8Array(32).fill(5) })

test('item 28: a throwing contextInfo getter no longer discards the ready verdict', () => {
	const node = { imageMessage: completeImage() }
	Object.defineProperty(node, 'contextInfo', {
		enumerable: true,
		get() {
			throw new Error('boom-context')
		}
	})
	const result = inspectMediaDownload(node)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'image')
	assert.equal(result.spoiler, false)
})

test('item 28: a throwing stub-parameters or spoiler-flag read degrades per field', () => {
	const stubNode = { imageMessage: completeImage() }
	Object.defineProperty(stubNode, 'messageStubParameters', {
		enumerable: true,
		get() {
			throw new Error('boom-stub')
		}
	})
	assert.equal(inspectMediaDownload(stubNode).status, 'ready')
	const context = {}
	Object.defineProperty(context, 'isSpoiler', {
		enumerable: true,
		get() {
			throw new Error('boom-spoiler')
		}
	})
	const spoilerNode = { imageMessage: completeImage(), contextInfo: context }
	const result = inspectMediaDownload(spoilerNode)
	assert.equal(result.status, 'ready')
	assert.equal(result.spoiler, false)
})

test('item 28: an unreadable media slot does not discard a complete sibling', () => {
	const node = { videoMessage: { mediaKey: KEY, url: URL, fileSha256: new Uint8Array(32).fill(5) } }
	Object.defineProperty(node, 'imageMessage', {
		enumerable: true,
		get() {
			throw new Error('boom-image')
		}
	})
	const result = inspectMediaDownload(node)
	assert.equal(result.status, 'ready')
	assert.equal(result.mediaType, 'video')
})

test('item 28 controls: readable spoiler and stub fields keep their verdicts', () => {
	const spoiler = inspectMediaDownload({ imageMessage: completeImage(), contextInfo: { isSpoiler: true } })
	assert.equal(spoiler.status, 'ready')
	assert.equal(spoiler.spoiler, true)
	const stub = inspectMediaDownload({ messageStubParameters: ['view once unavailable'] })
	assert.equal(stub.status, 'unavailable')
	assert.equal(stub.reason, 'view-once-unavailable')
})
