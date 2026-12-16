// Fix 3.0.26 regression tests, cluster B6-content item 122
// (HB-1018 addendum 111): the customImage wallpaper
// directPath encoded verbatim — a traversal or relative
// locator rode into a proto no downloader would fetch, and
// a wire traversal surfaced into a theme the relay then
// refused whole. Encode now judges the media locator
// domain; a wire arm without a usable locator drops, and
// the theme facts still relay.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const craftTheme = (arm) => {
	const setting = new ProtoWriter().stringField(3, 'scheme1').bytesField(13, arm).finish()
	const protoMessage = new ProtoWriter().varintField(2, 34).bytesField(30, setting).finish()
	return new ProtoWriter().bytesField(12, protoMessage).finish()
}

test('HB-1018 add.111: encode refuses traversal and relative wallpaper locators', () => {
	for (const directPath of ['/../etc/passwd', 'v/t62.7118-24/wall', '/v/../secret']) {
		assert.throws(
			() => buildMessageProto({ chatTheme: { colorSchemeId: 'scheme1', wallpaper: { kind: 'customImage', directPath } } }),
			(error) => error.code === 'content/invalid-locator'
		)
	}
})

test('HB-1018 add.111: a wire traversal locator drops the arm and the theme still relays', () => {
	const arm = new ProtoWriter().stringField(1, '/../etc/passwd').bytesField(2, new Uint8Array(32).fill(3)).finish()
	const parsed = parseMessageProto(craftTheme(arm))
	assert.equal(parsed.content.chatTheme.colorSchemeId, 'scheme1')
	assert.equal(parsed.content.chatTheme.wallpaper, undefined)
	assert.ok(buildMessageProto(parsed.content).length > 0, 'the theme re-encodes without the unusable arm')
})

test('HB-1018 add.111: a valid wallpaper locator round-trips', () => {
	const parsed = parseMessageProto(
		buildMessageProto({
			chatTheme: {
				colorSchemeId: 'scheme1',
				wallpaper: { kind: 'customImage', directPath: '/v/t62.7118-24/wall', mediaKey: new Uint8Array(32).fill(3) }
			}
		})
	)
	assert.equal(parsed.content.chatTheme.wallpaper.directPath, '/v/t62.7118-24/wall')
	assert.deepEqual(parsed.content.chatTheme.wallpaper.mediaKey, new Uint8Array(32).fill(3))
})
