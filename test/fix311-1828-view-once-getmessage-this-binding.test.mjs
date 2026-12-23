// fix311-1828 — HB-775 addendum 19: ViewOnceDownloader
// getMessage was snapshotted without binding, so a method
// resolver reading state off `this` read the downloader
// instead of its options object. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(9)

const stub = {
	id: 'm1',
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: {}
}

const intact = {
	id: 'm1',
	chatId: 'c1',
	from: '6281281@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: { image: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/dl/x', viewOnce: true } }
}

test('fix1828: method getMessage runs with the options object as this', async () => {
	let callsOnOptions = 0
	const options = {
		async getMessage() {
			if (this !== options) {
				return undefined
			}

			callsOnOptions += 1
			return intact
		}
	}
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), options)
	const result = await downloader.downloadViewOnce(stub)
	assert.equal(result.data.length, 3)
	assert.ok(callsOnOptions >= 1)
})
