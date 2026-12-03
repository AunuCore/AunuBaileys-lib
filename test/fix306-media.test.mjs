// Fix batch 3.0.6 — media regressions.
//
// - HB-796: downloadMedia's directPath branch used an allowlisted
//   mediaHost verbatim, so the placeholder host a.whatsapp.net —
//   a well-formed *.whatsapp.net name that passes the allowlist
//   but never resolves — was fetched as-is and the single-attempt
//   download failed outright. The url branch already folds the
//   placeholder to the default host (D-1698-A); the directPath
//   branch now folds it the same way.
// Fully offline: fake SessionPort + fake fetches.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

// ---- fake SessionPort -------------------------------------------------------

class FakePort {
	async query() {
		throw new Error('no iq expected on the single-attempt download path')
	}
}

// ---- helpers ----------------------------------------------------------------

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const bufferedResponse = (bytes) => ({
	ok: true,
	status: 200,
	json: async () => {
		throw new Error('not json')
	},
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
})

/** A plaintext (HB-724) download request for `bytes` against `extra` locators. */
const plaintextRequest = (bytes, extra = {}) => {
	const digest = sha256(bytes)
	return { mediaType: 'image', fileSha256: digest, fileEncSha256: digest, ...extra }
}

// ---- HB-796: the placeholder host folds on the directPath branch ------------

test('HB-796: a placeholder mediaHost with a directPath is folded to the default media host', async () => {
	const bytes = new TextEncoder().encode('placeholder host payload')
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			if (url.startsWith('https://a.whatsapp.net/')) {
				// The placeholder host does not resolve: any fetch
				// that leaves for it is a failed download.
				throw new Error('ENOTFOUND a.whatsapp.net')
			}

			return bufferedResponse(bytes)
		}
	})
	const out = await media.downloadMedia(
		plaintextRequest(bytes, { directPath: '/mms/image/abc123', mediaHost: 'a.whatsapp.net' })
	)
	assert.deepEqual(out, bytes)
	assert.deepEqual(fetched, ['https://mmg.whatsapp.net/mms/image/abc123'])
})

test('HB-796: an allowlisted mediaHost with a directPath is still used verbatim (control)', async () => {
	const bytes = new TextEncoder().encode('allowlisted host payload')
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			return bufferedResponse(bytes)
		}
	})
	const out = await media.downloadMedia(
		plaintextRequest(bytes, { directPath: '/mms/image/abc123', mediaHost: 'mmg.whatsapp.net' })
	)
	assert.deepEqual(out, bytes)
	assert.deepEqual(fetched, ['https://mmg.whatsapp.net/mms/image/abc123'])
})
