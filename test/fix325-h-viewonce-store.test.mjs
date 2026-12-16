// fix325-h-viewonce-store.test.mjs — batch 3.0.25
// items 40, 78, 81, 140, 142, 175 (HB-631 addendum
// 7, HB-974 addendum 49, HB-909 addendum 6, HB-676
// addendum 125, HB-1004 addenda 289 + 297): dispose
// emptied but never latched the credential store, a
// negative entry age counted as fresh, a store clock
// failure replaced the credential verdict, a lying
// resend batch remembered a silent subset, the
// download result aliased the port's buffer, and a
// flipping envelope mark flipped the marked verdict
// after selection. Trials fail without the fixes;
// controls pin the healthy paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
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

// ---- item 40: dispose latches -----------------------------------------------------------------------

test('item 40: a disposed store refuses remember and serves nothing', () => {
	const store = new RecentMessageStore()
	store.remember(mkMsg({ conversation: 'a' }, 'a'))
	store.dispose()
	assert.equal(store.get('628111@s.whatsapp.net', 'a'), undefined)
	assert.throws(() => store.remember(mkMsg({ conversation: 'b' }, 'b')), hasCode('runtime/recent-store-disposed'))
	assert.equal(store.get('628111@s.whatsapp.net', 'b'), undefined)
	store.start()
	store.remember(mkMsg({ conversation: 'b' }, 'b'))
	assert.ok(store.get('628111@s.whatsapp.net', 'b'))
})

test('item 40: a disposed downloader refuses downloads and resends', async () => {
	const downloader = new ViewOnceDownloader(port)
	downloader.dispose()
	await assert.rejects(
		downloader.downloadViewOnce(mkMsg({ image: goodMedia }, 'm1', { viewOnce: 'v2' })),
		hasCode('runtime/view-once-disposed')
	)
	assert.throws(() => downloader.onPlaceholderResend(mkMsg({ image: goodMedia }, 'm2')), hasCode('runtime/view-once-disposed'))
	downloader.start()
	const result = await downloader.downloadViewOnce(mkMsg({ image: goodMedia }, 'm1', { viewOnce: 'v2' }))
	assert.deepEqual([...result.data], [9, 9, 9])
})

// ---- item 78: negative age is stale -------------------------------------------------------------------

test('item 78: an entry stamped ahead of the clock is stale, not fresh', () => {
	let now = 2_000_000_000_000
	const store = new RecentMessageStore({ now: () => now })
	store.remember(mkMsg({ conversation: 'a' }, 'a'))
	now = 1_700_000_000_000
	assert.equal(store.get('628111@s.whatsapp.net', 'a'), undefined)
	assert.equal(store.size, 0)
})

// ---- item 81: clock failure isolated from the credential verdict ----------------------------------------

test('item 81: a store clock failure during recovery leaves the key-missing verdict', async () => {
	let clockDead = false
	const store = new RecentMessageStore({
		now: () => {
			if (clockDead) {
				throw new Error('clock died')
			}

			return 1_700_000_000_000
		}
	})
	store.remember(mkMsg({ image: goodMedia }, 'm1', { viewOnce: 'v2' }))
	clockDead = true
	const downloader = new ViewOnceDownloader(port, { recentMessages: store })
	const keyless = mkMsg({ image: { url: 'https://mmg.whatsapp.net/x', directPath: '/x' } }, 'm1', { viewOnce: 'v2' })
	await assert.rejects(downloader.downloadViewOnce(keyless), hasCode('runtime/view-once-key-missing'))
})

// ---- item 140: resend batch accounting -------------------------------------------------------------------

test('item 140: a resend batch yielding fewer than its pinned length is refused', () => {
	const downloader = new ViewOnceDownloader(port)
	const backing = [mkMsg({ image: goodMedia }, 'r1')]
	const lying = new Proxy(backing, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return 3
			}

			if (prop === Symbol.iterator) {
				return function* () {
					yield backing[0]
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	assert.throws(() => downloader.onPlaceholderResend(lying), hasCode('runtime/view-once-invalid-input'))
})

test('item 140 control: an honest batch still remembers', () => {
	const downloader = new ViewOnceDownloader(port)
	assert.equal(downloader.onPlaceholderResend([mkMsg({ image: goodMedia }, 'r1'), mkMsg({ image: goodMedia }, 'r2')]), 2)
})

// ---- item 142: result owns its bytes -----------------------------------------------------------------------

test('item 142: the download result is not rewritten by the port buffer', async () => {
	const shared = new Uint8Array([9, 9, 9, 0, 0])
	const downloader = new ViewOnceDownloader(async () => shared.subarray(0, 3))
	const result = await downloader.downloadViewOnce(mkMsg({ image: goodMedia }, 'm1', { viewOnce: 'v2' }))
	shared[0] = 42
	assert.equal(result.data[0], 9)
	assert.equal(result.data.byteLength, 3)
	assert.equal(result.data.buffer.byteLength, 3)
})

// ---- item 175: envelope mark pinned once ---------------------------------------------------------------------

test('item 175: a flipping envelope mark cannot flip the marked verdict', async () => {
	const downloader = new ViewOnceDownloader(port)
	const message = mkMsg({ image: goodMedia }, 'm1')
	let reads = 0
	Object.defineProperty(message, 'viewOnce', {
		get() {
			reads += 1
			return reads <= 2 ? 'v2' : undefined
		}
	})
	const result = await downloader.downloadViewOnce(message)
	assert.deepEqual([...result.data], [9, 9, 9])
})
