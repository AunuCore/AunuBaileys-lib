// fix311-1764 — HB-982 addendum 205: eight dead
// caller-allowed hosts queued ahead of the media_conn
// hosts spent the whole download attempt budget, so the
// server-advertised host holding the blob was never tried.
// Pure allowed hosts now queue behind media_conn hosts;
// configured custom upload hosts keep the front. Offline.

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

const blobResponse = (blob) => ({
	ok: true,
	status: 200,
	url: '',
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

test('fix1764: eight dead allowed hosts do not shadow the media_conn host', async () => {
	const { plaintext, mediaKey, blob } = await makeBlob()
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async (url) => {
			const host = new URL(url).hostname
			fetched.push(host)
			if (host !== 'good.example.test') {
				throw new Error('dead host')
			}

			return blobResponse(blob)
		}
	})
	const dead = Array.from({ length: 8 }, (_, i) => `dead${i}.example.test`)
	const downloaded = await media.downloadMedia({
		directPath: '/v/blob',
		mediaKey,
		mediaType: 'image',
		allowedMediaHosts: dead
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.deepEqual(fetched, ['good.example.test'])
})

test('fix1764 control: a configured custom upload host still queues first', async () => {
	const { plaintext, mediaKey, blob } = await makeBlob()
	const fetched = []
	const media = new MediaService(new FakePort(), undefined, {
		customUploadHosts: ['custom.example.test'],
		fetch: async (url) => {
			const host = new URL(url).hostname
			fetched.push(host)
			if (host === 'custom.example.test') {
				throw new Error('dead custom host')
			}

			return blobResponse(blob)
		}
	})
	const downloaded = await media.downloadMedia({ directPath: '/v/blob', mediaKey, mediaType: 'image' })
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.deepEqual(fetched, ['custom.example.test', 'good.example.test'])
})
