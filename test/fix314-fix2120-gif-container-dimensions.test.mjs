// fix2120 (HB-1073 addendum 30): GIF bytes were not sniffed
// at all — a wrong mimetype claim was never refuted and the
// logical screen descriptor dimensions never stamped or
// judged. GIF87a/89a now sniff as image/gif and the LSD
// dimensions are judged like the other image headers.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { gifImageDimensions, sniffMediaContainer } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const gifOf = (width, height, header = 'GIF89a') => {
	const bytes = new Uint8Array(13)
	bytes.set([...header].map((c) => c.charCodeAt(0)), 0)
	const view = new DataView(bytes.buffer)
	view.setUint16(6, width, true)
	view.setUint16(8, height, true)
	return bytes
}
const gif = gifOf(640, 480)
const imageWithBytes = (mimetype, extra = {}) => ({
	image: {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype,
		mediaKey: KEY,
		directPath: '/m/abc',
		fileSha256: sha256(gif),
		fileEncSha256: computeMediaEncSha256(KEY, 'image', gif),
		fileLength: gif.length,
		mediaBytes: gif,
		...extra
	}
})

test('fix2120: GIF headers sniff as image/gif and prove LSD dimensions', () => {
	assert.deepEqual(sniffMediaContainer(gif), { container: 'gif', mimetypes: ['image/gif'] })
	assert.deepEqual(gifImageDimensions(gif), { width: 640, height: 480 })
	assert.deepEqual(gifImageDimensions(gifOf(10, 20, 'GIF87a')), { width: 10, height: 20 })
	assert.equal(gifImageDimensions(gifOf(0, 480)), undefined, 'a zero canvas proves nothing')
	assert.equal(sniffMediaContainer(gifOf(0, 480)), undefined, 'a zero-canvas GIF proves no container')
})

test('fix2120: a GIF claimed as image/png refuses, image/gif stamps LSD dimensions', () => {
	assert.throws(() => buildMessageProto(imageWithBytes('image/png', { width: 1, height: 1 })), (err) => err.code === 'content/invalid-mimetype')
	const parsed = parseMessageProto(buildMessageProto(imageWithBytes('image/gif')))
	assert.equal(parsed.content.image.mimetype, 'image/gif')
	assert.equal(parsed.content.image.width, 640)
	assert.equal(parsed.content.image.height, 480)
})

test('fix2120: a refuted GIF dimension claim refuses structured', () => {
	assert.throws(() => buildMessageProto(imageWithBytes('image/gif', { width: 1, height: 1 })), (err) => err.code === 'content/invalid-number')
})
