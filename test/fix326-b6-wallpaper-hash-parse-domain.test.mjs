// Fix 3.0.26 regression tests, cluster B6-content item 123
// (HB-982 addendum 153): the wallpaper parse surfaced
// mediaKey / fileEncSha256 / fileSha256 of any length, so a
// wire theme carrying 1-byte key material parsed into a
// shape the encoder refused at relay. Wrong-length key
// material now reads as absent and the theme relays.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const craftTheme = (arm) => {
	const setting = new ProtoWriter().stringField(3, 'scheme1').bytesField(13, arm).finish()
	const protoMessage = new ProtoWriter().varintField(2, 34).bytesField(30, setting).finish()
	return new ProtoWriter().bytesField(12, protoMessage).finish()
}

test('HB-982 add.153: wrong-length wire key material reads as absent and the theme relays', () => {
	const arm = new ProtoWriter()
		.stringField(1, '/v/t62.7118-24/wall')
		.bytesField(2, new Uint8Array([1]))
		.bytesField(3, new Uint8Array([2]))
		.bytesField(4, new Uint8Array(32).fill(4))
		.finish()
	const parsed = parseMessageProto(craftTheme(arm))
	const wallpaper = parsed.content.chatTheme.wallpaper
	assert.equal(wallpaper.directPath, '/v/t62.7118-24/wall')
	assert.equal(wallpaper.mediaKey, undefined)
	assert.equal(wallpaper.fileEncSha256, undefined)
	assert.deepEqual(wallpaper.fileSha256, new Uint8Array(32).fill(4))
	assert.ok(buildMessageProto(parsed.content).length > 0, 'the theme re-encodes without the bad key material')
})

test('HB-982 add.153: encode refuses wrong-length key material structurally', () => {
	assert.throws(
		() =>
			buildMessageProto({
				chatTheme: {
					colorSchemeId: 'scheme1',
					wallpaper: { kind: 'customImage', directPath: '/v/t62.7118-24/wall', mediaKey: new Uint8Array([1]) }
				}
			}),
		(error) => error.code.startsWith('content/')
	)
})
