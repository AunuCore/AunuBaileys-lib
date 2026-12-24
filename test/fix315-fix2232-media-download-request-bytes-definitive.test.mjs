// fix2232 (HB-876 addendum 5): download request bytes
// (mediaKey, fileSha256, fileEncSha256) carrying a
// definitive refusal field still decrypted and verified
// as sound credentials. Each now refuses
// service/invalid-request on the raw snapshot read,
// before any fetch; empty refusal fields stay lawful.
// Fully offline.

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
// Upload once through a throwaway service to mint the
// encrypted blob the download request then names.
const encryptedBlob = async () => {
	let stored
	const media = new MediaService(port, undefined, {
		fetch: async (url, init) => {
			stored = new Uint8Array(init.body)
			return jsonResponse()
		}
	})
	await media.uploadMedia(PLAIN, { mediaType: 'image', mediaKey: KEY })
	return stored
}
const withRefusal = (bytes, refusal) => {
	const refused = new Uint8Array(bytes)
	Object.assign(refused, refusal)
	return refused
}
const hasCode = (code) => (err) => err && err.code === code
const requestFor = (blob, extra = {}) => ({
	url: 'https://good.example.test/mms/image/abc',
	allowedMediaHosts: ['good.example.test'],
	mediaType: 'image',
	mediaKey: KEY,
	fileSha256: sha256(PLAIN),
	fileEncSha256: sha256(blob),
	...extra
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

for (const [label, extraOf] of [
	['media-key-error', () => ({ mediaKey: withRefusal(KEY, { error: 'read failed' }) })],
	['file-sha256-acknowledged-false', () => ({ fileSha256: withRefusal(sha256(PLAIN), { acknowledged: false }) })],
	['file-enc-sha256-errors-envelope', (blob) => ({ fileEncSha256: withRefusal(sha256(blob), { errors: [{ message: 'read failed' }] }) })]
]) {
	test(`fix2232: a download request with ${label} refuses invalid-request before any fetch`, async () => {
		const blob = await encryptedBlob()
		const request = requestFor(blob, extraOf(blob))
		const { media, fetches } = downloader(blob)
		await assert.rejects(() => media.downloadMedia(request), hasCode('service/invalid-request'))
		assert.equal(fetches(), 0)
	})
}

test('fix2232 contrast: an error-only media key keeps the invalid-request verdict', async () => {
	const blob = await encryptedBlob()
	const { media, fetches } = downloader(blob)
	await assert.rejects(
		() => media.downloadMedia(requestFor(blob, { mediaKey: { error: 'read failed' } })),
		hasCode('service/invalid-request')
	)
	assert.equal(fetches(), 0)
})

test('fix2232 control: clean and empty-refusal request bytes still download and decrypt', async () => {
	const blob = await encryptedBlob()
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }]) {
		const { media, fetches } = downloader(blob)
		const out = await media.downloadMedia(
			requestFor(blob, {
				mediaKey: withRefusal(KEY, refusal),
				fileSha256: withRefusal(sha256(PLAIN), refusal),
				fileEncSha256: withRefusal(sha256(blob), refusal)
			})
		)
		assert.deepEqual(out, PLAIN)
		assert.equal(fetches(), 1)
	}
})
