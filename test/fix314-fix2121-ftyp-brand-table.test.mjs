// fix2121 (HB-957 addendum 12): the ftyp brand table knew
// only qt and M4A — audio (M4B/M4P), image (heic/mif1/avif)
// and 3gp brands all answered video/mp4, refusing honest
// claims and stamping mp4 on non-MP4 containers. The brand
// families now name their own containers. Fully offline.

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

test('fix2121: audio, image and 3GPP brands name their own containers', () => {
	assert.deepEqual(sniffMediaContainer(ftypOf('M4A ')), { container: 'm4a', mimetypes: ['audio/mp4', 'audio/x-m4a'] })
	assert.deepEqual(sniffMediaContainer(ftypOf('M4B ')), { container: 'm4b', mimetypes: ['audio/mp4', 'audio/x-m4b'] })
	assert.deepEqual(sniffMediaContainer(ftypOf('M4P ')), { container: 'm4p', mimetypes: ['audio/mp4', 'audio/x-m4p'] })
	for (const brand of ['heic', 'heix', 'mif1', 'mif2']) {
		assert.deepEqual(sniffMediaContainer(ftypOf(brand)), { container: 'heic', mimetypes: ['image/heic', 'image/heif'] }, brand)
	}
	for (const brand of ['avif', 'avis']) {
		assert.deepEqual(sniffMediaContainer(ftypOf(brand)), { container: 'avif', mimetypes: ['image/avif'] }, brand)
	}
	assert.deepEqual(sniffMediaContainer(ftypOf('3gp4')), { container: '3gpp', mimetypes: ['video/3gpp'] })
	assert.deepEqual(sniffMediaContainer(ftypOf('3g2a')), { container: '3gpp2', mimetypes: ['video/3gpp2'] })
})

test('fix2121 control: isom and qt keep their containers', () => {
	assert.deepEqual(sniffMediaContainer(ftypOf('isom')), { container: 'mp4', mimetypes: ['video/mp4'] })
	assert.deepEqual(sniffMediaContainer(ftypOf('qt  ')), { container: 'quicktime', mimetypes: ['video/quicktime'] })
})

test('fix2121: an honest HEIC claim stands, a video/mp4 claim on M4B refuses', () => {
	const heic = ftypOf('heic')
	const image = (mimetype) => ({
		image: {
			url: 'https://mmg.whatsapp.net/m/abc',
			mimetype,
			mediaKey: KEY,
			directPath: '/m/abc',
			fileSha256: sha256(heic),
			fileEncSha256: computeMediaEncSha256(KEY, 'image', heic),
			fileLength: heic.length,
			mediaBytes: heic
		}
	})
	assert.equal(parseMessageProto(buildMessageProto(image('image/heic'))).content.image.mimetype, 'image/heic')
	assert.throws(() => buildMessageProto(image('image/png')), (err) => err.code === 'content/invalid-mimetype')

	const m4b = ftypOf('M4B ')
	const video = {
		video: {
			url: 'https://mmg.whatsapp.net/m/abc',
			mimetype: 'video/mp4',
			mediaKey: KEY,
			directPath: '/m/abc',
			fileSha256: sha256(m4b),
			fileEncSha256: computeMediaEncSha256(KEY, 'video', m4b),
			fileLength: m4b.length,
			mediaBytes: m4b
		}
	}
	assert.throws(() => buildMessageProto(video), (err) => err.code === 'content/invalid-mimetype')
})
