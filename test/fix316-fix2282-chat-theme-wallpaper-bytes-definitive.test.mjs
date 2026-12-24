// fix2282 (HB-982 addendum 260): customImage wallpaper
// key/hash bytes carrying a definitive refusal field beside
// their lawful 32 bytes still built sendable theme content.
// Each byte field now takes the builder's
// content/invalid-bytes verdict in the wallpaper snapshot,
// before the bytes are copied. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const invalidBytes = (err) => err.code === 'content/invalid-bytes'
const makeService = () => new ChatsService({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })
const lawfulWallpaper = () => ({
	kind: 'customImage',
	directPath: '/wp/abc',
	mediaKey: new Uint8Array(32).fill(7),
	fileEncSha256: new Uint8Array(32).fill(8),
	fileSha256: new Uint8Array(32).fill(9)
})

test('fix2282 control: lawful exact-32 fields build', () => {
	const content = makeService().buildDirectChatThemeContent({ wallpaper: lawfulWallpaper() })
	assert.equal(content.chatTheme.wallpaper.kind, 'customImage')
	assert.equal(content.chatTheme.wallpaper.mediaKey.length, 32)
})

test('fix2282 control: an empty error field states nothing', () => {
	const wallpaper = lawfulWallpaper()
	wallpaper.mediaKey.error = 0
	const content = makeService().buildDirectChatThemeContent({ wallpaper })
	assert.equal(content.chatTheme.wallpaper.mediaKey.length, 32)
})

test('fix2282: definitive bytes in any key/hash field refuse', () => {
	const svc = makeService()
	for (const field of ['mediaKey', 'fileEncSha256', 'fileSha256']) {
		const withError = lawfulWallpaper()
		withError[field].error = 'not issued'
		assert.throws(() => svc.buildDirectChatThemeContent({ wallpaper: withError }), invalidBytes, field)

		const unacknowledged = lawfulWallpaper()
		unacknowledged[field].acknowledged = false
		assert.throws(() => svc.buildDirectChatThemeContent({ wallpaper: unacknowledged }), invalidBytes, field)

		const withErrors = lawfulWallpaper()
		withErrors[field].errors = ['not issued']
		assert.throws(() => svc.buildDirectChatThemeContent({ wallpaper: withErrors }), invalidBytes, field)
	}
})

test('fix2282 contrast: wrong-sized bytes refuse with the same code', () => {
	const wallpaper = lawfulWallpaper()
	wallpaper.mediaKey = new Uint8Array(31).fill(7)
	assert.throws(() => makeService().buildDirectChatThemeContent({ wallpaper }), invalidBytes)
})
