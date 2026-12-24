// fix2134 (HB-982 addendum 252): fetchChunkBytes forwarded
// a history notification's directPath verbatim to the
// downloader at any length, and silently dropped a
// non-string one so the download ran without its locator,
// unlike the credential fields in the same function. A
// present directPath must now be a non-empty string within
// the media locator cap, else invalid-history-sync before
// any download. Fully offline.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'
import { MAX_MEDIA_LOCATOR_LENGTH } from '../dist/esm/services/media.js'

const EMPTY_DOC = new Uint8Array(deflateSync(new Uint8Array(0)))

const mkService = (capture) => {
	const svc = new HistorySyncService({
		bus: new TypedBus(),
		downloader: {
			downloadMedia: async (request) => {
				capture.push(request)
				return new Uint8Array(EMPTY_DOC)
			}
		}
	})
	svc.start()
	return svc
}

const route = (notification) => ({ notification: { syncType: 0, ...notification }, fromMe: true })

test('fix2134: an overlong or malformed directPath refuses before any download', async () => {
	for (const [label, directPath] of [
		['huge', `/${'a'.repeat(100_000)}`],
		['one past the cap', `/${'a'.repeat(MAX_MEDIA_LOCATOR_LENGTH)}`],
		['numeric', 42],
		['null', null],
		['empty', ''],
		['object', { path: '/v/hist1' }]
	]) {
		const capture = []
		const svc = mkService(capture)
		await assert.rejects(
			() => svc.handleNotification(route({ directPath })),
			(err) => err.code === 'service/invalid-history-sync',
			label
		)
		assert.equal(capture.length, 0, `${label}: the downloader is never handed the malformed request`)
		svc.dispose()
	}
})

test('fix2134 control: a directPath at the cap and an absent one still download', async () => {
	const capture = []
	const svc = mkService(capture)
	const atCap = `/${'a'.repeat(MAX_MEDIA_LOCATOR_LENGTH - 1)}`
	assert.equal(await svc.handleNotification(route({ directPath: atCap })), true)
	assert.equal(capture[0].directPath, atCap)
	assert.equal(await svc.handleNotification(route({})), true)
	assert.equal('directPath' in capture[1], false, 'an absent directPath stays absent')
	svc.dispose()
})
