// fix1275 (HB-724 addendum 1): on the plaintext download path
// a supplied mediaKey was never judged — a 5-byte garbage key
// rode through a successful plaintext download and only failed
// at the next encrypted one, far from its cause. A present key
// must be 32 bytes on both paths.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const mediaConnResult = (hostnames) =>
	node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))])
const PLAIN = new TextEncoder().encode('plaintext-media-bytes-0123456789')
const PLAIN_SHA = new Uint8Array(createHash('sha256').update(PLAIN).digest())
const ENC = new Uint8Array(32).fill(11)

const makeService = () => new MediaService(
	{ query: async () => mediaConnResult(['mmg.whatsapp.net']) },
	undefined,
	{
		fetch: async (url) => ({
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => PLAIN.buffer.slice(PLAIN.byteOffset, PLAIN.byteOffset + PLAIN.byteLength),
			body: null,
			headers: { get: () => null },
			url
		})
	}
)

test('fix1275: a garbage mediaKey on a plaintext download refuses', async () => {
	const svc = makeService()
	await assert.rejects(
		svc.downloadMedia({ directPath: '/v/aaa', mediaType: 'image', mediaKey: new Uint8Array(5), fileSha256: PLAIN_SHA, fileEncSha256: PLAIN_SHA }),
		(err) => err?.code === 'service/invalid-request'
	)
	await assert.rejects(
		svc.downloadMedia({ directPath: '/v/aaa', mediaType: 'image', mediaKey: 'not-bytes', fileSha256: PLAIN_SHA, fileEncSha256: PLAIN_SHA }),
		(err) => err?.code === 'service/invalid-request'
	)
	svc.dispose()
})

test('fix1275 control: plaintext without a key, and with a sound key, still downloads', async () => {
	const svc = makeService()
	const keyless = await svc.downloadMedia({ directPath: '/v/aaa', mediaType: 'image', fileSha256: PLAIN_SHA, fileEncSha256: PLAIN_SHA })
	assert.equal(keyless.length, PLAIN.length)
	const keyed = await svc.downloadMedia({ directPath: '/v/aaa', mediaType: 'image', mediaKey: new Uint8Array(32).fill(7), fileSha256: PLAIN_SHA, fileEncSha256: PLAIN_SHA })
	assert.equal(keyed.length, PLAIN.length)
	await assert.rejects(
		svc.downloadMedia({ directPath: '/v/aaa', mediaType: 'image', mediaKey: new Uint8Array(5), fileSha256: PLAIN_SHA, fileEncSha256: ENC }),
		(err) => err?.code === 'service/invalid-request'
	)
	svc.dispose()
})
