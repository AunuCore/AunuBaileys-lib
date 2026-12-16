// fix325-h-media-lifecycle.test.mjs — batch 3.0.25
// items 176, 245, 246 (HB-698 addendum 35, HB-1080,
// HB-1080 addendum 1): start() on a live service
// bumped the generation and killed in-flight work;
// concurrent forced refreshes raced — a slow stale
// refresh overwrote the fresh cache; and a plain
// Error from the iq port escaped refreshMediaConn
// raw instead of the iq verdict. Trials fail without
// the fixes; controls pin dispose/restart and
// KernelError passthrough.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

const blobResp = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
	body: null,
	headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) }
})

const plainReq = (blob, extra = {}) => {
	const h = sha(blob)
	return { mediaType: 'image', fileSha256: h, fileEncSha256: h, ...extra }
}

const deferred = () => {
	let resolve
	let reject
	const promise = new Promise((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

// ---- item 176: start() on a live service is a no-op -------------------------------------------------

test('item 176: start() during an in-flight download does not kill it', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const gate = deferred()
	let fetchStarted = false
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => {
			fetchStarted = true
			await gate.promise
			return blobResp(blob)
		},
		timeoutMs: 5000
	})
	const pending = svc.downloadMedia(plainReq(blob, { directPath: '/v/l1' }))
	while (!fetchStarted) {
		await new Promise((r) => setTimeout(r, 1))
	}

	svc.start()
	gate.resolve()
	const out = await pending
	assert.deepEqual(out, blob)
	svc.dispose()
})

test('item 176 control: dispose then start still revives the service', async () => {
	const blob = new Uint8Array([5, 6, 7, 8])
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => blobResp(blob),
		timeoutMs: 5000
	})
	svc.dispose()
	svc.start()
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/l2' }))
	assert.deepEqual(out, blob)
	svc.dispose()
})

// ---- item 245: refresh coalescing and ordering --------------------------------------------------------

test('item 245: concurrent forced refreshes share one media_conn query', async () => {
	let queries = 0
	const gate = deferred()
	const svc = new MediaService(
		{
			query: async () => {
				queries += 1
				await gate.promise
				return mediaConnResult(['mmg.whatsapp.net'])
			}
		},
		undefined,
		{ fetch: async () => blobResp(new Uint8Array([1])), timeoutMs: 5000 }
	)
	const first = svc.refreshMediaConn(true)
	const second = svc.refreshMediaConn(true)
	gate.resolve()
	const [a, b] = await Promise.all([first, second])
	assert.equal(queries, 1)
	assert.deepEqual(a.hosts.map((h) => h.hostname), ['mmg.whatsapp.net'])
	assert.deepEqual(a.hosts, b.hosts)
	svc.dispose()
})

test('item 245: a stale refresh resolving after a restart does not overwrite the fresh cache', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const staleGate = deferred()
	let queries = 0
	const fetchedHosts = []
	const svc = new MediaService(
		{
			query: async () => {
				queries += 1
				if (queries === 1) {
					await staleGate.promise
					return mediaConnResult(['stale.whatsapp.net'])
				}

				return mediaConnResult(['mmg.whatsapp.net'])
			}
		},
		undefined,
		{
			fetch: async (url) => {
				fetchedHosts.push(new URL(url).hostname)
				return blobResp(blob)
			},
			timeoutMs: 5000
		}
	)
	const stale = svc.refreshMediaConn(true)
	svc.dispose()
	svc.start()
	const fresh = await svc.refreshMediaConn(true)
	assert.deepEqual(fresh.hosts.map((h) => h.hostname), ['mmg.whatsapp.net'])
	staleGate.resolve()
	await stale.catch(() => undefined)
	const out = await svc.downloadMedia(plainReq(blob, { directPath: '/v/l3' }))
	assert.deepEqual(out, blob)
	assert.ok(fetchedHosts.every((h) => h === 'mmg.whatsapp.net'), `fetched ${fetchedHosts}`)
	svc.dispose()
})

// ---- item 246: iq port failures wear the iq verdict ---------------------------------------------------

test('item 246: a plain Error from the iq port becomes iq/query-failed', async () => {
	const svc = new MediaService(
		{
			query: async () => {
				throw new Error('socket boom')
			}
		},
		undefined,
		{ fetch: async () => blobResp(new Uint8Array([1])), timeoutMs: 5000 }
	)
	await assert.rejects(
		svc.refreshMediaConn(true),
		(err) => err instanceof KernelError && err.code === 'iq/query-failed'
	)
	svc.dispose()
})

test('item 246 control: a KernelError from the iq port passes through', async () => {
	const svc = new MediaService(
		{
			query: async () => {
				throw new KernelError('iq/timeout', 'iq timed out', {})
			}
		},
		undefined,
		{ fetch: async () => blobResp(new Uint8Array([1])), timeoutMs: 5000 }
	)
	await assert.rejects(
		svc.refreshMediaConn(true),
		(err) => err instanceof KernelError && err.code === 'iq/timeout'
	)
	svc.dispose()
})
