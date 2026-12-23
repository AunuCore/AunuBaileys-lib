// fix2039 (HB-878 addendum 37): a present non-string
// response.url was discarded as absent, so an internally
// redirected download resolved with no allowlist judgement
// of its landing host. Only an absent or empty url is no
// landing evidence now; a present non-string url refuses
// download-failed like an unreadable url getter. Offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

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
const label = (value) => (Array.isArray(value) ? 'array' : `${typeof value}:${String(value)}`)

const makeService = (url) =>
	new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => ({
			ok: true,
			status: 200,
			url,
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
			body: null,
			headers: { get: (name) => (name === 'content-length' ? String(blob.length) : null) }
		}),
		timeoutMs: 5000
	})
const download = (svc) =>
	svc.downloadMedia({ directPath: '/v/k1', mediaType: 'image', fileSha256: hash, fileEncSha256: hash })

for (const url of [0, true, Number.NaN, [], false, null]) {
	test(`fix2039: a response.url of ${label(url)} refuses download-failed`, async () => {
		const svc = makeService(url)
		try {
			await assert.rejects(download(svc), (err) => err.code === 'service/download-failed')
		} finally {
			svc.dispose()
		}
	})
}

test('fix2039 control: absent, empty and same-host urls still download', async () => {
	for (const url of [undefined, '', 'https://mmg.whatsapp.net/v/k1']) {
		const svc = makeService(url)
		try {
			assert.deepEqual(await download(svc), blob)
		} finally {
			svc.dispose()
		}
	}
})
