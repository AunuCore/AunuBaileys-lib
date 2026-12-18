// fix1274 (HB-878 addendum 30): a download request whose valid
// url and valid directPath named different blobs was silently
// fetched from the directPath — the one boundary that picked a
// side without a verdict. The pair now refuses structured,
// like the encoder's judgement of the same pair.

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

const makeService = (fetchedUrls) => new MediaService(
	{ query: async () => mediaConnResult(['mmg.whatsapp.net']) },
	undefined,
	{
		fetch: async (url) => {
			fetchedUrls.push(url)
			return {
				ok: true,
				status: 200,
				json: async () => ({}),
				arrayBuffer: async () => PLAIN.buffer.slice(PLAIN.byteOffset, PLAIN.byteOffset + PLAIN.byteLength),
				body: null,
				headers: { get: () => null },
				url
			}
		}
	}
)

test('fix1274: a valid url/directPath pair naming different blobs refuses', async () => {
	const fetchedUrls = []
	const svc = makeService(fetchedUrls)
	await assert.rejects(
		svc.downloadMedia({ url: 'https://mmg.whatsapp.net/v/bbb', directPath: '/v/aaa', mediaType: 'image', fileSha256: PLAIN_SHA, fileEncSha256: PLAIN_SHA }),
		(err) => err?.code === 'service/invalid-request'
	)
	assert.deepEqual(fetchedUrls, [])
	svc.dispose()
})

test('fix1274 control: an agreeing pair and a url-only request still download', async () => {
	const fetchedUrls = []
	const svc = makeService(fetchedUrls)
	const agreed = await svc.downloadMedia({ url: 'https://mmg.whatsapp.net/v/aaa', directPath: '/v/aaa', mediaType: 'image', fileSha256: PLAIN_SHA, fileEncSha256: PLAIN_SHA })
	assert.equal(agreed.length, PLAIN.length)
	const urlOnly = await svc.downloadMedia({ url: 'https://mmg.whatsapp.net/v/bbb', mediaType: 'image', fileSha256: PLAIN_SHA, fileEncSha256: PLAIN_SHA })
	assert.equal(urlOnly.length, PLAIN.length)
	svc.dispose()
})
