// fix331-fix1509 — batch 3.0.31 (HB-698 addendum 55,
// run-3061): two refresh-failure fallbacks surfaced the
// stale pre-refresh verdict after a dispose landed
// during the rescue refresh — the single-attempt
// download rescue rethrew media-too-large and the
// upload all-skipped path broke to its post-loop
// media-too-large, both without a generation assert.
// Both catches now assert the generation first, so a
// dispose during the rescue answers service/disposed
// while an ordinary refresh failure keeps the original
// verdict. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const mediaConnResult = (auth, hosts) =>
	node('iq', { type: 'result' }, [
		node('media_conn', { auth, ttl: '3600' }, hosts.map((h) => node('host', typeof h === 'string' ? { hostname: h } : h)))
	])

class FakePort {
	constructor(responder) {
		this.responder = responder
		this.queries = 0
	}

	async query(queriedNode) {
		this.queries += 1
		return this.responder(queriedNode, this.queries)
	}
}

const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest())
const plainBody = new Uint8Array(400).fill(9)
const plainHash = sha256(plainBody)

const makeDownloadSvc = (onRescueQuery) => {
	const port = new FakePort((n, q) => {
		if (q === 1) {
			return mediaConnResult('auth-1', [{ hostname: 'mmg.whatsapp.net', maxContentLengthBytes: '100' }])
		}

		return onRescueQuery()
	})
	const fetchFn = async (url) => ({
		ok: true,
		status: 200,
		url,
		headers: { get: (name) => (name === 'content-length' ? String(plainBody.length) : null) },
		arrayBuffer: async () => plainBody.buffer.slice(plainBody.byteOffset, plainBody.byteOffset + plainBody.byteLength),
		json: async () => ({})
	})
	return new MediaService(port, undefined, { fetch: fetchFn, now: () => 1_700_000_000_000, timeoutMs: 5000 })
}

const downloadReq = () => ({
	url: 'https://mmg.whatsapp.net/v/blob123',
	mediaType: 'image',
	fileSha256: plainHash,
	fileEncSha256: plainHash
})

test('fix1509 control: a rescue refresh failing without dispose keeps the media-too-large verdict', async () => {
	const svc = makeDownloadSvc(() => {
		throw new Error('iq down')
	})
	await svc.refreshMediaConn(false)
	await assert.rejects(svc.downloadMedia(downloadReq()), (err) => err?.code === 'service/media-too-large')
})

test('fix1509: a dispose during the download rescue refresh answers service/disposed', async () => {
	let svcRef
	const svc = makeDownloadSvc(() => {
		svcRef.dispose()
		throw new Error('iq down')
	})
	svcRef = svc
	await svc.refreshMediaConn(false)
	await assert.rejects(svc.downloadMedia(downloadReq()), (err) => err?.code === 'service/disposed')
})

const makeUploadSvc = (onSecondQuery) => {
	const port = new FakePort((n, q) => {
		if (q === 1) {
			return mediaConnResult('auth-1', [{ hostname: 'mmg.whatsapp.net', maxContentLengthBytes: '10' }])
		}

		return onSecondQuery()
	})
	const fetchFn = async () => {
		throw new Error('fetch must not run: all hosts skipped')
	}
	return new MediaService(port, undefined, { fetch: fetchFn, now: () => 1_700_000_000_000, timeoutMs: 5000 })
}

test('fix1509 control: an all-skipped refresh failing without dispose keeps media-too-large', async () => {
	const svc = makeUploadSvc(() => {
		throw new Error('iq down')
	})
	await assert.rejects(
		svc.uploadMedia(new Uint8Array(100).fill(3), { mediaType: 'image', mediaKey: new Uint8Array(32).fill(7) }),
		(err) => err?.code === 'service/media-too-large'
	)
})

test('fix1509: a dispose during the all-skipped refresh answers service/disposed', async () => {
	let svcRef
	const svc = makeUploadSvc(() => {
		svcRef.dispose()
		throw new Error('iq down')
	})
	svcRef = svc
	await assert.rejects(
		svc.uploadMedia(new Uint8Array(100).fill(3), { mediaType: 'image', mediaKey: new Uint8Array(32).fill(7) }),
		(err) => err?.code === 'service/disposed'
	)
})
