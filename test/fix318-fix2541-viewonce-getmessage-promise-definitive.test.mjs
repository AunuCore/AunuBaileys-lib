// fix2541 (HB-909 addendum 13): a lawful copy inside a
// getMessage re-fetch Promise carrying a definitive refusal
// field was accepted as the re-fetch and its credentials
// downloaded. The re-fetch Promise is judged before
// adoption, so the copy is neither accepted nor remembered
// and the original earns the runtime/view-once-key-missing
// verdict a definitive record earns. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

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
const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const lawfulPromise = (value) => {
	const promise = Promise.resolve(value)
	promise.error = ''
	promise.errors = []
	promise.acknowledged = true
	return promise
}

const insufficient = () => message({ image: { url: 'https://mmg.whatsapp.net/x', directPath: '/x' } })

test('fix2541 control: a lawful re-fetch Promise with empty refusal fields hydrates and downloads', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([9, 9, 9]), {
		getMessage: () => lawfulPromise(complete())
	})
	const result = await downloader.downloadViewOnce(insufficient())
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [9, 9, 9])
	downloader.dispose()
})

test('fix2541: a definitive re-fetch Promise is not accepted, remembered, or downloaded', async () => {
	for (const extra of DEFINITIVE) {
		let downloads = 0
		const downloader = new ViewOnceDownloader(
			async () => {
				downloads += 1
				return new Uint8Array([9, 9, 9])
			},
			{ getMessage: () => Object.assign(Promise.resolve(complete()), extra) }
		)
		await assert.rejects(
			() => downloader.downloadViewOnce(insufficient()),
			hasCode('runtime/view-once-key-missing'),
			JSON.stringify(extra)
		)
		assert.equal(downloads, 0, 'the refused copy never reaches the download port')
		assert.equal(
			downloader.recentMessages.get(CHAT, 'm1')?.content?.image?.mediaKey,
			undefined,
			'not remembered'
		)
		downloader.dispose()
	}
})

test('fix2541 contrast: a definitive re-fetch record keeps the key-missing verdict', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([9, 9, 9]), {
		getMessage: async () => complete({ acknowledged: false })
	})
	await assert.rejects(() => downloader.downloadViewOnce(insufficient()), hasCode('runtime/view-once-key-missing'))
	downloader.dispose()
})
