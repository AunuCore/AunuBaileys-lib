// fix311-1762 — HB-878 addendum 36: a download from a
// caller-allowed host (allowedMediaHosts) that answered a
// redirect — same host or a second allowed host — was
// refused, although the first fetch was lawful by the same
// permission. The per-request allowed set now rides into
// the redirect/landing judgement. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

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
	constructor() {
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return mediaConnResult(['good.example.test'])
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

const okUploadResponse = (host) => {
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/v/blob', url: `https://${host}/v/blob` }))
	return {
		ok: true,
		status: 200,
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}

const blobResponse = (blob, url = '') => ({
	ok: true,
	status: 200,
	url,
	headers: { get: () => null },
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
})

const makeBlob = async () => {
	let stored = null
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url, init) => {
			stored = new Uint8Array(init.body)
			return okUploadResponse('good.example.test')
		}
	})
	const plaintext = new TextEncoder().encode('hello media world')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image' })
	return { plaintext, mediaKey: uploaded.mediaKey, blob: stored }
}

test('fix1762: redirect to a second caller-allowed host is followed', async () => {
	const { plaintext, mediaKey, blob } = await makeBlob()
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url) => {
			fetched.push(url)
			if (fetched.length === 1) {
				return {
					ok: false,
					status: 302,
					url: '',
					headers: { get: (name) => (name === 'location' ? 'https://second.example.test/v/blob' : null) },
					arrayBuffer: async () => new ArrayBuffer(0)
				}
			}

			return blobResponse(blob)
		}
	})
	const downloaded = await media.downloadMedia({
		url: 'https://allowed.example.test/v/blob',
		mediaKey,
		mediaType: 'image',
		allowedMediaHosts: ['allowed.example.test', 'second.example.test']
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.equal(fetched.length, 2)
})

test('fix1762: same-host redirect on a caller-allowed host is followed', async () => {
	const { plaintext, mediaKey, blob } = await makeBlob()
	let calls = 0
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async () => {
			calls += 1
			if (calls === 1) {
				return {
					ok: false,
					status: 302,
					url: '',
					headers: { get: (name) => (name === 'location' ? '/v/blob-moved' : null) },
					arrayBuffer: async () => new ArrayBuffer(0)
				}
			}

			return blobResponse(blob)
		}
	})
	const downloaded = await media.downloadMedia({
		url: 'https://allowed.example.test/v/blob',
		mediaKey,
		mediaType: 'image',
		allowedMediaHosts: ['allowed.example.test']
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.equal(calls, 2)
})

test('fix1762 control: redirect to a host nobody allowed is still refused', async () => {
	const { mediaKey } = await makeBlob()
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async () => ({
			ok: false,
			status: 302,
			url: '',
			headers: { get: (name) => (name === 'location' ? 'https://evil.example.test/v/blob' : null) },
			arrayBuffer: async () => new ArrayBuffer(0)
		})
	})
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://allowed.example.test/v/blob',
				mediaKey,
				mediaType: 'image',
				allowedMediaHosts: ['allowed.example.test']
			}),
		(err) => err.code === 'service/download-failed'
	)
})
