// fix1244 (HB-909 add. 7): a direct/quoted branch throwing a credential
// verdict escaped before the next fallback branch could run.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const HASH = new Uint8Array(32).fill(3)
const ENC = new Uint8Array(32).fill(4)
const URL_OK = 'https://mmg.whatsapp.net/mms/image/abc'
const mkMsg = (id, media, marked) => ({
	id, chatId: '628111@s.whatsapp.net', from: '628111@s.whatsapp.net',
	fromMe: false, timestamp: 1700000000000, content: { image: media },
	...(marked ? { viewOnce: 'v2' } : {})
})
const goodMedia = { url: URL_OK, mediaKey: KEY, fileSha256: HASH, fileEncSha256: ENC, mimetype: 'image/jpeg' }
const corruptMedia = { url: URL_OK, mediaKey: new Uint8Array(16).fill(7), fileSha256: HASH, fileEncSha256: ENC, mimetype: 'image/jpeg' }
const codeOf = async (fn) => {
	try { await fn(); return 'OK' } catch (err) { return err?.code ?? 'unknown' }
}

test('fix1244: corrupt direct falls through to the good quoted copy', async () => {
	let portCalls = 0
	const dl = new ViewOnceDownloader(async () => { portCalls += 1; return new Uint8Array([1, 2, 3]) })
	const result = await dl.downloadViewOnce(mkMsg('D1', corruptMedia, true), mkMsg('Q1', goodMedia, true))
	assert.equal(result.type, 'image')
	assert.equal(portCalls, 1)
})

test('fix1244: corrupt quoted falls through to the recent-copy loop', async () => {
	let portCalls = 0
	const dl = new ViewOnceDownloader(async () => { portCalls += 1; return new Uint8Array([1, 2, 3]) })
	dl.onPlaceholderResend(mkMsg('M1', goodMedia, true))
	const result = await dl.downloadViewOnce(mkMsg('M1', { mimetype: 'image/jpeg' }, false), mkMsg('Q9', corruptMedia, true))
	assert.equal(result.type, 'image')
	assert.equal(portCalls, 1)
})

test('fix1244 control: corrupt direct with no fallback keeps its verdict', async () => {
	const dl = new ViewOnceDownloader(async () => new Uint8Array([1]))
	assert.equal(await codeOf(() => dl.downloadViewOnce(mkMsg('D4', corruptMedia, true))), 'runtime/view-once-key-missing')
})
