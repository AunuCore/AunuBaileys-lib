// fix2148 (HB-982 addendum 253): the chat-theme wallpaper
// snapshot copied each exact-32 byte field whole, however
// large, before the shared builder judged it — a host-sized
// field was retained in full ahead of its refusal. A field
// past the cap now passes through uncopied and the builder's
// exact-32 verdict speaks as before. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const MIB = 1024 * 1024
const makeService = () => new ChatsService({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })
const lawfulWallpaper = () => ({
	kind: 'customImage',
	directPath: '/wp/abc',
	mediaKey: new Uint8Array(32).fill(7),
	fileEncSha256: new Uint8Array(32).fill(8),
	fileSha256: new Uint8Array(32).fill(9)
})

test('fix2148: a host-sized mediaKey is refused without being copied into the snapshot', () => {
	const svc = makeService()
	const wallpaper = lawfulWallpaper()
	wallpaper.mediaKey = new Uint8Array(48 * MIB).fill(7)
	if (typeof globalThis.gc === 'function') globalThis.gc()
	const before = process.memoryUsage().arrayBuffers
	let retainedDelta = 0
	Object.defineProperty(wallpaper, 'fileEncSha256', {
		get() {
			// The snapshot reads this field after mediaKey:
			// whatever copy it retained of the huge field
			// is measurable here, before the builder runs.
			retainedDelta = process.memoryUsage().arrayBuffers - before
			return new Uint8Array(32).fill(8)
		}
	})
	assert.throws(
		() => svc.buildDirectChatThemeContent({ wallpaper }),
		(err) => err.code === 'content/invalid-bytes'
	)
	assert.ok(retainedDelta < 16 * MIB, `arrayBuffers delta ${retainedDelta} suggests the over-cap mediaKey was copied`)
})

test('fix2148: over-cap hash fields take the same builder verdict', () => {
	const svc = makeService()
	for (const field of ['fileEncSha256', 'fileSha256']) {
		const wallpaper = lawfulWallpaper()
		wallpaper[field] = new Uint8Array(40 * MIB).fill(8)
		assert.throws(
			() => svc.buildDirectChatThemeContent({ wallpaper }),
			(err) => err.code === 'content/invalid-bytes',
			field
		)
	}
})

test('fix2148 contrast: a 33-byte mediaKey refuses with the same code', () => {
	const svc = makeService()
	const wallpaper = lawfulWallpaper()
	wallpaper.mediaKey = new Uint8Array(33).fill(7)
	assert.throws(
		() => svc.buildDirectChatThemeContent({ wallpaper }),
		(err) => err.code === 'content/invalid-bytes'
	)
})

test('fix2148 control: exact-32 fields build and the snapshot copies them', () => {
	const svc = makeService()
	const wallpaper = lawfulWallpaper()
	const content = svc.buildDirectChatThemeContent({ wallpaper })
	assert.equal(content.chatTheme.wallpaper.mediaKey.length, 32)
	assert.notEqual(content.chatTheme.wallpaper.mediaKey, wallpaper.mediaKey)
	assert.deepEqual([...content.chatTheme.wallpaper.mediaKey], [...wallpaper.mediaKey])
})
