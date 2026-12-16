// fix325-h-media-copy-before-cap.test.mjs — batch
// 3.0.25 item 9 (HB-982 addendum 124): the download
// snapshot copied a 128 MiB fileSha256 whole before
// its 32-byte verdict, and the link-preview
// thumbnail was copied whole ahead of its 1 MiB cap.
// The intrinsic length is now judged before any
// copy. The trials measure the arrayBuffers delta
// the verdict costs; controls pin the verdicts
// themselves.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'

const MIB = 1024 * 1024

const arrayBuffers = () => process.memoryUsage().arrayBuffers

const settleGc = () => {
	if (typeof globalThis.gc === 'function') {
		globalThis.gc()
	}
}

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } })) }]
})

test('item 9: an oversize fileSha256 is judged without copying it', async () => {
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => {
			throw new Error('fetch must not run')
		},
		timeoutMs: 5000
	})
	const oversizeHash = new Uint8Array(64 * MIB).fill(7)
	settleGc()
	const before = arrayBuffers()
	await assert.rejects(
		svc.downloadMedia({
			directPath: '/v/k1',
			mediaType: 'image',
			fileSha256: oversizeHash,
			fileEncSha256: new Uint8Array(32).fill(1)
		}),
		(err) => err instanceof KernelError && err.code === 'service/invalid-request'
	)
	const delta = arrayBuffers() - before
	assert.ok(delta < 16 * MIB, `arrayBuffers delta ${delta} suggests the oversize hash was copied`)
	svc.dispose()
})

test('item 9: an oversize thumbnail is judged without copying it', () => {
	const thumbnail = new Uint8Array(64 * MIB).fill(3)
	settleGc()
	const before = arrayBuffers()
	assert.throws(
		() =>
			buildSocialPreview({
				text: 'see https://example.com/page',
				url: 'https://example.com/page',
				jpegThumbnail: thumbnail
			}),
		(err) => err instanceof KernelError && /exceeds the thumbnail byte cap/.test(err.message)
	)
	const delta = arrayBuffers() - before
	assert.ok(delta < 16 * MIB, `arrayBuffers delta ${delta} suggests the oversize thumbnail was copied`)
})

test('item 9 control: a 32-byte hash snapshot still copies and downloads', async () => {
	const { createHash } = await import('node:crypto')
	const blob = new Uint8Array([1, 2, 3, 4])
	const h = new Uint8Array(createHash('sha256').update(blob).digest())
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => ({
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
			body: null,
			headers: { get: (n) => (n === 'content-length' ? String(blob.length) : null) }
		}),
		timeoutMs: 5000
	})
	const out = await svc.downloadMedia({ directPath: '/v/k2', mediaType: 'image', fileSha256: h, fileEncSha256: h })
	assert.deepEqual(out, blob)
	svc.dispose()
})
