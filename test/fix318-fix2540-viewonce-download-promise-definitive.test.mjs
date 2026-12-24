// fix2540 (HB-909 addendum 12): lawful bytes inside a
// download-port Promise carrying a definitive refusal field
// were returned as view-once media. The port Promise is
// judged before adoption, so the refusal takes the
// runtime/view-once-invalid-response verdict definitive
// bytes take. Fully offline.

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

test('fix2540 control: a lawful download Promise with empty refusal fields downloads', async () => {
	const downloader = new ViewOnceDownloader(() => lawfulPromise(new Uint8Array([9, 9, 9])))
	const result = await downloader.downloadViewOnce(complete())
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [9, 9, 9])
	downloader.dispose()
})

test('fix2540: a definitive download Promise refuses invalid-response', async () => {
	for (const extra of DEFINITIVE) {
		const downloader = new ViewOnceDownloader(() => Object.assign(Promise.resolve(new Uint8Array([9, 9, 9])), extra))
		await assert.rejects(
			() => downloader.downloadViewOnce(complete()),
			hasCode('runtime/view-once-invalid-response'),
			JSON.stringify(extra)
		)
		downloader.dispose()
	}
})

test('fix2540 contrast: an error-only download answer keeps the invalid-response verdict', async () => {
	const downloader = new ViewOnceDownloader(async () => ({ error: 'refused' }))
	await assert.rejects(() => downloader.downloadViewOnce(complete()), hasCode('runtime/view-once-invalid-response'))
	downloader.dispose()
})
