// fix2081 (HB-878 addendum 39): the download url's query
// took no verdict — '?oh=%2e%2e%2fsecret', '?x=1?y=2',
// '?justkey' and '?=value' read valid and fetched verbatim,
// while the same auth query on a server-issued directPath
// was judged strictly. One query shape now. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService, isValidMediaDownloadUrl } from '../dist/esm/services/media.js'

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'media_conn',
			attrs: { auth: 'AUTH1', ttl: '3600' },
			content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } }))
		}
	]
})
const blob = new Uint8Array([1, 2, 3, 4])
const hash = new Uint8Array(createHash('sha256').update(blob).digest())
const BASE = 'https://mmg.whatsapp.net/v/k1'

for (const query of ['?oh=%2e%2e%2fsecret', '?x=1?y=2', '?justkey', '?=value', '?', '?oh=abc&oe']) {
	test(`fix2081: malformed query ${query} is not a valid download url`, () => {
		assert.equal(isValidMediaDownloadUrl(`${BASE}${query}`), false)
	})
}

test('fix2081: a malformed-query download refuses before any fetch', async () => {
	let fetches = 0
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => {
			fetches += 1
			throw new Error('must not fetch')
		},
		timeoutMs: 5000
	})
	try {
		await assert.rejects(
			svc.downloadMedia({
				url: `${BASE}?oh=%2e%2e%2fsecret&x=1?y=2`,
				mediaType: 'image',
				fileSha256: hash,
				fileEncSha256: hash
			}),
			(err) => err.code === 'service/invalid-request'
		)
		assert.equal(fetches, 0)
	} finally {
		svc.dispose()
	}
})

test('fix2081 control: a lawful auth query stays valid and downloads', async () => {
	assert.equal(isValidMediaDownloadUrl(`${BASE}?oh=abc&oe=123`), true)
	assert.equal(isValidMediaDownloadUrl(`${BASE}?oh=ab+/cd==&oe=123`), true)
	assert.equal(isValidMediaDownloadUrl(BASE), true)

	let fetchedUrl
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async (url) => {
			fetchedUrl = url
			return {
				ok: true,
				status: 200,
				url: `${BASE}?oh=abc&oe=123`,
				json: async () => ({}),
				arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
				body: null,
				headers: { get: (name) => (name === 'content-length' ? String(blob.length) : null) }
			}
		},
		timeoutMs: 5000
	})
	try {
		const out = await svc.downloadMedia({
			url: `${BASE}?oh=abc&oe=123`,
			mediaType: 'image',
			fileSha256: hash,
			fileEncSha256: hash
		})
		assert.deepEqual(out, blob)
		assert.ok(String(fetchedUrl).includes('oh=abc'))
	} finally {
		svc.dispose()
	}
})
