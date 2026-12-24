// fix2231 (HB-878 addendum 42): upload plaintext bytes or
// a supplied media key carrying a definitive refusal
// field still encrypted and uploaded as a stored blob.
// Both now refuse service/invalid-request at the head,
// before any fetch; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(9)
const PLAIN = new TextEncoder().encode('hello-media-plain')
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
const service = () => {
	let fetches = 0
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/mms/image/abc' }))
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetches += 1
			return {
				ok: true,
				status: 200,
				json: async () => JSON.parse(new TextDecoder().decode(body)),
				arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
				headers: { get: () => null }
			}
		}
	})
	return { media, fetches: () => fetches }
}
const withRefusal = (bytes, refusal) => {
	const refused = new Uint8Array(bytes)
	Object.assign(refused, refusal)
	return refused
}
const hasCode = (code) => (err) => err && err.code === code

for (const [label, bytes, mediaKey] of [
	['bytes-error', withRefusal(PLAIN, { error: 'read failed' }), KEY],
	['bytes-acknowledged-false', withRefusal(PLAIN, { acknowledged: false }), KEY],
	['media-key-error', PLAIN, withRefusal(KEY, { error: 'read failed' })],
	['media-key-errors-envelope', PLAIN, withRefusal(KEY, { errors: [{ message: 'read failed' }] })]
]) {
	test(`fix2231: an upload with ${label} refuses invalid-request before any fetch`, async () => {
		const { media, fetches } = service()
		await assert.rejects(() => media.uploadMedia(bytes, { mediaType: 'image', mediaKey }), hasCode('service/invalid-request'))
		assert.equal(fetches(), 0)
	})
}

test('fix2231 contrast: error-only bytes and media key keep the invalid-request verdict', async () => {
	const { media, fetches } = service()
	await assert.rejects(
		() => media.uploadMedia({ error: 'read failed' }, { mediaType: 'image', mediaKey: KEY }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() => media.uploadMedia(PLAIN, { mediaType: 'image', mediaKey: { error: 'read failed' } }),
		hasCode('service/invalid-request')
	)
	assert.equal(fetches(), 0)
})

test('fix2231 control: clean and empty-refusal bytes and media key still upload', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }]) {
		const { media, fetches } = service()
		const out = await media.uploadMedia(withRefusal(PLAIN, refusal), {
			mediaType: 'image',
			mediaKey: withRefusal(KEY, refusal)
		})
		assert.equal(out.directPath, '/mms/image/abc')
		assert.equal(fetches(), 1)
	}
})
