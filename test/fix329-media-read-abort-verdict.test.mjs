// fix329-media-read-abort-verdict.test.mjs —
// batch 3.0.29 item 62 (HB-698 addendum 49, fix1329): the
// periodic readBoundedBody check threw mediaTimeoutError
// for a signal abort as well as for the deadline — a
// dispose landing exactly on the 1024-read boundary was
// judged the failoverable service/media-timeout instead
// of the terminal service/disposed the same dispose
// answers one read earlier or later. The check now
// separates the conditions through abortVerdict.
// Fully offline.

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

const makeService = (readerFactory) =>
	new MediaService(port, undefined, {
		timeoutMs: 5000,
		fetch: async () => ({
			ok: true,
			status: 200,
			headers: { get: () => null },
			body: { getReader: () => readerFactory() },
			arrayBuffer: async () => new ArrayBuffer(0)
		})
	})

const boundaryCase = async (disposeAtRead) => {
	let svc
	const readerFactory = () => {
		let reads = 0
		return {
			read: async () => {
				reads += 1
				const at = reads
				return {
					get done() {
						if (at === disposeAtRead) svc.dispose()
						return false
					},
					value: new Uint8Array(0)
				}
			},
			cancel: async () => {}
		}
	}
	svc = makeService(readerFactory)
	try {
		await svc.downloadMedia({ ...request })
		return 'RESOLVED'
	} catch (error) {
		return error?.code ?? 'raw'
	}
}

test('fix1329: a dispose landing on the 1024-read boundary answers service/disposed', async () => {
	assert.equal(await boundaryCase(1024), 'service/disposed')
})

test('fix1329 control: a dispose off the boundary answers service/disposed', async () => {
	assert.equal(await boundaryCase(500), 'service/disposed')
})

test('fix1329 control: a dispose during a stalled read answers service/disposed', async () => {
	const svc = makeService(() => ({
		read: () => new Promise(() => {}),
		cancel: async () => {}
	}))
	const pending = svc.downloadMedia({ ...request }).then(
		() => 'RESOLVED',
		(error) => error?.code ?? 'raw'
	)
	await new Promise((resolve) => setTimeout(resolve, 50))
	svc.dispose()
	assert.equal(await pending, 'service/disposed')
})
