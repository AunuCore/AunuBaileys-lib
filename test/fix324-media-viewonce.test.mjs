// fix324-media-viewonce.test.mjs — batch 3.0.24 items
// 99, 100, 101, 102 (HB-909 addenda 4 + 5, HB-676
// addenda 119 + 120): a quoted store refusal is
// recorded for the final verdict, the raw-path remember
// is non-fatal, the recent-store prune runs on the
// entry's own clock reading, and a zero-byte download
// answer is an invalid response, not a success. Trials
// fail without the fixes; controls pin the healthy
// paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const key32 = (fill) => new Uint8Array(32).fill(fill)

const mkMsg = (content, id = 'm1', extra = {}) => ({
	id,
	chatId: '628111@s.whatsapp.net',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000,
	content,
	...extra
})

const goodMedia = { mediaKey: key32(7), url: 'https://mmg.whatsapp.net/x', directPath: '/x' }
const port = async () => new Uint8Array([9, 9, 9])

// ---- item 102: empty download -------------------------------------------------

test('item 102: a zero-byte download answer is an invalid response', async () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array(0))
	await assert.rejects(() => downloader.downloadViewOnce(mkMsg({ image: goodMedia }, 'm1', { viewOnce: 'v2' })), hasCode('runtime/view-once-invalid-response'))
	// Control: real bytes still download.
	const healthy = new ViewOnceDownloader(port)
	const result = await healthy.downloadViewOnce(mkMsg({ image: goodMedia }, 'm1', { viewOnce: 'v2' }))
	assert.deepEqual([...result.data], [9, 9, 9])
})

// ---- item 101: prune clock -------------------------------------------------------

test('item 101: remember prunes on its own clock reading, never a second one', () => {
	let calls = 0
	const now = () => {
		calls += 1
		if (calls > 3) {
			throw new Error('clock died')
		}

		return 1_700_000_000_000
	}

	const store = new RecentMessageStore({ capacity: 1, now })
	store.remember(mkMsg({ conversation: 'a' }, 'a'))
	// The second remember stamps and prunes from one reading:
	// the clock is never asked a fourth time.
	store.remember(mkMsg({ conversation: 'b' }, 'b'))
	assert.equal(calls, 2, 'one reading per remember, none for the prune')
	assert.equal(store.size, 1, 'capacity holds after the prune')
	assert.ok(store.get('628111@s.whatsapp.net', 'b'))
	assert.equal(store.get('628111@s.whatsapp.net', 'a'), undefined)
})

// ---- item 99: quoted remember recorded ---------------------------------------------

test('item 99: a quoted store refusal names the final verdict', async () => {
	const downloader = new ViewOnceDownloader(port)
	const direct = mkMsg({ conversation: 'reply' }, 'm1', { viewOnce: 'v2' })
	// The quoted copy carries unmarked media plus a structure
	// past the store copy budget, so remembering it fails.
	const quoted = mkMsg({ image: goodMedia, big: Array.from({ length: 20_000 }, () => ({})) }, 'q1')
	await assert.rejects(() => downloader.downloadViewOnce(direct, quoted), hasCode('runtime/recent-store-invalid-message'))

	// Control: a rememberable quoted copy leaves the media verdict standing.
	const healthy = new ViewOnceDownloader(port)
	const smallQuoted = mkMsg({ image: goodMedia }, 'q1')
	await assert.rejects(() => healthy.downloadViewOnce(direct, smallQuoted), hasCode('runtime/view-once-no-media'))
})

// ---- item 100: raw remember non-fatal ------------------------------------------------

test('item 100: a store refusal does not kill a healthy raw download', async () => {
	const rawBytes = buildMessageProto(
		{
			image: {
				url: 'https://mmg.whatsapp.net/raw1',
				mimetype: 'image/jpeg',
				fileSha256: new Uint8Array(32).fill(3),
				mediaKey: new Uint8Array(32).fill(9)
			}
		},
		{ viewOnce: 'v2' }
	)
	const base = { id: 'RAW1', chatId: '628111@s.whatsapp.net', from: '628222@s.whatsapp.net', fromMe: false, timestamp: 1_700_000_000 }
	let portCalls = 0
	const failingStore = new RecentMessageStore({
		now: () => {
			throw new Error('clock died')
		}
	})
	const downloader = new ViewOnceDownloader(
		async () => {
			portCalls += 1
			return new Uint8Array([8])
		},
		{ recentMessages: failingStore }
	)
	const result = await downloader.downloadViewOnceFromRaw(rawBytes, base)
	assert.deepEqual([...result.data], [8])
	assert.equal(portCalls, 1, 'the download was attempted on its own credentials')
})
