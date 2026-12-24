// fix2538 (HB-676 addendum 280): a lawful chunk inside a
// reader.read() Promise carrying a definitive refusal field
// was accepted as the download body. The read Promise is
// judged before adoption, so the refusal takes the
// service/download-failed verdict an error-only read result
// takes (service/invalid-response on the upload leg, the
// same readBoundedBody slot). Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(9)
const PLAIN = new TextEncoder().encode('hello-media-plain')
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
	return { url: 'https://mmg.whatsapp.net/mms/image/abc', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
}
const hasCode = (code) => (err) => err && err.code === code
const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const lawfulPromise = (value) => {
	const promise = Promise.resolve(value)
	promise.error = ''
	promise.errors = []
	promise.acknowledged = true
	return promise
}

const readResponse = (body, wrapRead) => {
	let sent = false
	const reader = {
		read: () => {
			if (sent) {
				return Promise.resolve({ done: true, value: undefined })
			}

			sent = true
			return wrapRead({ done: false, value: body })
		},
		cancel: async () => {}
	}
	return {
		ok: true,
		status: 200,
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		body: { getReader: () => reader, cancel: async () => {} },
		headers: { get: (name) => (name === 'content-length' ? String(body.length) : null) }
	}
}

test('fix2538 control: a lawful read Promise with empty refusal fields downloads', async () => {
	const media = new MediaService(port, undefined, { fetch: async () => readResponse(PLAIN, lawfulPromise) })
	assert.equal(new TextDecoder().decode(await media.downloadMedia(plainRequest())), 'hello-media-plain')
})

test('fix2538: a definitive read Promise refuses download-failed', async () => {
	for (const extra of DEFINITIVE) {
		const media = new MediaService(port, undefined, {
			fetch: async () => readResponse(PLAIN, (result) => Object.assign(Promise.resolve(result), extra))
		})
		await assert.rejects(() => media.downloadMedia(plainRequest()), hasCode('service/download-failed'), JSON.stringify(extra))
	}
})

test('fix2538: a definitive read Promise on the upload leg refuses invalid-response', async () => {
	const payload = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc' }))
	const media = new MediaService(port, undefined, {
		fetch: async () => readResponse(payload, (result) => Object.assign(Promise.resolve(result), { error: 'refused' }))
	})
	await assert.rejects(
		() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }),
		hasCode('service/invalid-response')
	)
})

test('fix2538 contrast: an error-only read result keeps the download-failed verdict', async () => {
	const media = new MediaService(port, undefined, {
		fetch: async () => readResponse(PLAIN, () => Promise.resolve({ error: 'refused' }))
	})
	await assert.rejects(() => media.downloadMedia(plainRequest()), hasCode('service/download-failed'))
})
