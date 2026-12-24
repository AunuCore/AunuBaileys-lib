// fix2537 (HB-974 addendum 91): a lawful download response
// inside a fetch Promise carrying a definitive refusal field
// was accepted as the media. The fetch Promise is judged
// before adoption (the fix2536 root in raceFetch), its body
// discarded unread, and the refusal takes the
// service/download-failed verdict a definitive response
// takes. Fully offline.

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

test('fix2537 control: a lawful fetch Promise with empty refusal fields downloads', async () => {
	const { response } = streamResponse(PLAIN)
	const media = new MediaService(port, undefined, { fetch: () => lawfulPromise(response) })
	assert.equal(new TextDecoder().decode(await media.downloadMedia(plainRequest())), 'hello-media-plain')
})

test('fix2537: a definitive fetch Promise refuses download-failed and discards its body', async () => {
	for (const extra of DEFINITIVE) {
		const { response, cancels } = streamResponse(PLAIN)
		const media = new MediaService(port, undefined, {
			fetch: () => Object.assign(Promise.resolve(response), extra)
		})
		await assert.rejects(() => media.downloadMedia(plainRequest()), hasCode('service/download-failed'), JSON.stringify(extra))
		assert.equal(cancels.count, 1, 'the refused body is discarded unread')
	}
})

test('fix2537 contrast: an error-only download response keeps the download-failed verdict', async () => {
	const media = new MediaService(port, undefined, { fetch: async () => ({ error: 'refused' }) })
	await assert.rejects(() => media.downloadMedia(plainRequest()), hasCode('service/download-failed'))
})
