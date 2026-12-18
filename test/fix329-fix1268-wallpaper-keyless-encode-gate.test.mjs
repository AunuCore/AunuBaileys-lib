// fix1268 (HB-1018 addendum 113): the wallpaper customImage
// encoder wrote mediaKey/fileEncSha256/fileSha256 as independent
// optional fields, so a keyless wallpaper (directPath + enc hash
// only) encoded and relayed successfully although no peer could
// decrypt it. The media core's decryptability gate (addendum 86)
// now binds the wallpaper arm too.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const KEY = new Uint8Array(32).fill(7)
const SHA = new Uint8Array(32).fill(9)
const ENC = new Uint8Array(32).fill(11)
const DP = '/v/aaa'

const codeOf = (fn) => {
	try {
		fn()
		return 'OK'
	} catch (err) {
		return err?.code ?? String(err)
	}
}

test('fix1268: a keyless wallpaper refuses at encode', () => {
	assert.equal(
		codeOf(() => buildMessageProto({ chatTheme: { wallpaper: { kind: 'customImage', directPath: DP, fileEncSha256: ENC } } })),
		'content/invalid-media-key'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ chatTheme: { wallpaper: { kind: 'customImage', directPath: DP } } })),
		'content/invalid-media-key'
	)
})

test('fix1268: a wire wallpaper whose key was wrong-length no longer relays keyless', () => {
	// Hand-built wire: protocol type 34, theme setting field 13
	// (customImage) carrying a 5-byte mediaKey the parse drops
	// (addendum 153), leaving the arm keyless beside its enc hash.
	const customImage = new ProtoWriter()
		.stringField(1, DP)
		.bytesField(2, new Uint8Array(5))
		.bytesField(3, ENC)
		.finish()
	const theme = new ProtoWriter().bytesField(13, customImage).finish()
	const protocol = new ProtoWriter().varintField(2, 34).bytesField(30, theme).finish()
	const wire = new ProtoWriter().bytesField(12, protocol).finish()
	const parsed = parseMessageProto(wire)
	assert.equal(parsed.content.chatTheme.wallpaper.kind, 'customImage')
	assert.equal(parsed.content.chatTheme.wallpaper.mediaKey, undefined)
	assert.equal(codeOf(() => relayOutgoing(wire)), 'content/invalid-media-key')
})

test('fix1268 control: keyed and plaintext-pair wallpapers still encode', () => {
	assert.ok(buildMessageProto({ chatTheme: { wallpaper: { kind: 'customImage', directPath: DP, mediaKey: KEY, fileEncSha256: ENC } } }).length > 0)
	assert.ok(buildMessageProto({ chatTheme: { wallpaper: { kind: 'customImage', directPath: DP, fileEncSha256: SHA, fileSha256: SHA } } }).length > 0)
})
