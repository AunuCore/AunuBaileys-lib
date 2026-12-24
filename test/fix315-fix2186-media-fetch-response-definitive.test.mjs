// fix2186 (HB-974 addendum 88): a fetch response record
// carrying a definitive refusal field beside a usable
// ok/status read as a successful transfer on both the
// download and upload legs. It now takes the
// download-failed / upload-failed verdict with its body
// discarded unread. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(9)
const PLAIN = new Uint8Array(34).map((_, i) => (i * 3) % 251)
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const port = {
	query: async () =>
		node('iq', { type: 'result' }, [
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])
		]),
	onNode: () => () => {},
	sendNode: () => {}
}
const streamResponse = (body, extra = {}) => {
	const cancels = { count: 0 }
	let sent = false
	const reader = {
		read: async () => {
			if (sent) {
				return { done: true, value: undefined }
			}

			sent = true
			return { done: false, value: body }
		},
		cancel: async () => {
			cancels.count += 1
		}
	}
	const response = {
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		body: {
			getReader: () => reader,
			cancel: async () => {
				cancels.count += 1
			}
		},
		headers: { get: (name) => (name === 'content-length' ? String(body.length) : null) },
		...extra
	}
	return { response, cancels }
}
const plainRequest = () => {
	const hash = sha256(PLAIN)
	return { url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
}
const hasCode = (code) => (err) => err && err.code === code

for (const [label, refusal] of [
	['error', { error: 'transfer failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: [{ message: 'transfer failed' }] }]
]) {
	test(`fix2186: a download response with ${label} beside ok/status fails and discards its body`, async () => {
		const { response, cancels } = streamResponse(PLAIN, refusal)
		const media = new MediaService(port, undefined, { fetch: async () => response })
		await assert.rejects(() => media.downloadMedia(plainRequest()), hasCode('service/download-failed'))
		assert.equal(cancels.count, 1, 'the refused body is discarded unread')
	})

	test(`fix2186: an upload response with ${label} beside ok/status fails and discards its body`, async () => {
		const payload = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc' }))
		const { response, cancels } = streamResponse(payload, refusal)
		const media = new MediaService(port, undefined, { fetch: async () => response })
		await assert.rejects(
			() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }),
			hasCode('service/upload-failed')
		)
		assert.equal(cancels.count, 1, 'the refused body is discarded unread')
	})
}

test('fix2186 contrast: an error-only response without ok/status keeps the download-failed verdict', async () => {
	const media = new MediaService(port, undefined, { fetch: async () => ({ error: 'transfer failed' }) })
	await assert.rejects(() => media.downloadMedia(plainRequest()), hasCode('service/download-failed'))
})

test('fix2186 control: clean and empty-refusal responses still transfer both ways', async () => {
	for (const extra of [{}, { error: '', errors: [], acknowledged: true }]) {
		const download = streamResponse(PLAIN, extra)
		const media = new MediaService(port, undefined, { fetch: async () => download.response })
		assert.deepEqual(await media.downloadMedia(plainRequest()), PLAIN)

		const payload = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc' }))
		const upload = streamResponse(payload, extra)
		const uploader = new MediaService(port, undefined, { fetch: async () => upload.response })
		const out = await uploader.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
		assert.equal(out.directPath, '/mms/image/abc')
	}
})
