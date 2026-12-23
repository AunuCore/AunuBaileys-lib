// fix310-1737-media-url-fragment-refusal.test.mjs — HB-878
// addendum 35 (batch 3.1.0 item 68, LOW): the URL fragment
// was the one locator component no boundary judged — port
// (addendum 4) and userinfo (addendum 12) are refused at
// every facet, and directPath refuses '#' outright. A
// fragment-bearing url rode verbatim into outgoing protos
// and UploadResult.url, and a fragment-only redirect was
// followed to the hop cap. Every locator facet now refuses
// a non-empty fragment like the port and userinfo.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService, computeMediaEncSha256, isValidMediaDownloadUrl } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const KEY = new Uint8Array(32).fill(0x33)

test('the download-url predicate refuses a fragment', () => {
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/abc#frag'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/abc'), true, 'control: the plain locator stands')
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net:8443/v/abc'), false, 'control: port still refused')
})

test('an outgoing proto refuses a fragment-bearing locator', () => {
	const imageContent = (url) => ({
		image: {
			url,
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(5),
			fileEncSha256: computeMediaEncSha256(KEY, 'image', new Uint8Array([1, 2, 3])),
			mediaKey: KEY,
			fileLength: 3,
			directPath: '/v/abc'
		}
	})
	assert.throws(
		() => buildMessageProto(imageContent('https://mmg.whatsapp.net/v/abc#frag')),
		(err) => err.code === 'content/invalid-locator'
	)
	assert.ok(buildMessageProto(imageContent('https://mmg.whatsapp.net/v/abc')).length > 0, 'control: the plain locator encodes')
})

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const mediaConnResult = (hostnames) =>
	node('iq', { type: 'result' }, [
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))
	])
class FakePort {
	constructor() {
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}
	sendNode() {}
	async query() {
		return mediaConnResult(['mmg.whatsapp.net'])
	}
	onNode() {
		return () => {}
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: this.me, registrationId: 42 }
	}
}
const jsonResponse = (obj) => {
	const body = new TextEncoder().encode(JSON.stringify(obj))
	return {
		ok: true,
		status: 200,
		headers: { get: () => null },
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}

test('an upload response url carrying a fragment is dropped for the clean locator', async () => {
	const media = new MediaService(new FakePort(), undefined, {
		fetch: async () => jsonResponse({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc#frag' }),
		timeoutMs: 5000
	})
	const result = await media.uploadMedia(new Uint8Array([1, 2, 3, 4]), { mediaType: 'image' })
	media.dispose?.()
	assert.equal(result.url, 'https://mmg.whatsapp.net/mms/image/abc', 'the fragment never rides into the result')
})

const plainBody = new Uint8Array([9, 8, 7, 6, 5])
const plainHash = sha256(plainBody)
const downloadWith = async (fetchImpl, url) => {
	const media = new MediaService(new FakePort(), undefined, { fetch: fetchImpl, timeoutMs: 5000 })
	try {
		return await media.downloadMedia({ url, fileSha256: plainHash, fileEncSha256: plainHash, mediaType: 'image' })
	} finally {
		media.dispose?.()
	}
}

test('a fragment-bearing download url is refused before any fetch', async () => {
	let fetches = 0
	await assert.rejects(
		() =>
			downloadWith(async () => {
				fetches += 1
				return {
					ok: true,
					status: 200,
					headers: { get: () => null },
					arrayBuffer: async () => plainBody.buffer.slice(plainBody.byteOffset, plainBody.byteOffset + plainBody.byteLength)
				}
			}, 'https://mmg.whatsapp.net/v/abc#frag'),
		(err) => typeof err.code === 'string'
	)
	assert.equal(fetches, 0, 'the dirty locator never reaches the fetch')
})

test('a fragment-only redirect is refused at the first hop', async () => {
	let fetches = 0
	await assert.rejects(
		() =>
			downloadWith(async () => {
				fetches += 1
				return {
					ok: false,
					status: 302,
					headers: { get: (name) => (name === 'location' ? '#loop' : null) },
					arrayBuffer: async () => new ArrayBuffer(0)
				}
			}, 'https://mmg.whatsapp.net/v/abc'),
		(err) => err.code === 'service/download-failed'
	)
	assert.equal(fetches, 1, 'the fragment target is refused like a port or userinfo target')
})
