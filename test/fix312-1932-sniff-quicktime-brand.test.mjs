// fix1932 (HB-957 addendum 10): the ftyp sniff answered
// mp4 for every non-M4A brand, so a QuickTime .mov (brand
// "qt  ") refused an honest video/quicktime claim and
// stamped video/mp4. The qt brand now names quicktime.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { sniffMediaContainer } from '../dist/esm/services/media-inspect.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const KEY = new Uint8Array(32).fill(7)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const ftypOf = (brand) => {
	const bytes = new Uint8Array(32)
	bytes.set([0x00, 0x00, 0x00, 0x18], 0)
	bytes.set([...'ftyp'].map((c) => c.charCodeAt(0)), 4)
	bytes.set([...brand].map((c) => c.charCodeAt(0)), 8)
	return bytes
}

test('fix1932: the qt brand sniffs quicktime, isom stays mp4', () => {
	assert.deepEqual(sniffMediaContainer(ftypOf('qt  ')), { container: 'quicktime', mimetypes: ['video/quicktime'] })
	assert.deepEqual(sniffMediaContainer(ftypOf('isom')), { container: 'mp4', mimetypes: ['video/mp4'] })
})

test('fix1932: a quicktime claim stands on qt bytes, an mp4 claim refuses', () => {
	const mov = ftypOf('qt  ')
	const video = (mimetype) => ({
		video: {
			url: 'https://mmg.whatsapp.net/m/abc',
			mimetype,
			mediaKey: KEY,
			directPath: '/m/abc',
			fileSha256: sha256(mov),
			fileEncSha256: computeMediaEncSha256(KEY, 'video', mov),
			fileLength: mov.length,
			mediaBytes: mov
		}
	})
	const parsed = parseMessageProto(buildMessageProto(video('video/quicktime')))
	assert.equal(parsed.content.video.mimetype, 'video/quicktime')
	assert.throws(() => buildMessageProto(video('video/mp4')), (err) => err.code === 'content/invalid-mimetype')
})
