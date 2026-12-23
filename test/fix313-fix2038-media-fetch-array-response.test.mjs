// fix2038 (HB-676 addendum 234): the malformed-response
// gate let an array fetch answer through, so it failed
// downstream as a host outage and burned failover on a
// port answer outside its contract. An array is a terminal
// invalid-response at the same boundary now. Offline.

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
const download = (svc) =>
	svc.downloadMedia({ directPath: '/v/k1', mediaType: 'image', fileSha256: hash, fileEncSha256: hash })

test('fix2038: an array fetch response refuses invalid-response without failover', async () => {
	let queries = 0
	let fetches = 0
	const svc = new MediaService(
		{
			query: async () => {
				queries += 1
				return mediaConnResult(['mmg.whatsapp.net'])
			}
		},
		undefined,
		{
			fetch: async () => {
				fetches += 1
				return []
			},
			timeoutMs: 5000
		}
	)
	try {
		await assert.rejects(download(svc), (err) => err.code === 'service/invalid-response')
		assert.equal(fetches, 1)
		assert.equal(queries, 1, 'no media_conn refresh behind a malformed answer')
	} finally {
		svc.dispose()
	}
})

test('fix2038 control: an object fetch response still downloads', async () => {
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => ({
			ok: true,
			status: 200,
			url: 'https://mmg.whatsapp.net/v/k1',
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
			body: null,
			headers: { get: (name) => (name === 'content-length' ? String(blob.length) : null) }
		}),
		timeoutMs: 5000
	})
	try {
		assert.deepEqual(await download(svc), blob)
	} finally {
		svc.dispose()
	}
})
