// fix323-misc-theme-numeric.test.mjs — batch 3.0.23 G2b item 39:
// HB-974 addendum 39 (chat theme numeric domain: float32 + timestamp).
// Fully offline against the proto builder/parser pair.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')

function expectThrow(fn, code) {
	try {
		fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return
	}

	assert.fail(`expected throw with code ${code}`)
}

const themeOf = (bytes) => parseMessageProto(bytes).content.chatTheme

test('HB-974 addendum 39: a dimLevel that overflows float32 is refused at build', () => {
	expectThrow(
		() => buildMessageProto({ chatTheme: { wallpaper: { kind: 'stockImage', stockImageId: 'img1', dimLevel: 1e40 } } }),
		'content/invalid-number'
	)
	expectThrow(
		() => buildMessageProto({ chatTheme: { wallpaper: { kind: 'stockImage', stockImageId: 'img1', dimLevel: Number.NaN } } }),
		'content/invalid-number'
	)
})

test('HB-974 addendum 39: a settingTimestampMs past the 2100 ceiling is refused at build', () => {
	expectThrow(() => buildMessageProto({ chatTheme: { settingTimestampMs: 4_102_444_800_001 } }), 'content/invalid-number')
})

test('HB-974 addendum 39: an in-domain theme round-trips through build and parse', () => {
	const bytes = buildMessageProto({
		chatTheme: { settingTimestampMs: 1_700_000_000_000, wallpaper: { kind: 'stockImage', stockImageId: 'img1', dimLevel: 0.5 } }
	})
	const theme = themeOf(bytes)
	assert.equal(theme.settingTimestampMs, 1_700_000_000_000)
	assert.equal(theme.wallpaper.dimLevel, 0.5)
})
