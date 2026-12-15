// fix324-media-failover.test.mjs — batch 3.0.24 items
// 59, 108, 109 (HB-676 addendum 115, HB-796 addendum 1,
// HB-877 addendum 15): a synchronous fetch throw is a
// port contract breach, not a host outage; the
// placeholder media host folds to the default host in
// the failover list; and a body of impossible length is
// the host's misreport, failing over instead of earning
// a terminal blob verdict. Trials fail without the
// fixes; controls pin genuine host failures.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const mkMedia = (fetchFn, hosts = ['mmg.whatsapp.net']) => {
	const port = { query: async () => mediaConnResult(hosts) }
	return new MediaService(port, undefined, { fetch: fetchFn, timeoutMs: 5000 })
}

const respOf = (blob, extra = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) },
	...extra
})

const plainReq = (blob, extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

// ---- item 108: placeholder fold in failover -------------------------------------------

test('item 108: a placeholder-only media_conn downloads from the default host', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const fetched = []
	const svc = mkMedia(
		async (url) => {
			fetched.push(url)
			if (url.includes('a.whatsapp.net')) {
				throw new Error('getaddrinfo ENOTFOUND')
			}

			return respOf(blob)
		},
		['a.whatsapp.net']
	)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/b1' }))
	assert.deepEqual(out, blob)
	assert.ok(fetched.length >= 1)
	assert.ok(fetched.every((url) => url.startsWith('https://mmg.whatsapp.net/')), `fetched ${fetched}`)
	svc.dispose()
})

// ---- item 109: impossible body fails over ------------------------------------------------

test('item 109: an empty body fails over to the next host instead of condemning the blob', async () => {
	const blob = new Uint8Array([5, 6, 7, 8])
	const fetchedHosts = []
	const svc = mkMedia(
		async (url) => {
			fetchedHosts.push(new URL(url).hostname)
			if (url.includes('mmg2.whatsapp.net')) {
				return respOf(blob)
			}

			return respOf(new Uint8Array(0))
		},
		['mmg.whatsapp.net', 'mmg2.whatsapp.net']
	)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/b2' }))
	assert.deepEqual(out, blob)
	assert.deepEqual(fetchedHosts, ['mmg.whatsapp.net', 'mmg2.whatsapp.net'])
	svc.dispose()
})

test('item 109: a too-short encrypted blob is a host misreport on every host', async () => {
	const fetchedHosts = []
	const svc = mkMedia(
		async (url) => {
			fetchedHosts.push(new URL(url).hostname)
			return respOf(new Uint8Array([1, 2, 3, 4, 5]))
		},
		['mmg.whatsapp.net', 'mmg2.whatsapp.net']
	)
	const req = { directPath: '/v/b3', mediaType: 'image', mediaKey: new Uint8Array(32).fill(4), fileSha256: sha(new Uint8Array([9])) }
	await assert.rejects(svc.downloadMedia(req), hasCode('service/download-failed'))
	assert.deepEqual(fetchedHosts, ['mmg.whatsapp.net', 'mmg2.whatsapp.net'], 'both hosts were tried')
	svc.dispose()
})

test('item 109 control: a genuine hash mismatch stays terminal', async () => {
	const fetchedHosts = []
	const svc = mkMedia(
		async (url) => {
			fetchedHosts.push(new URL(url).hostname)
			return respOf(new Uint8Array([1, 2, 3, 4]))
		},
		['mmg.whatsapp.net', 'mmg2.whatsapp.net']
	)
	const req = plainReq(new Uint8Array([9, 9, 9]), { directPath: '/v/b4' })
	await assert.rejects(svc.downloadMedia(req), hasCode('service/media-hash-mismatch'))
	assert.deepEqual(fetchedHosts, ['mmg.whatsapp.net'], 'a real blob verdict never fails over')
	svc.dispose()
})

// ---- item 59: synchronous fetch throw ------------------------------------------------------

test('item 59: a synchronous fetch throw is a malformed response, not a host outage', async () => {
	let calls = 0
	const svc = mkMedia(() => {
		calls += 1
		throw new Error('port exploded synchronously')
	})
	const blob = new Uint8Array([1, 2, 3])
	await assert.rejects(svc.downloadMedia(plainReq(blob, { url: 'https://mmg.whatsapp.net/v/b5' })), hasCode('service/invalid-response'))
	assert.equal(calls, 1)
	svc.dispose()
})

test('item 59 control: an asynchronous fetch rejection stays a download failure', async () => {
	const svc = mkMedia(async () => {
		throw new Error('socket reset')
	})
	const blob = new Uint8Array([1, 2, 3])
	await assert.rejects(svc.downloadMedia(plainReq(blob, { url: 'https://mmg.whatsapp.net/v/b6' })), hasCode('service/download-failed'))
	svc.dispose()
})
