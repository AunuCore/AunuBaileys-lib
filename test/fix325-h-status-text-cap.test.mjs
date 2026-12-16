// fix325-h-status-text-cap.test.mjs — batch 3.0.25
// item 10 (HB-982 addendum 125): status-stickers
// reqText ran its trim/control scans over the whole
// string before the length cap — a 32 MiB input
// paid both scans ahead of its cap verdict, and an
// oversize control-bearing string took the
// non-empty verdict instead of the cap verdict. The
// cap is now judged first. Trials fail without the
// fix; controls pin blank/control verdicts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildChannelSticker, buildMusicMessage } from '../dist/esm/services/status-stickers.js'

const capVerdict = (err) => err instanceof KernelError && /exceeds the \d+-character cap/.test(err.message)
const nonEmptyVerdict = (err) => err instanceof KernelError && /must be a non-empty string/.test(err.message)

test('item 10: an oversize control-bearing text takes the cap verdict', () => {
	const oversize = `${'a'.repeat(70000)}\u0001`
	assert.throws(() => buildChannelSticker({ stickerRef: oversize, channelId: '123@newsletter' }), capVerdict)
})

test('item 10: an oversize music title takes the cap verdict', () => {
	assert.throws(
		() => buildMusicMessage({ title: 't'.repeat(70000), url: 'https://example.com/song' }),
		capVerdict
	)
})

test('item 10 control: a blank text keeps the non-empty verdict', () => {
	assert.throws(() => buildChannelSticker({ stickerRef: '   ', channelId: '123@newsletter' }), nonEmptyVerdict)
})

test('item 10 control: an in-cap control-bearing text keeps the non-empty verdict', () => {
	assert.throws(() => buildChannelSticker({ stickerRef: 'abc\u0001', channelId: '123@newsletter' }), nonEmptyVerdict)
})
