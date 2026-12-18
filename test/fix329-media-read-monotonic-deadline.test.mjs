// fix329-media-read-monotonic-deadline.test.mjs —
// batch 3.0.29 item 61 (HB-764 addendum 3, fix1328): the
// readBoundedBody deadline backstop ran on Date.now() —
// a forward wall-clock jump killed a healthy stream with
// service/media-timeout, a backward jump stretched the
// bound past the fetch timeout for a stalled stream. The
// backstop is monotonic now.
// Fully offline; Date.now is patched per case and always
// restored.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const plain = new TextEncoder().encode('hello-media-329')
const plainSha = new Uint8Array(createHash('sha256').update(plain).digest())
const port = { query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }
const request = {
	url: 'https://mmg.whatsapp.net/v/blob1',
	mediaType: 'image',
	fileSha256: plainSha,
	fileEncSha256: plainSha
}
const emptyChunk = () => ({ done: false, value: new Uint8Array(0) })

const runCase = async (timeoutMs, readerFactory, patchOffset) => {
	const realNow = Date.now
	let patched = false
	const patch = () => {
		if (!patched && patchOffset !== 0) {
			Date.now = () => realNow() + patchOffset
			patched = true
		}
	}
	const svc = new MediaService(port, undefined, {
		timeoutMs,
		fetch: async () => ({
			ok: true,
			status: 200,
			headers: { get: () => null },
			body: {
				getReader: () => {
					const reader = readerFactory()
					const read = reader.read.bind(reader)
					reader.read = async () => {
						patch()
						return read()
					}
					return reader
				}
			},
			arrayBuffer: async () => new ArrayBuffer(0)
		})
	})
	try {
		const bytes = await svc.downloadMedia({ ...request })
		return { outcome: 'RESOLVED', bytes: bytes.length }
	} catch (error) {
		return { outcome: 'THREW', code: error?.code ?? 'raw' }
	} finally {
		Date.now = realNow
		svc.dispose()
	}
}

test('fix1328: a forward wall-clock jump does not kill a healthy stream', async () => {
	const healthy = () => {
		let reads = 0
		return {
			read: async () => {
				reads += 1
				if (reads <= 3000) return emptyChunk()
				if (reads === 3001) return { done: false, value: plain }
				return { done: true }
			},
			cancel: async () => {}
		}
	}
	const jumped = await runCase(5000, healthy, 60_000)
	assert.equal(jumped.outcome, 'RESOLVED', `the healthy stream must complete (got ${jumped.code ?? jumped.outcome})`)
	assert.equal(jumped.bytes, plain.length)
})

test('fix1328: a backward wall-clock jump does not stretch the bound for a stalled stream', async () => {
	const counter = { reads: 0 }
	const stalled = () => ({
		read: async () => {
			counter.reads += 1
			if (counter.reads > 300_000) return { done: true }
			return emptyChunk()
		},
		cancel: async () => {}
	})
	const outcome = await runCase(150, stalled, -3_600_000)
	assert.equal(outcome.code, 'service/media-timeout', 'the monotonic backstop must still fire')
	assert.ok(counter.reads < 300_000, `the stalled stream must stop at the bound (reads=${counter.reads})`)
})

test('fix1328 control: no jump, a stalled stream times out', async () => {
	const stalled = () => ({
		read: async () => emptyChunk(),
		cancel: async () => {}
	})
	const outcome = await runCase(150, stalled, 0)
	assert.equal(outcome.code, 'service/media-timeout')
})
