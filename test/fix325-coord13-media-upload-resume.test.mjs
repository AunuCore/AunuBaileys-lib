// fix325-coord13-media-upload-resume.test.mjs — COORD13 (batch 3.0.25)
//
// Item 374 (HB-1004 addendum 304): the upload loop handed
//   the same hash-bound encrypted array to every failover
//   attempt (and every redirect hop), so a fetch port that
//   wrote into its body argument corrupted the next
//   attempt's blob while the upload still resolved with
//   the original fileEncSha256. The fetch boundary now
//   hands each hop its own copy.
// Item 375 (HB-877 addendum 20): a resume assembly whose
//   206 segment carried another blob's bytes (total and
//   range plausible) failed MAC/hash terminally, although
//   the failure was the serving host's inconsistency and
//   another host held the blob whole. A resumed
//   assembly's integrity failure now fails over; a
//   single-segment body's stays terminal.
//
// Fully offline: fake SessionPort + fake fetches only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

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
		this.responder = responder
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

const headersOf = (map) => ({
	get: (name) => (Object.prototype.hasOwnProperty.call(map, name.toLowerCase()) ? map[name.toLowerCase()] : null)
})

const okUploadResponse = (host) => {
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc', url: `https://${host}/mms/image/abc` }))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: headersOf({})
	}
}

const errorResponse = (status) => ({
	ok: false,
	status,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0),
	headers: headersOf({})
})

const blobResponse = (blob, headers = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	headers: headersOf(headers)
})

const streamOf = (chunks) =>
	new ReadableStream({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk)
			}

			controller.close()
		}
	})

const streamResponse = (status, headers, chunks) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => ({}),
	arrayBuffer: async () => {
		throw new Error('streaming fake has no buffered body')
	},
	body: streamOf(chunks),
	headers: headersOf(headers)
})

const KEY = new Uint8Array(32).fill(9)
const PLAINTEXT = new Uint8Array(100).map((_, i) => i % 251)

const makeBlob = async (mediaKey, plaintext) => {
	const port = new FakePort(() => mediaConnResult(['seed.example.test']))
	let stored = null
	const media = new MediaService(port, undefined, {
		fetch: async (url, init) => {
			stored = new Uint8Array(init.body)
			return okUploadResponse('seed.example.test')
		}
	})
	await media.uploadMedia(plaintext, { mediaType: 'image', mediaKey })
	return stored
}

// ---- item 374: a body-mutating fetch port cannot corrupt the next attempt ----

test('item 374 (HB-1004 add. 304): a fetch port that mutates its upload body does not corrupt the failover attempt', async () => {
	const port = new FakePort(() => mediaConnResult(['first.example.test', 'second.example.test']))
	const seen = []
	const media = new MediaService(port, undefined, {
		fetch: async (url, init) => {
			const host = new URL(url).hostname
			seen.push({ host, body: new Uint8Array(init.body) })
			if (host === 'first.example.test') {
				// The hostile port scribbles over the body
				// it was handed, then fails the attempt.
				init.body[0] ^= 0xff
				init.body[1] ^= 0xff
				return errorResponse(500)
			}

			return okUploadResponse(host)
		}
	})
	const uploaded = await media.uploadMedia(PLAINTEXT, { mediaType: 'image', mediaKey: KEY })
	assert.deepEqual(
		seen.map((entry) => entry.host),
		['first.example.test', 'second.example.test'],
		'the second host must be attempted after the first fails'
	)
	assert.deepEqual(seen[1].body, seen[0].body, 'the failover attempt must send the pristine encrypted blob, not the mutated one')
	const secondHash = new Uint8Array(createHash('sha256').update(seen[1].body).digest())
	assert.deepEqual(secondHash, new Uint8Array(uploaded.fileEncSha256), 'the stored blob must match the fileEncSha256 the upload resolved with')
})

test('item 374 control: a non-mutating port uploads in one attempt', async () => {
	const port = new FakePort(() => mediaConnResult(['only.example.test']))
	let attempts = 0
	const media = new MediaService(port, undefined, {
		fetch: async (url) => {
			attempts += 1
			return okUploadResponse(new URL(url).hostname)
		}
	})
	const uploaded = await media.uploadMedia(PLAINTEXT, { mediaType: 'image', mediaKey: KEY })
	assert.equal(attempts, 1)
	assert.equal(uploaded.fileEncSha256.length, 32)
})

// ---- item 375: a cross-blob resume segment fails over to a whole download ----

test('item 375 (HB-877 add. 20): a resume segment from another blob fails over instead of condemning the blob', async () => {
	const blob = await makeBlob(KEY, PLAINTEXT)
	const otherBlob = await makeBlob(KEY, new Uint8Array(100).fill(7))
	assert.equal(otherBlob.length, blob.length, 'the foreign segment must carry a plausible total')
	const total = blob.length
	const port = new FakePort(() => mediaConnResult(['mixed.example.test', 'whole.example.test']))
	const fetched = []
	const media = new MediaService(port, undefined, {
		fetch: async (url, init) => {
			const host = new URL(url).hostname
			fetched.push(host)
			if (host === 'whole.example.test') {
				return blobResponse(blob)
			}

			const range = init.headers?.Range
			if (range === undefined) {
				// Truncated whole-body answer: 50 of total
				// bytes, cleanly ended — the resume trigger.
				return streamResponse(200, { 'content-length': String(total) }, [blob.subarray(0, 50)])
			}

			assert.equal(range, 'bytes=50-')
			return streamResponse(
				206,
				{ 'content-range': `bytes 50-${total - 1}/${total}`, 'content-length': String(total - 50) },
				[otherBlob.subarray(50)]
			)
		}
	})
	const downloaded = await media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: KEY, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), PLAINTEXT, 'the healthy host whole download must serve the blob')
	assert.deepEqual(fetched, ['mixed.example.test', 'mixed.example.test', 'whole.example.test'])
})

test('item 375 control: a corrupt single-segment body stays a terminal MAC verdict', async () => {
	const blob = await makeBlob(KEY, PLAINTEXT)
	const corrupt = new Uint8Array(blob)
	corrupt[10] ^= 0xff
	const port = new FakePort(() => mediaConnResult(['bad.example.test', 'spare.example.test']))
	const fetched = []
	const media = new MediaService(port, undefined, {
		fetch: async (url) => {
			fetched.push(new URL(url).hostname)
			return blobResponse(corrupt, { 'content-length': String(corrupt.length) })
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ directPath: '/mms/image/abc', mediaKey: KEY, mediaType: 'image' }),
		hasCode('service/media-mac-mismatch')
	)
	assert.deepEqual(fetched, ['bad.example.test'], 'a whole-body MAC failure is the blob property and must not fail over')
})
