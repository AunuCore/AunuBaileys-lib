// fix323-media-reader-done-value.test.mjs — batch 3.0.23 item 74
// (HB-676 addendum 102): a stream reader answering {done:true,
// value} had its final chunk discarded silently, so a healthy
// download was judged truncated after burning the whole resume
// budget. The malformed result is now refused at once. Trials
// fail without the fix; controls pin the normal reader shape.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const blob = new Uint8Array(50).fill(9)
const sha = new Uint8Array(createHash('sha256').update(blob).digest())
const node = (tag, attrs = {}, content) => (content === undefined ? { tag, attrs } : { tag, attrs, content })

const makeSvc = (fetchFn) => {
	const port = {
		query: async () =>
			node('iq', { type: 'result' }, [node('media_conn', { auth: 'tok', ttl: '60' }, [node('host', { hostname: 'mmg.whatsapp.net' })])]),
		onNode: () => () => {},
		sendNode: () => {}
	}
	return new MediaService(port, undefined, { fetch: fetchFn })
}

const streamResponse = (results) => {
	let index = 0
	return {
		ok: true,
		status: 200,
		headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(blob.length) : null) },
		body: {
			getReader: () => ({
				read: async () => results[Math.min(index++, results.length - 1)],
				cancel: async () => {}
			})
		},
		json: async () => ({}),
		arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
	}
}

const request = { directPath: '/v/abc', fileSha256: sha, fileEncSha256: sha, mediaType: 'image' }

test('item 74: done:true carrying a value is a malformed result, refused on the first fetch', async () => {
	let fetches = 0
	const svc = makeSvc(async () => {
		fetches += 1
		return streamResponse([{ done: true, value: blob }])
	})
	await assert.rejects(svc.downloadMedia(request), hasCode('service/download-failed'))
	assert.equal(fetches, 1, 'the malformed result does not burn the resume budget')
})

test('item 74 control: a normal chunk-then-done reader downloads in one fetch', async () => {
	let fetches = 0
	const svc = makeSvc(async () => {
		fetches += 1
		return streamResponse([
			{ done: false, value: blob },
			{ done: true, value: undefined }
		])
	})
	const out = await svc.downloadMedia(request)
	assert.deepEqual(out, blob)
	assert.equal(fetches, 1)
})
