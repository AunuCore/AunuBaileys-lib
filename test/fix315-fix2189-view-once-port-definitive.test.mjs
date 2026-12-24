// fix2189 (HB-909 addendum 10): a re-fetched view-once
// copy carrying a definitive refusal field — on the
// record, its content, the media slot, or the media-key
// bytes — read as sufficient and credentialed, was
// remembered, and downloaded; download bytes carrying
// one resolved as media. Each now falls: predicates
// answer false, the re-fetch is not accepted or
// remembered, and refused bytes refuse
// view-once-invalid-response. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	ViewOnceDownloader,
	hasUsableMediaCredentials,
	isSufficientStoredMessage
} from '../dist/esm/services/view-once-download.js'

const CHAT = '628111@s.whatsapp.net'
const KEY = new Uint8Array(32).fill(7)
const hasCode = (code) => (err) => err && err.code === code
const slot = (extra = {}) => ({ mediaKey: KEY, url: 'https://mmg.whatsapp.net/x', directPath: '/x', ...extra })
const message = (content, extra = {}) => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content,
	...extra
})
const complete = (extra = {}) => message({ image: slot() }, extra)
const withRefusal = (bytes) => {
	const refused = new Uint8Array(bytes)
	refused.error = 'download failed'
	return refused
}

test('fix2189: predicates refuse a definitive record, content, slot, and media-key bytes', () => {
	const variants = [
		complete({ error: 'refetch failed' }),
		complete({ acknowledged: false }),
		message({ image: slot(), error: 'refetch failed' }),
		message({ image: slot({ error: 'refetch failed' }) }),
		message({ image: slot({ mediaKey: withRefusal(KEY) }) })
	]
	for (const variant of variants) {
		assert.equal(hasUsableMediaCredentials(variant), false)
		assert.equal(isSufficientStoredMessage(variant), false)
	}
})

test('fix2189 control: clean and empty-refusal copies stay usable and sufficient', () => {
	for (const variant of [complete(), complete({ error: '', errors: [], acknowledged: true })]) {
		assert.equal(hasUsableMediaCredentials(variant), true)
		assert.equal(isSufficientStoredMessage(variant), true)
	}
})

for (const [label, refetched] of [
	['record-error', complete({ error: 'refetch failed' })],
	['record-acknowledged-false', complete({ acknowledged: false })],
	['content-error', message({ image: slot(), error: 'refetch failed' })],
	['slot-error', message({ image: slot({ error: 'refetch failed' }) })],
	['media-key-bytes-error', message({ image: slot({ mediaKey: withRefusal(KEY) }) })]
]) {
	test(`fix2189: a re-fetch with ${label} is not accepted, remembered, or downloaded`, async () => {
		let downloads = 0
		const downloader = new ViewOnceDownloader(
			async () => {
				downloads += 1
				return new Uint8Array([9, 9, 9])
			},
			{ getMessage: async () => refetched }
		)
		const insufficient = message({ image: { url: 'https://mmg.whatsapp.net/x', directPath: '/x' } })
		await assert.rejects(() => downloader.downloadViewOnce(insufficient), hasCode('runtime/view-once-key-missing'))
		assert.equal(downloads, 0, 'the refused copy never reaches the download port')
		assert.equal(downloader.recentMessages.get(CHAT, 'm1')?.content?.image?.mediaKey, undefined, 'not remembered')
		downloader.dispose()
	})
}

test('fix2189 control: a clean re-fetch still hydrates and downloads', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([9, 9, 9]), {
		getMessage: async () => complete()
	})
	const insufficient = message({ image: { url: 'https://mmg.whatsapp.net/x', directPath: '/x' } })
	const result = await downloader.downloadViewOnce(insufficient)
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [9, 9, 9])
	downloader.dispose()
})

test('fix2189: download bytes carrying a refusal refuse invalid-response', async () => {
	for (const data of [withRefusal(new Uint8Array([9, 9, 9])), Object.assign(new Uint8Array([9, 9, 9]), { acknowledged: false })]) {
		const downloader = new ViewOnceDownloader(async () => data)
		await assert.rejects(() => downloader.downloadViewOnce(complete()), hasCode('runtime/view-once-invalid-response'))
		downloader.dispose()
	}
})

test('fix2189 contrast: an error-only download answer keeps the invalid-response verdict', async () => {
	const downloader = new ViewOnceDownloader(async () => ({ error: 'download failed' }))
	await assert.rejects(() => downloader.downloadViewOnce(complete()), hasCode('runtime/view-once-invalid-response'))
	downloader.dispose()
})
