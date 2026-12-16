// fix321-viewonce-refetch-raw-throw.test.mjs — batch 3.0.21
// item 20 (HB-823 addendum 3): the re-fetch acceptance read
// `refetched.content` outside the HB-823 try, so a throwing
// content getter on the port's answer escaped the public API as
// a raw Error without a code; the recorded refetch failure was
// also rethrown raw. An unreadable re-fetch is now an unusable
// re-fetch (the original copy stands), and a non-KernelError
// refetch failure is wrapped before it is reported.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const CHAT = '628111@s.whatsapp.net'
const stubMsg = () => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true } }
})
const goodMsg = () => ({
	id: 'm1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1700000000,
	viewOnce: 'v2',
	content: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/x' } }
})

test('item 20: a throwing content getter on the re-fetch answer stays structured', async () => {
	const hostile = { id: 'm1', chatId: CHAT, from: CHAT, fromMe: false, timestamp: 1700000000 }
	Object.defineProperty(hostile, 'content', {
		enumerable: true,
		get() {
			throw new Error('boom-content')
		}
	})
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]), { getMessage: async () => hostile })
	const bareStub = { id: 'm1', chatId: CHAT, from: CHAT, fromMe: false, timestamp: 1700000000, content: {} }
	await assert.rejects(
		() => downloader.downloadViewOnce(bareStub),
		(err) => err instanceof KernelError && err.code === 'runtime/view-once-no-media',
		'the unreadable re-fetch is unusable, the original stub stands, and no raw throw escapes'
	)
	await assert.rejects(
		() => downloader.downloadViewOnce(stubMsg()),
		(err) => err instanceof KernelError && err.code === 'runtime/view-once-key-missing',
		'the marked original earns its own structured verdict'
	)
})

test('item 20 controls: a raw port throw wraps, a whole re-fetch still downloads', async () => {
	const throwing = new ViewOnceDownloader(async () => new Uint8Array([1]), {
		getMessage: async () => {
			throw new Error('store boom')
		}
	})
	const bareStub = { id: 'm1', chatId: CHAT, from: CHAT, fromMe: false, timestamp: 1700000000, content: {} }
	await assert.rejects(
		() => throwing.downloadViewOnce(bareStub),
		(err) => err instanceof KernelError && err.code === 'runtime/view-once-refetch-failed'
	)
	const whole = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), { getMessage: async () => goodMsg() })
	assert.equal((await whole.downloadViewOnce(stubMsg())).data.length, 3)
})
