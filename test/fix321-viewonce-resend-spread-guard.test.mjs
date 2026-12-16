// fix321-viewonce-resend-spread-guard.test.mjs — batch 3.0.21
// item 81 (HB-1004 addendum 189): onPlaceholderResend built its
// unwrapped candidate with an object spread, evaluating every
// enumerable getter outside any try — a throwing non-identity
// getter escaped the public hook raw and stopped the batch. The
// spread now takes the same structured invalid-input refusal as
// the guarded reads around it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const KEY = new Uint8Array(32).fill(7)
const resend = () => ({
	id: 'R1',
	chatId: '628111@s.whatsapp.net',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1700000000,
	content: {
		deviceSentMessage: {
			message: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/x' } }
		}
	}
})

test('item 81: a throwing getter on the resend spread fails structured, not raw', () => {
	const hostile = resend()
	Object.defineProperty(hostile, 'from', {
		enumerable: true,
		get() {
			throw new Error('boom-from')
		}
	})
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	// HB-632 add. 4: entries are isolated — the structured
	// refusal skips this entry (the raw 'boom-from' never
	// escapes) and the batch returns the remembered count.
	assert.equal(downloader.onPlaceholderResend([hostile]), 0)
	assert.equal(downloader.recentMessages.get('628111@s.whatsapp.net', 'R1'), undefined)
	const good = resend()
	good.id = 'R2'
	assert.equal(downloader.onPlaceholderResend([hostile, good]), 1, 'the good entry behind the hostile one is still remembered')
	assert.equal(downloader.recentMessages.get('628111@s.whatsapp.net', 'R2').content.image.url, 'https://mmg.whatsapp.net/x')
})

test('item 81 control: a clean device-sent resend is still unwrapped and remembered', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	assert.equal(downloader.onPlaceholderResend([resend()]), 1)
	const remembered = downloader.recentMessages.get('628111@s.whatsapp.net', 'R1')
	assert.equal(remembered.content.image.url, 'https://mmg.whatsapp.net/x')
})
