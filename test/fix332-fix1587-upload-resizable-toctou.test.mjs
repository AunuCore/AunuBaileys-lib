// fix332-fix1587 — batch 3.0.32 item 19 (HB-1004 addendum 373,
// run-3072): uploadMedia judged its non-empty and size caps on
// the caller's live view and encrypted that same view after the
// options getters ran — a getter resizing a resizable buffer
// between the judgement and the encryption uploaded an empty
// body as success, or a 5000-byte body past a 1000-byte cap. The
// bytes are now snapshotted at the boundary and every judgement,
// hash and encryption reads the snapshot. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
// UploadResult.fileSha256 carries the digest itself, so it is
// compared as hex against the plaintext's digest.
const digestHex = (digest) => Buffer.from(digest).toString('hex')

const makeService = (maxUploadBytes) => {
	const port = {
		query: async () => ({
			tag: 'iq',
			attrs: {},
			content: [{ tag: 'media_conn', attrs: { auth: 'tok', ttl: '3600' }, content: [{ tag: 'host', attrs: { hostname: 'mmg.whatsapp.net' } }] }]
		})
	}
	const state = { lastBodyLen: -1 }
	const fetchFn = async (url, init) => {
		state.lastBodyLen = init.body ? init.body.length : -1
		return {
			ok: true,
			status: 200,
			url,
			headers: { get: () => null },
			arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ direct_path: '/v/test', url: 'https://mmg.whatsapp.net/v/test' })).buffer,
			body: null
		}
	}
	return { svc: new MediaService(port, undefined, { fetch: fetchFn, maxUploadBytes }), state }
}

const resizableView = (t, length, fill) => {
	if (typeof ArrayBuffer.prototype.resize !== 'function') {
		t.skip('resizable ArrayBuffer is unavailable on this runtime')
		return undefined
	}
	const buffer = new ArrayBuffer(length, { maxByteLength: 10000 })
	return { buffer, bytes: new Uint8Array(buffer).fill(fill) }
}

test('fix1587 control: a plain upload hashes the bytes it was given', async () => {
	const { svc } = makeService(1000)
	const res = await svc.uploadMedia(new Uint8Array(100).fill(7), { mediaType: 'image' })
	assert.equal(digestHex(res.fileSha256), sha(new Uint8Array(100).fill(7)))
})

test('fix1587: a getter shrinking the buffer to zero cannot empty the upload', async (t) => {
	const view = resizableView(t, 100, 7)
	if (view === undefined) return
	const { svc, state } = makeService(1000)
	const options = { mediaKey: undefined, newsletter: undefined }
	Object.defineProperty(options, 'mediaType', { get() { view.buffer.resize(0); return 'image' } })
	const res = await svc.uploadMedia(view.bytes, options)
	assert.equal(digestHex(res.fileSha256), sha(new Uint8Array(100).fill(7)), 'the snapshot, not the shrunken view, was hashed')
	assert.ok(state.lastBodyLen > 100, `the encrypted body carries the snapshot (len=${state.lastBodyLen})`)
})

test('fix1587: a getter growing the buffer past the cap cannot smuggle bytes', async (t) => {
	const view = resizableView(t, 100, 9)
	if (view === undefined) return
	const { svc } = makeService(1000)
	const options = { mediaKey: undefined, newsletter: undefined }
	Object.defineProperty(options, 'mediaType', {
		get() {
			view.buffer.resize(5000)
			new Uint8Array(view.buffer).fill(9)
			return 'image'
		}
	})
	const res = await svc.uploadMedia(view.bytes, options)
	assert.equal(digestHex(res.fileSha256), sha(new Uint8Array(100).fill(9)), 'only the judged 100 bytes were uploaded')
})

test('fix1587 control: an honest over-cap upload still refuses', async () => {
	const { svc } = makeService(1000)
	await assert.rejects(
		svc.uploadMedia(new Uint8Array(5000).fill(9), { mediaType: 'image' }),
		(err) => err instanceof KernelError && err.code === 'service/media-too-large'
	)
})
