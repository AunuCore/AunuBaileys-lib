// Follow-up regression tests for the media service: fetch timeout
// (HB-530) and multi-host upload failover (HB-531). Fully offline —
// a scriptable fake SessionPort and fake fetches only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const mediaConnResult = (hostnames) =>
	iqResult([
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))
	])

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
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

	mediaConnQueries() {
		return this.queries.filter((queriedNode) => queriedNode.content?.[0]?.tag === 'media_conn').length
	}
}

// ---- fake fetches -----------------------------------------------------------

const okUploadResponse = (host) => {
	// HB-638: the upload path reads the body bounded and JSON.parses
	// it, so the fake must carry the JSON bytes through arrayBuffer.
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc', url: `https://${host}/mms/image/abc` }))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}

/** A fetch that never settles on its own; it only rejects when its AbortSignal fires. */
const blackHoleFetch = (url, init) =>
	new Promise((resolve, reject) => {
		init.signal?.addEventListener('abort', () => {
			const error = new Error('the fetch was aborted')
			error.name = 'AbortError'
			reject(error)
		})
	})

// ---- HB-530: fetch timeout ----------------------------------------------------

test('fix: a black-holed download fetch times out with service/media-timeout (HB-530)', async () => {
	const port = new FakePort()
	const media = new MediaService(port, undefined, { fetch: blackHoleFetch, timeoutMs: 50 })
	const started = Date.now()
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://mmg.whatsapp.net/mms/image/abc',
				mediaKey: new Uint8Array(32).fill(9),
				mediaType: 'image'
			}),
		(err) => err.code === 'service/media-timeout'
	)
	assert.ok(Date.now() - started < 2000, 'download must settle well before 2s')
})

test('fix: a black-holed upload fetch times out with service/media-timeout (HB-530)', async () => {
	const port = new FakePort()
	port.responder = () => mediaConnResult(['media.example.test'])
	const media = new MediaService(port, undefined, { fetch: blackHoleFetch, timeoutMs: 50 })
	const started = Date.now()
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' }),
		(err) => err.code === 'service/media-timeout'
	)
	assert.ok(Date.now() - started < 2000, 'upload must settle well before 2s')
})

test('fix: an invalid timeoutMs is a structured config error, a valid fetch still succeeds (HB-530)', async () => {
	const port = new FakePort()
	port.responder = () => mediaConnResult(['media.example.test'])
	assert.throws(
		() => new MediaService(port, undefined, { timeoutMs: 0 }),
		(err) => err.code === 'service/invalid-request'
	)
	assert.throws(
		() => new MediaService(port, undefined, { timeoutMs: Number.NaN }),
		(err) => err.code === 'service/invalid-request'
	)

	// Control: a normal fetch under the timeout still round-trips.
	let stored = null
	const fakeFetch = async (url, init) => {
		if (init.method === 'POST') {
			stored = new Uint8Array(init.body)
			return okUploadResponse('media.example.test')
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength)
		}
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch, timeoutMs: 5000 })
	const plaintext = new TextEncoder().encode('hello media world')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image' })
	const downloaded = await media.downloadMedia({
		directPath: uploaded.directPath,
		mediaKey: uploaded.mediaKey,
		mediaType: 'image',
		mediaHost: 'media.example.test'
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
})

// ---- HB-531: upload failover --------------------------------------------------

test('fix: upload fails over to the second host and force-refreshes the media conn (HB-531)', async () => {
	const port = new FakePort()
	port.responder = () => mediaConnResult(['dead.example.test', 'good.example.test'])
	const tried = []
	const fakeFetch = async (url) => {
		const host = new URL(url).hostname
		tried.push(host)
		if (host === 'dead.example.test') {
			return { ok: false, status: 503, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }
		}

		return okUploadResponse(host)
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	const uploaded = await media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.equal(uploaded.url, 'https://good.example.test/mms/image/abc')
	// Both hosts were tried, in advertised order.
	assert.deepEqual(tried, ['dead.example.test', 'good.example.test'])
	// One initial media_conn query plus one forced refresh after the
	// first host failed (the cache was still fresh, so only a forced
	// refresh issues a second query).
	assert.equal(port.mediaConnQueries(), 2)
})

test('fix: custom upload hosts are tried before the server-provided hosts (HB-531)', async () => {
	const port = new FakePort()
	port.responder = () => mediaConnResult(['good.example.test'])
	const tried = []
	const fakeFetch = async (url) => {
		const host = new URL(url).hostname
		tried.push(host)
		if (host === 'custom.example.test') {
			throw new Error('connection refused')
		}

		return okUploadResponse(host)
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch, customUploadHosts: ['custom.example.test'] })
	const uploaded = await media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.deepEqual(tried, ['custom.example.test', 'good.example.test'])
})

test('fix: upload throws service/upload-failed only after every host failed (HB-531)', async () => {
	const port = new FakePort()
	port.responder = () => mediaConnResult(['dead1.example.test', 'dead2.example.test'])
	const tried = []
	const fakeFetch = async (url) => {
		tried.push(new URL(url).hostname)
		return { ok: false, status: 503, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' }),
		(err) => err.code === 'service/upload-failed'
	)
	assert.deepEqual(tried, ['dead1.example.test', 'dead2.example.test'])
})
