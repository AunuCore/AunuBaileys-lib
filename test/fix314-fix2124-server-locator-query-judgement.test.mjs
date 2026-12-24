// fix2124 (HB-878 addendum 40): server-supplied locators
// were judged on protocol/host/port/userinfo/hash/pathname
// but never on the query — a garbage redirect query was
// fetched verbatim, a control was normalised by the URL
// parser and fetched, and an upload direct_path/url pair
// could carry two different auth queries. The query now
// takes the server-issued directPath judgement everywhere.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY = new Uint8Array(32).fill(9)
const PLAIN = new Uint8Array(60).map((_, i) => (i * 3) % 251)
const plainRequest = () => {
	const hash = sha256(PLAIN)
	return { url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
}

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const mediaConnResult = (hosts) =>
	node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, hosts.map((hostname) => node('host', { hostname })))])

class FakePort {
	constructor(hosts = ['mmg.whatsapp.net']) {
		this.hosts = hosts
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}
	sendNode() {}
	async query() {
		return mediaConnResult(this.hosts)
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
}

const headersOf = (map) => ({ get: (name) => (Object.hasOwn(map, name.toLowerCase()) ? map[name.toLowerCase()] : null) })
const streamOf = (chunks) =>
	new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk)
			controller.close()
		}
	})
const streamResponse = (status, headers, chunks, extra = {}) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => ({}),
	arrayBuffer: async () => {
		throw new Error('streaming fake has no buffered body')
	},
	body: streamOf(chunks),
	headers: headersOf(headers),
	...extra
})
const jsonResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: headersOf({})
	}
}
const scripted = (handlers) => {
	let fetches = 0
	const urls = []
	const fetch = async (url, init) => {
		fetches += 1
		urls.push(url)
		return handlers[Math.min(fetches - 1, handlers.length - 1)](url, init)
	}
	return { fetch, fetches: () => fetches, urls }
}
const mediaWith = (fetch, hosts) => new MediaService(new FakePort(hosts), undefined, { fetch, timeoutMs: 5000 })

for (const [label, location] of [
	['encoded separator in the query', 'https://mmg.whatsapp.net/v/blob?oh=%2e%2e%2fsecret&x=1?y=2'],
	['a control in the query', 'https://mmg.whatsapp.net/v/blob?oh=a\u0001b'],
	['a bare query token', 'https://mmg.whatsapp.net/v/blob?oh']
]) {
	test(`fix2124: a redirect with ${label} is refused and never fetched`, async () => {
		const { fetch, fetches } = scripted([
			() => streamResponse(302, { location }, []),
			() => streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN])
		])
		const media = mediaWith(fetch)
		await assert.rejects(() => media.downloadMedia(plainRequest()), (err) => err.code === 'service/download-failed')
		assert.equal(fetches(), 1, 'the garbage-query target is refused at the gate')
		media.dispose?.()
	})
}

test('fix2124 control: a redirect with a lawful auth query is followed', async () => {
	const { fetch, fetches, urls } = scripted([
		() => streamResponse(302, { location: 'https://mmg.whatsapp.net/v/blob?oh=good&oe=1' }, []),
		() => streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN])
	])
	const media = mediaWith(fetch)
	assert.deepEqual(await media.downloadMedia(plainRequest()), PLAIN)
	assert.equal(fetches(), 2)
	assert.ok(urls[1].includes('oh=good'))
	media.dispose?.()
})

test('fix2124: a landing url with a garbage query is refused', async () => {
	const { fetch } = scripted([
		() => streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN], { url: 'https://mmg.whatsapp.net/v/blob?oh=%2e%2e%2fsecret' })
	])
	const media = mediaWith(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest()), (err) => err.code === 'service/download-failed')
	media.dispose?.()
})

test('fix2124: an upload pair whose queries disagree is refused', async () => {
	const { fetch } = scripted([() => jsonResponse({ direct_path: '/v/blob?oh=good&oe=1', url: 'https://mmg.whatsapp.net/v/blob?oh=evil&oe=2' })])
	const media = mediaWith(fetch)
	await assert.rejects(
		() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }),
		(err) => err.code === 'service/invalid-response'
	)
	media.dispose?.()
})

test('fix2124: an upload url with a garbage query is dropped for the clean direct_path', async () => {
	const { fetch } = scripted([() => jsonResponse({ direct_path: '/v/blob?oh=good', url: 'https://mmg.whatsapp.net/v/blob?oh=%2e%2e%2fsecret' })])
	const media = mediaWith(fetch)
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/v/blob?oh=good')
	assert.equal(out.url, 'https://mmg.whatsapp.net/v/blob?oh=good')
	media.dispose?.()
})

test('fix2124 control: an upload pair with agreeing queries resolves', async () => {
	const { fetch } = scripted([() => jsonResponse({ direct_path: '/v/blob?oh=good&oe=1', url: 'https://mmg.whatsapp.net/v/blob?oh=good&oe=1' })])
	const media = mediaWith(fetch)
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/v/blob?oh=good&oe=1')
	assert.equal(out.url, 'https://mmg.whatsapp.net/v/blob?oh=good&oe=1')
	media.dispose?.()
})
