// Fix 3.0.26 regression tests, cluster B6-content item 28
// (HB-676 addendum 150): a download stream chunk over a
// detached buffer answers an intrinsic length of 0, passed
// the byte gate, and then threw a raw TypeError out of the
// copy — which the resume loop read as a mid-stream
// failure and burned its whole budget on. A detached chunk
// now takes the malformed-stream refusal at once.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	async query() {
		return node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])])
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '111@s.whatsapp.net' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const detachedChunkResponse = () => {
	const buffer = new ArrayBuffer(4)
	const view = new Uint8Array(buffer)
	view.set([1, 2, 3, 4])
	structuredClone(buffer, { transfer: [buffer] })
	let first = true
	return {
		ok: true,
		status: 200,
		body: {
			getReader: () => ({
				read: async () => {
					if (first) {
						first = false
						return { done: false, value: view }
					}

					return { done: true, value: undefined }
				},
				cancel: async () => {},
				releaseLock: () => {}
			})
		},
		arrayBuffer: async () => new ArrayBuffer(0)
	}
}

test('HB-676 add.150: a detached stream chunk is refused at once, with no resume burn', async () => {
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return detachedChunkResponse()
	}

	const media = new MediaService(new FakePort(), undefined, { fetch })
	await assert.rejects(
		media.downloadMedia({
			url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc123',
			mediaKey: new Uint8Array(32).fill(1),
			mediaType: 'image'
		}),
		(error) => error.code === 'service/download-failed'
	)
	assert.equal(fetches, 1, 'the malformed stream is refused on the first fetch, not resumed')
})

test('HB-676 add.150: a healthy body still downloads (plaintext pair control)', async () => {
	const plaintext = new TextEncoder().encode('hello media world')
	const digest = new Uint8Array(createHash('sha256').update(plaintext).digest())
	const fetch = async () => ({
		ok: true,
		status: 200,
		arrayBuffer: async () => plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength)
	})

	const media = new MediaService(new FakePort(), undefined, { fetch })
	const downloaded = await media.downloadMedia({
		url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc123',
		mediaType: 'image',
		fileSha256: digest,
		fileEncSha256: digest
	})
	assert.deepEqual(downloaded, plaintext)
})
