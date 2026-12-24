// fix2055 (HB-982 addendum 233): an over-cap message identity
// was pinned whole, handed whole to the re-fetch port, and
// echoed whole in the credential-failure context, though the
// recent store itself refuses it. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const message = (chatId, id) => ({
	id,
	chatId,
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000_000,
	viewOnce: 'v2',
	content: {
		image: {
			url: 'https://mmg.whatsapp.net/vo1',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32)
		}
	}
})

test('fix2055: an over-cap identity reaches neither the re-fetch port nor the error context', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([0]), {
		getMessage: async (key) => {
			requests.push(key)
			return undefined
		}
	})
	let caught
	try {
		await downloader.downloadViewOnce(message('c'.repeat(1_000_000), 'i'.repeat(1_000_000)))
	} catch (err) {
		caught = err
	}

	assert.equal(caught?.code, 'runtime/view-once-key-missing')
	assert.equal(requests.length, 0)
	assert.equal(caught.context.chatId, undefined)
	assert.equal(caught.context.id, undefined)
	downloader.dispose()
})

test('fix2055 control: a short identity still re-fetches and names itself', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([0]), {
		getMessage: async (key) => {
			requests.push(key)
			return undefined
		}
	})
	let caught
	try {
		await downloader.downloadViewOnce(message('628111@s.whatsapp.net', 'VO1'))
	} catch (err) {
		caught = err
	}

	assert.equal(caught?.code, 'runtime/view-once-key-missing')
	assert.deepEqual(requests, [{ chatId: '628111@s.whatsapp.net', id: 'VO1' }])
	assert.equal(caught.context.chatId, '628111@s.whatsapp.net')
	assert.equal(caught.context.id, 'VO1')
	downloader.dispose()
})
