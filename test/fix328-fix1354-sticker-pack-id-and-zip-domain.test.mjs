// fix328-fix1354 — batch 3.0.28 feature-fix (HB-982
// addendum 170, run-3010 hunt): stickerPackId was
// unbounded text — '../../evil' minted a traversal ZIP
// entry and an input the encoder refused only after
// the upload; buildStoredZip wrapped uint16 name/count
// fields. The id is now bound to the plain-file-name
// domain before upload, and the ZIP writer refuses
// over-domain headers.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { buildStickerPack, buildStoredZip } from '../dist/esm/services/sticker-pack.js'

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const webp = () => {
	const data = new Uint8Array(6)
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, 7 | (7 << 14), true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1354: a traversal or over-long pack id refuses before any upload', async () => {
	let uploads = 0
	const upload = {
		uploadMedia: async (bytes, options) => {
			uploads += 1
			const key = new Uint8Array(32).fill(9)
			return {
				directPath: '/v/sticker-pack',
				url: 'https://example.invalid/x',
				mediaKey: key,
				fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
				fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
			}
		}
	}
	for (const stickerPackId of ['../../evil', 'a/b', 'a\\b', 'x'.repeat(300), 'bad\u0007id', '..']) {
		await assert.rejects(
			buildStickerPack({ name: 'P', publisher: 'Q', stickerPackId, stickers: [{ bytes: webp() }], cover: webp() }, { upload }),
			hasCode('sticker-pack/invalid-request'),
			stickerPackId
		)
	}

	assert.equal(uploads, 0)
})

test('fix1354: buildStoredZip refuses uint16 wraps', () => {
	assert.throws(() => buildStoredZip([{ name: 'n'.repeat(70000), bytes: new Uint8Array([1]) }]), hasCode('sticker-pack/invalid-zip'))
	assert.throws(
		() => buildStoredZip(Array.from({ length: 65536 }, () => ({ name: 'a', bytes: new Uint8Array([1]) }))),
		hasCode('sticker-pack/invalid-zip')
	)
})

test('fix1354 control: a plain pack id builds', async () => {
	const input = await buildStickerPack(
		{ name: 'P', publisher: 'Q', stickerPackId: 'My-Pack_1', stickers: [{ bytes: webp() }], cover: webp() },
		{
			upload: {
				uploadMedia: async (bytes, options) => {
					const key = new Uint8Array(32).fill(9)
					return {
						directPath: '/v/sticker-pack',
						url: 'https://example.invalid/x',
						mediaKey: key,
						fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
						fileEncSha256: computeMediaEncSha256(key, options.mediaType, bytes)
					}
				}
			}
		}
	)
	assert.equal(input.trayIconFileName, 'My-Pack_1.webp')
})
