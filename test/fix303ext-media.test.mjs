// Fix 3.0.3-ext regression tests for the media/contacts batch:
// HB-591 add. 3 (onWhatsApp fallback device-suffix normalisation),
// HB-710 add. 1 (download body-phase raw rejections wrapped),
// HB-683 add. 1 (upload size-skips re-evaluated after a conn refresh),
// HB-714 add. 1 (upload body-phase raw failures fail over, only a
// complete-body JSON.parse failure is invalid-response),
// HB-724 (unencrypted media: enc hash == plain hash downloads as
// plaintext, hash-verified, with no media key), and F2 (the
// group-history download type and its HKDF info string).
// Fully offline: fake SessionPort + fake fetches only.

import assert from 'node:assert/strict'
import { createCipheriv, createHash, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { MediaService } from '../dist/esm/services/media.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const mediaConnResult = (hosts, ttl = '3600') =>
	iqResult([
		node(
			'media_conn',
			{ auth: 'auth-token', ttl },
			hosts.map((entry) => {
				const hostname = typeof entry === 'string' ? entry : entry.hostname
				const attrs = { hostname }
				if (typeof entry === 'object' && entry.maxContentLengthBytes !== undefined) {
					attrs.maxContentLengthBytes = String(entry.maxContentLengthBytes)
				}

				return node('host', attrs)
			})
		)
	])

const usyncResult = (users) =>
	iqResult([node('usync', {}, [node('list', {}, users)])])

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder ?? null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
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

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

// ---- fake fetch responses ----------------------------------------------------

const jsonResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}

const okUploadResponse = (host) => jsonResponse({ direct_path: '/mms/image/abc', url: `https://${host}/mms/image/abc` })

const blobResponse = (blob) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
})

// HB-877 addendum 19: a body that proves its completeness
// (content-length) earns the terminal integrity verdict;
// without a proven total the same corruption fails over.
const provenBlobResponse = (blob) => ({
	...blobResponse(blob),
	headers: { get: (name) => (name === 'content-length' ? String(blob.length) : null) }
})

const httpErrorResponse = (status) => ({
	ok: false,
	status,
	json: async () => ({}),
	arrayBuffer: async () => new ArrayBuffer(0)
})

/** A response whose headers arrive fine but whose body read rejects with a raw, code-less error. */
const bodyFailResponse = () => ({
	ok: true,
	status: 200,
	json: async () => {
		throw new Error('body exploded')
	},
	arrayBuffer: async () => {
		throw new Error('body exploded')
	}
})

const plaintext = new TextEncoder().encode('hello media world, this payload is well over ten bytes')
const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

/** Encrypt a blob exactly as the wire format records it, for an explicit HKDF info string. */
const encryptWithInfo = (plain, mediaKey, info) => {
	const expanded = new Uint8Array(hkdfSync('sha256', mediaKey, new Uint8Array(0), new TextEncoder().encode(info), 112))
	const iv = expanded.subarray(0, 16)
	const cipher = createCipheriv('aes-256-cbc', expanded.subarray(16, 48), iv)
	const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
	const mac = createHmac('sha256', expanded.subarray(48, 80)).update(iv).update(ciphertext).digest().subarray(0, 10)
	return new Uint8Array(Buffer.concat([ciphertext, mac]))
}

// ---- HB-591 add. 3: the onWhatsApp fallback strips device suffixes -----------

test('HB-591 add.3: a device-suffixed number answered by the server yields exactly one entry', async () => {
	const port = new FakePort(() =>
		usyncResult([node('user', { jid: '6281234567890@s.whatsapp.net' }, [node('contact', { type: 'in' }, '+6281234567890')])])
	)
	const contacts = new ContactsService(port)
	// Pre-fix the fallback stripped only non-digits, fusing the ':19'
	// device suffix into the number and appending a ghost entry
	// '628123456789019@s.whatsapp.net' (exists:false, unverified)
	// alongside the server's exists:true verdict.
	const results = await contacts.onWhatsApp(['6281234567890:19'])
	assert.deepEqual(results, [{ jid: '6281234567890@s.whatsapp.net', exists: true }])
})

test('HB-591 add.3: an unanswered device-suffixed number gets one normalised unverified entry', async () => {
	const port = new FakePort(() => usyncResult([]))
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628777666:5'])
	assert.deepEqual(results, [{ jid: '628777666@s.whatsapp.net', exists: false, verified: false }])
})

// ---- HB-710 add. 1: download body-phase raw rejections are wrapped -----------

test('HB-710 add.1: a raw body rejection on the single-attempt url path surfaces as service/download-failed', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => bodyFailResponse() })

	await assert.rejects(
		media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/xyz', mediaKey: new Uint8Array(32).fill(3), mediaType: 'image' }),
		(error) => error instanceof KernelError && error.code === 'service/download-failed'
	)
})

test('HB-710 add.1: a raw body rejection on the mediaHost path surfaces as service/download-failed', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => bodyFailResponse() })

	await assert.rejects(
		media.downloadMedia({
			directPath: '/mms/image/xyz',
			mediaHost: 'mmg.whatsapp.net',
			mediaKey: new Uint8Array(32).fill(3),
			mediaType: 'image'
		}),
		(error) => error instanceof KernelError && error.code === 'service/download-failed'
	)
})

// ---- HB-683 add. 1: size-skips are re-evaluated after a conn refresh ---------

test('HB-683 add.1: a host skipped for a low limit is retried when the refreshed conn raises its limit', async () => {
	let connCalls = 0
	const port = new FakePort(() => {
		connCalls += 1
		return connCalls === 1
			? mediaConnResult([{ hostname: 'small.example.test', maxContentLengthBytes: 10 }, 'bad.example.test'])
			: mediaConnResult([{ hostname: 'small.example.test', maxContentLengthBytes: 1_000_000 }, 'bad.example.test'])
	})
	const fetchedHosts = []
	const fetch = async (url) => {
		const host = new URL(url).hostname
		fetchedHosts.push(host)
		return host === 'bad.example.test' ? httpErrorResponse(500) : okUploadResponse(host)
	}
	const media = new MediaService(port, undefined, { fetch })

	// Pre-fix the skip set survived the refresh, so the (now capable)
	// small host was never re-evaluated and the upload failed on
	// every host even though a refreshed, capable host existed.
	const result = await media.uploadMedia(plaintext, { mediaType: 'image' })
	assert.equal(result.directPath, '/mms/image/abc')
	assert.deepEqual(fetchedHosts, ['bad.example.test', 'small.example.test'])
})

// ---- HB-714 add. 1: upload body-phase raw failures fail over -----------------

test('HB-714 add.1: a raw body failure on the first upload host fails over to the next host', async () => {
	const port = new FakePort(() => mediaConnResult(['a.example.test', 'b.example.test']))
	const fetchedHosts = []
	const fetch = async (url) => {
		const host = new URL(url).hostname
		fetchedHosts.push(host)
		return host === 'a.example.test' ? bodyFailResponse() : okUploadResponse(host)
	}
	const media = new MediaService(port, undefined, { fetch })

	// Pre-fix the inner catch converted EVERY body-phase rejection
	// into the terminal service/invalid-response, so host b was
	// never tried.
	const result = await media.uploadMedia(plaintext, { mediaType: 'image' })
	assert.equal(result.directPath, '/mms/image/abc')
	assert.deepEqual(fetchedHosts, ['a.example.test', 'b.example.test'])
})

test('HB-714 add.1: a raw body failure on every upload host ends as service/upload-failed, not invalid-response', async () => {
	const port = new FakePort(() => mediaConnResult(['a.example.test', 'b.example.test']))
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return bodyFailResponse()
	}
	const media = new MediaService(port, undefined, { fetch })

	await assert.rejects(
		media.uploadMedia(plaintext, { mediaType: 'image' }),
		(error) => error instanceof KernelError && error.code === 'service/upload-failed'
	)
	assert.equal(fetches, 2, 'both hosts are attempted before the upload gives up')
})

// ---- HB-724: unencrypted media (enc hash == plain hash) -----------------------

test('HB-724: plaintext media downloads with no media key when the hashes are equal', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => blobResponse(plaintext) })
	const hash = sha256(plaintext)

	const downloaded = await media.downloadMedia({
		url: 'https://mmg.whatsapp.net/mms/image/plain',
		mediaType: 'image',
		fileSha256: hash,
		fileEncSha256: hash
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
})

test('HB-724: plaintext media downloads through the directPath failover path with no media key', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => blobResponse(plaintext) })
	const hash = sha256(plaintext)

	const downloaded = await media.downloadMedia({
		directPath: '/mms/image/plain',
		mediaType: 'image',
		fileSha256: hash,
		fileEncSha256: new Uint8Array(hash)
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
})

test('HB-724: a plaintext blob whose sha256 mismatches the advertised hash is refused', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const tampered = new TextEncoder().encode('tampered plaintext, definitely not the advertised bytes')
	const media = new MediaService(port, undefined, { fetch: async () => provenBlobResponse(tampered) })
	const hash = sha256(plaintext)

	await assert.rejects(
		media.downloadMedia({
			url: 'https://mmg.whatsapp.net/mms/image/plain',
			mediaType: 'image',
			fileSha256: hash,
			fileEncSha256: hash
		}),
		(error) => error instanceof KernelError && error.code === 'service/media-hash-mismatch'
	)
})

test('HB-724: encrypted media with unequal hashes still decrypts under its media key (control)', async () => {
	const port = new FakePort(() => mediaConnResult(['seed.example.test']))
	let stored = null
	let storedHashes = null
	const uploadFetch = async (url, init) => {
		stored = new Uint8Array(init.body)
		return okUploadResponse('seed.example.test')
	}
	const uploader = new MediaService(port, undefined, { fetch: uploadFetch })
	const uploaded = await uploader.uploadMedia(plaintext, { mediaType: 'image' })
	storedHashes = { fileSha256: uploaded.fileSha256, fileEncSha256: uploaded.fileEncSha256 }
	assert.notDeepEqual(storedHashes.fileEncSha256, storedHashes.fileSha256)

	const downloader = new MediaService(port, undefined, { fetch: async () => blobResponse(stored) })
	const downloaded = await downloader.downloadMedia({
		directPath: '/mms/image/abc',
		mediaKey: uploaded.mediaKey,
		mediaType: 'image',
		...storedHashes
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
})

test('HB-724: a malformed supplied hash is rejected as an invalid request, never trusted', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	let fetches = 0
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetches += 1
			return blobResponse(plaintext)
		}
	})

	await assert.rejects(
		media.downloadMedia({
			url: 'https://mmg.whatsapp.net/mms/image/plain',
			mediaType: 'image',
			fileSha256: new Uint8Array(16),
			fileEncSha256: new Uint8Array(16)
		}),
		(error) => error instanceof KernelError && error.code === 'service/invalid-request'
	)
	assert.equal(fetches, 0)
})

// ---- F2: group-history download type ------------------------------------------

test('F2: group-history media decrypts with keys derived from the group-history info string', async () => {
	const mediaKey = new Uint8Array(32).fill(11)
	const blob = encryptWithInfo(plaintext, mediaKey, 'WhatsApp Group History Keys')
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => provenBlobResponse(blob) })

	// Pre-fix 'group-history' had no HKDF entry, so downloadMedia
	// rejected the type outright with service/invalid-request.
	const downloaded = await media.downloadMedia({ directPath: '/mms/document/bundle', mediaKey, mediaType: 'group-history' })
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
})

test('F2: a group-history blob encrypted under a different info string fails its MAC (control)', async () => {
	const mediaKey = new Uint8Array(32).fill(11)
	const blob = encryptWithInfo(plaintext, mediaKey, 'WhatsApp Document Keys')
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => provenBlobResponse(blob) })

	await assert.rejects(
		media.downloadMedia({ directPath: '/mms/document/bundle', mediaKey, mediaType: 'group-history' }),
		(error) => error instanceof KernelError && error.code === 'service/media-mac-mismatch'
	)
})
