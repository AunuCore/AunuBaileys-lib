// HB-638 (LOW, parent-verified): uploadMedia parsed the upload
// response with an unbounded response.json(), while the download side
// of the same file enforced readBoundedBody. A compromised upload
// host (or a malicious customUploadHosts entry) could grow the heap
// at will — the parent probe showed a 2 MiB JSON accepted in full
// (heap +2007 KiB) with maxDownloadBytes: 1024, while the same 2 MiB
// blob on the download side was refused with service/media-too-large.
// The fix reads the upload response through readBoundedBody with a
// 1 MiB cap, then JSON.parse. Fully offline: fake SessionPort + fake
// fetches only. NOT a duplicate of the HB-530 addendum (run-1440):
// that was the TIMEOUT facet of the same call; this is the SIZE facet.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

// ---- fake SessionPort (same minimal rig as fix302-media.test.mjs) -------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const mediaConnResult = (hosts) =>
	node('iq', { type: 'result' }, [
		node(
			'media_conn',
			{ auth: 'auth-token', ttl: '3600' },
			hosts.map((hostname) => node('host', { hostname }))
		)
	])

class FakePort {
	constructor(responder) {
		this.responder = responder ?? null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		return this.responder(queriedNode)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const uploadWithFetch = (fetch) => {
	const port = new FakePort(() => mediaConnResult(['good.example.test']))
	return new MediaService(port, undefined, { fetch })
}

const uploadBytes = new TextEncoder().encode('hello media world')

// ---- fake responses ---------------------------------------------------------

const jsonBody = (object) => new TextEncoder().encode(JSON.stringify(object))

/** A response whose body streams in chunks (exercises readBoundedBody's streaming branch). */
const streamedResponse = (bytes, chunkSize = 64 * 1024) => {
	let offset = 0
	return {
		ok: true,
		status: 200,
		body: {
			getReader: () => ({
				read: async () => {
					if (offset >= bytes.byteLength) {
						return { done: true, value: undefined }
					}

					const end = Math.min(offset + chunkSize, bytes.byteLength)
					const value = bytes.slice(offset, end)
					offset = end
					return { done: false, value }
				},
				cancel: async () => {}
			})
		},
		arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
	}
}

/** A response with no stream (exercises the arrayBuffer fallback branch). */
const bufferedResponse = (bytes) => ({
	ok: true,
	status: 200,
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
})

const smallPayload = { direct_path: '/mms/image/abc', url: 'https://good.example.test/mms/image/abc' }
/** The parent probe's shape: a 2 MiB JSON document, far above the 1 MiB upload-response cap. */
const oversizePayload = (size) => {
	const padding = 'x'.repeat(size)
	return { direct_path: '/mms/image/abc', url: 'https://good.example.test/mms/image/abc', padding }
}

// ---- HB-638 -----------------------------------------------------------------

test('HB-638: a streamed upload response above the 1 MiB cap is refused with service/media-too-large', async () => {
	const media = uploadWithFetch(async () => streamedResponse(jsonBody(oversizePayload(2 * 1024 * 1024))))
	await assert.rejects(
		() => media.uploadMedia(uploadBytes, { mediaType: 'image' }),
		(err) => err.code === 'service/media-too-large'
	)
})

test('HB-638: a buffered upload response above the 1 MiB cap is refused with service/media-too-large', async () => {
	const media = uploadWithFetch(async () => bufferedResponse(jsonBody(oversizePayload(2 * 1024 * 1024))))
	await assert.rejects(
		() => media.uploadMedia(uploadBytes, { mediaType: 'image' }),
		(err) => err.code === 'service/media-too-large'
	)
})

test('HB-638: a small streamed upload response still succeeds with the same directPath and url', async () => {
	const media = uploadWithFetch(async () => streamedResponse(jsonBody(smallPayload)))
	const uploaded = await media.uploadMedia(uploadBytes, { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.equal(uploaded.url, 'https://good.example.test/mms/image/abc')
})
