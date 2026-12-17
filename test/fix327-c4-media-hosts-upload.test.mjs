// fix327-c4-media-hosts-upload.test.mjs — batch
// 3.0.27 cluster C4-media, media service items:
// - 14 (HB-1004 add. 323, fix1080): the
//   downloadMedia allowedMediaHosts walk read an
//   unpinned length, iterated unguarded, and had
//   no examined budget — raw throws escaped the
//   public API, a string length silently dropped
//   the caller's hosts, and a lengthening proxy
//   made the synchronous walk unbounded.
// - 80 (HB-878 add. 27, fix1146): one malformed
//   non-empty upload-response locator condemned
//   a response whose companion locator was valid,
//   orphaning the stored blob.
// Trials fail without the fixes; controls pin the
// honest flows. Fully offline: fake SessionPort
// and fake fetches only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'media_conn',
			attrs: { auth: 'AUTH1', ttl: '3600' },
			content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } }))
		}
	]
})

const blobResp = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (name) => (name === 'content-length' ? String(blob.length) : null) }
})

const jsonResp = (payload) => {
	const bytes = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true,
		status: 200,
		arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
	}
}

const makeService = (fetch) =>
	new MediaService({ query: async () => mediaConnResult(['good.example.test']) }, undefined, { fetch })

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'
const isInvalidResponse = (err) => err instanceof KernelError && err.code === 'service/invalid-response'

// ---- item 14: allowedMediaHosts walk guard ---------------------------------------

const blob = Uint8Array.from({ length: 74 }, (_, i) => (i * 7 + 3) % 251)
const plainReq = (extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

test('fix1080: a throwing allowedMediaHosts element getter earns the structured verdict', async () => {
	const svc = makeService(async () => blobResp(blob))
	const hostile = ['cdn.example.test']
	Object.defineProperty(hostile, '0', {
		get() {
			throw new Error('element boom')
		}
	})
	await assert.rejects(
		() => svc.downloadMedia(plainReq({ url: 'https://cdn.example.test/v/a', allowedMediaHosts: hostile })),
		isInvalidRequest,
		'the raw element throw must not escape downloadMedia'
	)
	svc.dispose()
})

test('fix1080: a throwing allowedMediaHosts iterator earns the structured verdict', async () => {
	const svc = makeService(async () => blobResp(blob))
	const hostile = ['cdn.example.test']
	Object.defineProperty(hostile, Symbol.iterator, {
		value() {
			throw new Error('iterator boom')
		}
	})
	await assert.rejects(
		() => svc.downloadMedia(plainReq({ url: 'https://cdn.example.test/v/a', allowedMediaHosts: hostile })),
		isInvalidRequest
	)
	svc.dispose()
})

test('fix1080: a throwing allowedMediaHosts length getter earns the structured verdict', async () => {
	const svc = makeService(async () => blobResp(blob))
	const hostile = new Proxy(['cdn.example.test'], {
		get(target, prop, receiver) {
			if (prop === 'length') {
				throw new Error('length boom')
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(
		() => svc.downloadMedia(plainReq({ url: 'https://cdn.example.test/v/a', allowedMediaHosts: hostile })),
		isInvalidRequest
	)
	svc.dispose()
})

test('fix1080: a string allowedMediaHosts length is judged unreadable, not read as an empty list', async () => {
	const svc = makeService(async () => blobResp(blob))
	const hostile = new Proxy(['cdn.example.test'], {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return 'x'
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(
		() => svc.downloadMedia(plainReq({ url: 'https://cdn.example.test/v/a', allowedMediaHosts: hostile })),
		(err) => isInvalidRequest(err) && /allowedMediaHosts/.test(err.message) && /could not be read|unreadable/.test(err.message),
		'the verdict must name the unreadable list, not a misleading allowlist refusal'
	)
	svc.dispose()
})

test('fix1080: a lengthening allowedMediaHosts proxy cannot stretch the walk', async () => {
	const svc = makeService(async () => blobResp(blob))
	let lengthReads = 0
	let indexReads = 0
	const hostile = new Proxy(['h0.example.test'], {
		get(target, prop, receiver) {
			if (prop === 'length') {
				lengthReads += 1
				// The first read answers 1 (under the cap); every
				// later read grows, so an unpinned walk never ends.
				return lengthReads === 1 ? 1 : Math.min(lengthReads, 5000)
			}

			if (typeof prop === 'string' && /^\d+$/.test(prop)) {
				indexReads += 1
				return `h${prop}.example.test`
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(
		() => svc.downloadMedia(plainReq({ url: 'https://cdn.example.test/v/a', allowedMediaHosts: hostile })),
		isInvalidRequest,
		'a walk yielding more entries than the pinned length is unreadable'
	)
	assert.ok(indexReads <= 10, `the walk examined ${indexReads} entries; the pinned length must bound it`)
	svc.dispose()
})

test('fix1080 control: an honest allowedMediaHosts list still downloads', async () => {
	const fetched = []
	const svc = makeService(async (url) => {
		fetched.push(url)
		return blobResp(blob)
	})
	const out = await svc.downloadMedia(
		plainReq({ url: 'https://cdn.example.test/v/a', allowedMediaHosts: ['cdn.example.test'] })
	)
	assert.deepEqual(out, blob)
	assert.equal(fetched.length, 1)
	await assert.rejects(
		() =>
			svc.downloadMedia(
				plainReq({ url: 'https://cdn.example.test/v/a', allowedMediaHosts: Array.from({ length: 65 }, (_, i) => `h${i}.example.test`) })
			),
		isInvalidRequest,
		'the 64-host cap still binds an honest list'
	)
	svc.dispose()
})

// ---- item 80: upload-response locator drop -----------------------------------------

const uploadBytes = new TextEncoder().encode('hello media world')

const uploadWithPayload = async (payload) => {
	const svc = makeService(async () => jsonResp(payload))
	try {
		return await svc.uploadMedia(uploadBytes, { mediaType: 'image' })
	} finally {
		svc.dispose()
	}
}

test('fix1146: a malformed direct_path does not shadow a valid companion url', async () => {
	const result = await uploadWithPayload({ direct_path: 'relative/path', url: 'https://good.example.test/mms/abc' })
	assert.equal(result.directPath, '/mms/abc', 'the directPath derives from the valid url pathname')
	assert.equal(result.url, 'https://good.example.test/mms/abc')
})

test('fix1146: a foreign companion url does not shadow a valid direct_path', async () => {
	const result = await uploadWithPayload({ direct_path: '/mms/abc', url: 'https://evil.example.test/mms/abc' })
	assert.equal(result.directPath, '/mms/abc')
	assert.equal(result.url, 'https://good.example.test/mms/abc', 'the url rebuilds from the serving host and the valid direct_path')
})

test('fix1146: an http companion url does not shadow a valid direct_path', async () => {
	const result = await uploadWithPayload({ direct_path: '/mms/abc', url: 'http://good.example.test/mms/abc' })
	assert.equal(result.directPath, '/mms/abc')
	assert.equal(result.url, 'https://good.example.test/mms/abc')
})

test('fix1146 control: both locators broken stays invalid-response', async () => {
	await assert.rejects(
		() => uploadWithPayload({ direct_path: 'relative/path', url: 'https://evil.example.test/mms/abc' }),
		isInvalidResponse
	)
	await assert.rejects(() => uploadWithPayload({ direct_path: 'relative/path' }), isInvalidResponse)
	await assert.rejects(() => uploadWithPayload({ url: 'https://evil.example.test/mms/abc' }), isInvalidResponse)
})

test('fix1146 control: a valid pair that disagrees stays invalid-response', async () => {
	await assert.rejects(
		() => uploadWithPayload({ direct_path: '/mms/abc', url: 'https://good.example.test/mms/other' }),
		isInvalidResponse,
		'two valid locators naming different blobs remain terminal'
	)
})

test('fix1146 control: agreeing and url-only responses still succeed', async () => {
	const pair = await uploadWithPayload({ direct_path: '/mms/abc', url: 'https://good.example.test/mms/abc' })
	assert.equal(pair.directPath, '/mms/abc')
	assert.equal(pair.url, 'https://good.example.test/mms/abc')
	const urlOnly = await uploadWithPayload({ url: 'https://good.example.test/mms/abc' })
	assert.equal(urlOnly.directPath, '/mms/abc')
	const pathOnly = await uploadWithPayload({ direct_path: '/mms/abc' })
	assert.equal(pathOnly.url, 'https://good.example.test/mms/abc')
})
