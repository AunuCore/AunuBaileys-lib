// HB-1055 regression tests: a quoted media stub used to store
// and re-send the quoted message's full media credentials
// (mediaKey + url + directPath + digests), so quoting a 1:1
// media message into a group handed its decryption key and
// locator to members who never received it. The stub now
// crosses parse and build as a sanitised preview: display
// facts stand, credentials and interactive actions do not
// ride along.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const CHAT = '628111@s.whatsapp.net'
const SENDER = '628222@s.whatsapp.net'
const MEDIA_URL = 'https://mmg.whatsapp.net/v/t62.7118-24/12345678_n.enc?ccb=11-4'
const DIRECT_PATH = '/v/t62.7118-24/12345678_n.enc'
const MEDIA_KEY = new Uint8Array(32).fill(7)
const FILE_SHA = new Uint8Array(32).fill(8)
const FILE_ENC_SHA = new Uint8Array(32).fill(9)
// fix2122: the thumbnail must prove a readable JPEG frame
// (SOI + SOF0 16x16 + EOI), not bare SOI/EOI markers.
const THUMB = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
])

const imageStub = () =>
	buildMessageProto({
		image: {
			url: MEDIA_URL,
			mimetype: 'image/jpeg',
			fileSha256: FILE_SHA,
			fileEncSha256: FILE_ENC_SHA,
			mediaKey: MEDIA_KEY,
			directPath: DIRECT_PATH,
			mediaKeyTimestamp: 1765000000,
			fileLength: 12345,
			jpegThumbnail: THUMB,
			caption: 'foto asal',
			height: 480,
			width: 640
		}
	})

const quotedMessage = (stubBytes) =>
	new ProtoWriter()
		.bytesField(
			6,
			new ProtoWriter()
				.stringField(1, 'lihat foto ini')
				.bytesField(
					17,
					new ProtoWriter().stringField(1, 'QMSG1').stringField(2, SENDER).bytesField(3, stubBytes).stringField(4, CHAT).finish()
				)
				.finish()
		)
		.finish()

const containsBytes = (haystack, needle) => {
	for (let i = 0; i + needle.length <= haystack.length; i++) {
		let match = true
		for (let j = 0; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) {
				match = false
				break
			}
		}

		if (match) {
			return true
		}
	}

	return false
}

test('HB-1055: a parsed image stub keeps the preview and drops every credential', () => {
	const parsed = parseMessageProto(quotedMessage(imageStub()))
	const stub = parsed.content.extendedText.quoted.stub.image
	assert.equal(stub.caption, 'foto asal')
	assert.equal(stub.mimetype, 'image/jpeg')
	assert.equal(stub.height, 480)
	assert.equal(stub.width, 640)
	assert.deepEqual([...stub.jpegThumbnail], [...THUMB])
	assert.equal(stub.url, '')
	assert.equal(stub.mediaKey, undefined)
	assert.equal(stub.directPath, undefined)
	assert.equal(stub.fileSha256, undefined)
	assert.equal(stub.fileEncSha256, undefined)
	assert.equal(stub.mediaKeyTimestamp, undefined)
})

test('HB-1055: re-quoting the parsed stub emits no credential bytes on the wire', () => {
	const parsed = parseMessageProto(quotedMessage(imageStub()))
	const rebuilt = buildMessageProto(parsed.content)
	assert.equal(containsBytes(rebuilt, MEDIA_KEY), false, 'the media key must not ride the re-quote')
	assert.equal(containsBytes(rebuilt, FILE_SHA), false)
	assert.equal(containsBytes(rebuilt, FILE_ENC_SHA), false)
	assert.equal(containsBytes(rebuilt, new TextEncoder().encode(DIRECT_PATH)), false)
	assert.equal(containsBytes(rebuilt, new TextEncoder().encode('mmg.whatsapp.net')), false)
	// The preview still renders for the next reader.
	const reparsed = parseMessageProto(rebuilt)
	assert.equal(reparsed.content.extendedText.quoted.stub.image.caption, 'foto asal')
})

test('HB-1055: a caller-built stub with credentials is sanitised at build too', () => {
	const built = buildMessageProto({
		extendedText: {
			text: 'kutip',
			quoted: {
				id: 'QMSG1',
				chat: CHAT,
				sender: SENDER,
				stub: {
					image: {
						url: MEDIA_URL,
						mimetype: 'image/jpeg',
						fileSha256: FILE_SHA,
						mediaKey: MEDIA_KEY,
						directPath: DIRECT_PATH,
						caption: 'foto asal'
					}
				}
			}
		}
	})
	assert.equal(containsBytes(built, MEDIA_KEY), false)
	assert.equal(containsBytes(built, new TextEncoder().encode(DIRECT_PATH)), false)
	const parsed = parseMessageProto(built)
	assert.equal(parsed.content.extendedText.quoted.stub.image.caption, 'foto asal')
	assert.equal(parsed.content.extendedText.quoted.stub.image.mediaKey, undefined)
})

test('HB-1055: an interactive stub keeps its text surface and drops its actions', () => {
	const stub = buildMessageProto({
		buttons: {
			contentText: 'pilih satu',
			footerText: 'kaki',
			buttons: [{ buttonId: 'btn1', displayText: 'Satu' }]
		}
	})
	const parsed = parseMessageProto(quotedMessage(stub))
	const parsedStub = parsed.content.extendedText.quoted.stub.buttons
	assert.equal(parsedStub.contentText, 'pilih satu')
	assert.deepEqual(parsedStub.buttons, [])
	const rebuilt = buildMessageProto(parsed.content)
	assert.equal(containsBytes(rebuilt, new TextEncoder().encode('btn1')), false, 'the button action must not ride the re-quote')
	assert.equal(containsBytes(rebuilt, new TextEncoder().encode('pilih satu')), true, 'the preview text stands')
})

test('HB-1055 control: the quoted message itself still carries its credentials as a top-level send', () => {
	const parsed = parseMessageProto(imageStub())
	assert.deepEqual([...parsed.content.image.mediaKey], [...MEDIA_KEY])
	assert.equal(parsed.content.image.directPath, DIRECT_PATH)
})
