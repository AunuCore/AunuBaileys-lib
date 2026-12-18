// fix1242 (HB-1007 add. 11): an insufficient re-fetch that lost the
// original's valid key or locator was accepted and overwrote the
// stored copy, destroying the surviving credential half.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const HASH = new Uint8Array(32).fill(3)
const URL_OK = 'https://mmg.whatsapp.net/mms/image/abc'
const mkMsg = (media) => ({
	id: 'R1', chatId: '628111@s.whatsapp.net', from: '628111@s.whatsapp.net',
	fromMe: false, timestamp: 1700000000000, content: { image: media }, viewOnce: 'v2'
})
const keyOnly = { mediaKey: KEY, fileSha256: HASH, mimetype: 'image/jpeg' }
const locatorCorruptKey = { url: URL_OK, mediaKey: new Uint8Array(16).fill(7), fileSha256: HASH, mimetype: 'image/jpeg' }
const complete = { url: URL_OK, mediaKey: KEY, fileSha256: HASH, mimetype: 'image/jpeg' }
const codeOf = async (fn) => {
	try { await fn(); return 'OK' } catch (err) { return err?.code ?? 'unknown' }
}
const stored = (dl) => dl.recentMessages.get('628111@s.whatsapp.net', 'R1')?.content?.image

test('fix1242: a re-fetch with a corrupt key does not destroy the stored valid key', async () => {
	let portCalls = 0
	const dl = new ViewOnceDownloader(async () => { portCalls += 1; return new Uint8Array([9]) }, { getMessage: async () => mkMsg(locatorCorruptKey) })
	assert.equal(await codeOf(() => dl.downloadViewOnce(mkMsg(keyOnly))), 'runtime/view-once-no-locator')
	assert.equal(portCalls, 0)
	assert.equal(stored(dl)?.mediaKey?.length, 32, 'the original 32-byte key survives in the store')
})

test('fix1242: a re-fetch without a locator does not destroy the stored locator', async () => {
	const dl = new ViewOnceDownloader(async () => new Uint8Array([9]), { getMessage: async () => mkMsg(keyOnly) })
	assert.equal(await codeOf(() => dl.downloadViewOnce(mkMsg(locatorCorruptKey))), 'runtime/view-once-key-missing')
	assert.equal(stored(dl)?.url, URL_OK, 'the original locator survives in the store')
})

test('fix1242 control: a complete re-fetch still hydrates and downloads', async () => {
	let portCalls = 0
	const dl = new ViewOnceDownloader(async () => { portCalls += 1; return new Uint8Array([9]) }, { getMessage: async () => mkMsg(complete) })
	const result = await dl.downloadViewOnce(mkMsg(keyOnly))
	assert.equal(result.type, 'image')
	assert.equal(portCalls, 1)
	assert.equal(stored(dl)?.mediaKey?.length, 32)
})
