// fix2350 (HB-876 addendum 6): a lawful allowedMediaHosts
// array carrying a definitive refusal field still widened
// the download allowlist and fetched. The array now
// refuses service/invalid-request before any fetch, the
// error-only verdict; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(9)
const PLAIN = new TextEncoder().encode('hello-media-plain')
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const hasCode = (code) => (err) => err && err.code === code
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
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'good.example.test' })])
		]),
	onNode: () => () => {},
	sendNode: () => {}
}
const jsonResponse = () => {
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc' }))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: { get: () => null }
	}
}
const blobResponse = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	headers: { get: () => null }
})
const encryptedBlob = async () => {
	let stored
	const media = new MediaService(port, undefined, {
		fetch: async (url, init) => {
			stored = new Uint8Array(init.body)
			return jsonResponse()
		}
	})
	await media.uploadMedia(PLAIN, { mediaType: 'image', mediaKey: KEY })
	media.dispose()
	return stored
}
const requestFor = (blob, allowedMediaHosts) => ({
	url: 'https://good.example.test/mms/image/abc',
	allowedMediaHosts,
	mediaType: 'image',
	mediaKey: KEY,
	fileSha256: sha256(PLAIN),
	fileEncSha256: sha256(blob)
})
const downloader = (blob) => {
	let fetches = 0
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetches += 1
			return blobResponse(blob)
		}
	})
	return { media, fetches: () => fetches }
}

test('fix2350 control: clean and empty-refusal host arrays still download', async () => {
	const blob = await encryptedBlob()
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const { media, fetches } = downloader(blob)
		const out = await media.downloadMedia(requestFor(blob, Object.assign(['good.example.test'], refusal)))
		assert.deepEqual(out, PLAIN)
		assert.equal(fetches(), 1)
		media.dispose()
	}
})

test('fix2350: a definitive host array refuses invalid-request before any fetch', async () => {
	const blob = await encryptedBlob()
	for (const refusal of [{ error: 'hosts failed' }, { acknowledged: false }, { errors: [{ message: 'hosts failed' }] }]) {
		const { media, fetches } = downloader(blob)
		await assert.rejects(
			() => media.downloadMedia(requestFor(blob, Object.assign(['good.example.test'], refusal))),
			hasCode('service/invalid-request')
		)
		assert.equal(fetches(), 0)
		media.dispose()
	}
})

test('fix2350 contrast: an error-only host list keeps the invalid-request verdict', async () => {
	const blob = await encryptedBlob()
	const { media, fetches } = downloader(blob)
	await assert.rejects(
		() => media.downloadMedia(requestFor(blob, { error: 'hosts failed' })),
		hasCode('service/invalid-request')
	)
	assert.equal(fetches(), 0)
	media.dispose()
})
