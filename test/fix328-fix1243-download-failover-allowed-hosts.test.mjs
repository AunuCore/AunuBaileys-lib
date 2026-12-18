// fix1243 (HB-878 add. 29): download failover ignored caller-allowed
// and url hosts, so an UploadResult round-trip to a custom host failed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { MediaService } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(7)
const PLAINTEXT = new TextEncoder().encode('hello-media-blob-0123456789')
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const mediaConnResult = (hostnames) =>
	node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))])
const jsonResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true, status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}
const bytesResponse = (bytes) => ({
	ok: true, status: 200,
	json: async () => { throw new Error('not json') },
	arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
	headers: { get: (name) => (name === 'content-length' ? String(bytes.length) : null) }
})
const notFound = () => ({
	ok: false, status: 404,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0),
	headers: { get: () => null }
})
const download = async (media, up, extra = {}) => {
	const data = await media.downloadMedia({
		url: up.url, directPath: up.directPath, mediaKey: KEY, mediaType: 'image',
		fileSha256: up.fileSha256, fileEncSha256: up.fileEncSha256, ...extra
	})
	assert.deepEqual([...data], [...PLAINTEXT])
}

test('fix1243: UploadResult round-trip downloads back from the custom host', async () => {
	const CUSTOM = 'media.custom.example'
	const fetched = []
	let storedBlob
	const fetchFn = async (url, init) => {
		const host = new URL(url).hostname
		fetched.push(`${init.method}:${host}`)
		if (init.method === 'POST') {
			storedBlob = new Uint8Array(init.body)
			return jsonResponse({ direct_path: '/mms/image/abc', url: `https://${CUSTOM}/mms/image/abc` })
		}
		return host === CUSTOM ? bytesResponse(storedBlob) : notFound()
	}
	const media = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, { fetch: fetchFn, customUploadHosts: [CUSTOM] })
	const up = await media.uploadMedia(PLAINTEXT, { mediaType: 'image', mediaKey: KEY })
	fetched.length = 0
	await download(media, up)
	assert.ok(fetched.includes(`GET:${CUSTOM}`), `custom host fetched (got ${fetched.join(',')})`)
})

test('fix1243: the url host is a failover candidate when media_conn names only a 404 host', async () => {
	const fetched = []
	let storedBlob
	const fetchFn = async (url, init) => {
		const host = new URL(url).hostname
		fetched.push(`${init.method}:${host}`)
		if (init.method === 'POST') {
			storedBlob = new Uint8Array(init.body)
			return jsonResponse({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc' })
		}
		return host === 'mmg.whatsapp.net' ? bytesResponse(storedBlob) : notFound()
	}
	const media = new MediaService({ query: async () => mediaConnResult(['cdn1.whatsapp.net']) }, undefined, { fetch: fetchFn })
	const up = await media.uploadMedia(PLAINTEXT, { mediaType: 'image', mediaKey: KEY })
	fetched.length = 0
	await download(media, up)
	assert.ok(fetched.includes('GET:mmg.whatsapp.net'), `url host fetched (got ${fetched.join(',')})`)
})

test('fix1243 control: url-only download still works', async () => {
	let storedBlob
	const fetchFn = async (url, init) => {
		if (init.method === 'POST') {
			storedBlob = new Uint8Array(init.body)
			return jsonResponse({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc' })
		}
		return bytesResponse(storedBlob)
	}
	const media = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, { fetch: fetchFn })
	const up = await media.uploadMedia(PLAINTEXT, { mediaType: 'image', mediaKey: KEY })
	const data = await media.downloadMedia({ url: up.url, mediaKey: KEY, mediaType: 'image', fileSha256: up.fileSha256, fileEncSha256: up.fileEncSha256 })
	assert.deepEqual([...data], [...PLAINTEXT])
})
