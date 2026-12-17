// fix313-g-media.test.mjs — Batch G (3.0.13) regression tests for the
// media upload/download batch:
// - HB-676 add. 19: bodyWithTimeout assumed the body operation
//   returns a thenable; a plain return value was reported as a host
//   failure (upload) or burned the whole resume budget (download).
//   The return value is now adopted with Promise.resolve, mirroring
//   raceFetch (HB-676 add. 15).
// - HB-768 add. 1: ClientConfigOptions still declared three
//   consumer-less media options (fetchAgent / customUploadHosts /
//   mediaCache). They are removed, mirroring HB-768 itself.
// - HB-878 add. 4: a non-default port passed the media redirect
//   gates (redirectTarget + assertFinalUrlAllowed). Both now refuse
//   an explicit port, mirroring parseMediaHost.
// - HB-878 add. 5: the upload-response url gate was port-blind; an
//   allowlisted host on an arbitrary port was embedded verbatim
//   into outgoing protos. The gate now refuses an explicit port.
// - HB-953: an empty-string mention was encoded verbatim as an
//   empty mentionedJid and the build resolved as success.
//   optMentions now refuses ''.
// - HB-957: downloadMedia's encrypted branch never verified the
//   decrypted plaintext against fileSha256. It now refuses a
//   mismatch with service/media-hash-mismatch, like the plaintext
//   branch (HB-724).
// - HB-965: NEWSLETTER_MEDIA_PATH had no gif entry, so gif uploads
//   to a newsletter were refused service/unsupported. The gif entry
//   is derived from the video entry, like sticker from image.
// - HB-973: MessagesService.send() emitted keyless non-plaintext
//   media no peer could ever decrypt. send() now refuses it up
//   front, before the lock and any dead-letter.
// - HB-973 add. 1: the HB-973 refusal only covered the five
//   top-level media kinds; keyless non-plaintext media nested in
//   stickerAudio.sticker / stickerAudio.audio / product.image
//   still sent as a false success. The check now descends into
//   those composite slots too.
// - HB-974: PhotoReactions.prepare() validated an upload answer
//   only by its url; a descriptor without fileSha256 poisoned the
//   6-hour cache. The descriptor is now validated before caching.
//
// Fully offline: fake ports + fake fetches only.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createCipheriv, createHash, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService, NEWSLETTER_MEDIA_PATH } from '../dist/esm/services/media.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const KEY = new Uint8Array(32).fill(9)

// ---- fake media SessionPort ---------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const mediaConnResult = (hosts, auth = 'auth-token') =>
	iqResult([
		node(
			'media_conn',
			{ auth, ttl: '3600' },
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

class MediaFakePort {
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

// ---- fake fetch responses -------------------------------------------------------

const headersOf = (map) => ({
	get: (name) => (Object.prototype.hasOwnProperty.call(map, name.toLowerCase()) ? map[name.toLowerCase()] : null)
})

const streamOf = (chunks) => {
	let pulls = 0
	return new ReadableStream({
		pull(controller) {
			pulls += 1
			if (pulls === 1) {
				for (const chunk of chunks) {
					controller.enqueue(chunk)
				}

				controller.close()
			}
		}
	})
}

const streamResponse = (status, headers, chunks, extra = {}) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => ({}),
	arrayBuffer: async () => {
		throw new Error('streaming fake has no buffered body')
	},
	body: streamOf(chunks),
	headers: headersOf(headers),
	...extra
})

const jsonUploadResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: headersOf({})
	}
}

/** Script a fetch by call number; `handlers[i]` answers call i+1 (the last one repeats). */
const scriptedFetch = (handlers) => {
	let fetches = 0
	const urls = []
	const fetch = async (url, init) => {
		fetches += 1
		urls.push(url)
		const handler = handlers[Math.min(fetches - 1, handlers.length - 1)]
		return handler(url, init)
	}

	return { fetch, fetches: () => fetches, urls }
}

const mediaWithFetch = (fetch, options = {}) =>
	new MediaService(new MediaFakePort(() => mediaConnResult(['mmg.whatsapp.net'])), undefined, { fetch, ...options })

const PLAIN = new Uint8Array(60).map((_, i) => (i * 3) % 251)

/** A plaintext download request (enc hash == plain hash, HB-724) for a url-branch download. */
const plainRequest = (plain) => {
	const hash = sha256(plain)
	return { url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
}

const uploadWithPayload = (payload, options = {}) => {
	const port = new MediaFakePort(() => mediaConnResult(['up.example.test']))
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		return jsonUploadResponse(payload)
	}

	return { media: new MediaService(port, undefined, { fetch, ...options }), fetches: () => fetches }
}

// ---- HB-676 add. 19: bodyWithTimeout adopts a plain return value -----------------

test('HB-676 add. 19: an upload whose arrayBuffer() returns a plain ArrayBuffer succeeds instead of failing as a host outage', async () => {
	const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' }))
	const plainBufferResponse = {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		// Deliberately NOT async: returns the ArrayBuffer itself.
		arrayBuffer: () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: headersOf({})
	}
	const { fetch, fetches } = scriptedFetch([() => plainBufferResponse])
	const media = mediaWithFetch(fetch)
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.directPath, '/dl/ok')
	assert.equal(fetches(), 1)
})

test('HB-676 add. 19: a download whose reader.read() returns plain objects completes in one fetch instead of burning the resume budget', async () => {
	let reads = 0
	const reader = {
		// Deliberately NOT async: returns the read result itself.
		read: () => {
			reads += 1
			return reads === 1 ? { done: false, value: PLAIN } : { done: true, value: undefined }
		},
		cancel: async () => {}
	}
	const response = {
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => {
			throw new Error('streaming fake has no buffered body')
		},
		body: { getReader: () => reader },
		headers: headersOf({ 'content-length': String(PLAIN.length) })
	}
	const { fetch, fetches } = scriptedFetch([() => response])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN))
	assert.deepEqual(out, PLAIN)
	assert.equal(fetches(), 1, 'the plain read result is adopted, not retried as a stream failure')
})

test('HB-676 add. 19 control: a download fetch that rejects still fails once as download-failed', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => {
			throw new Error('net down')
		}
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN)), hasCode('service/download-failed'))
	assert.equal(fetches(), 1)
})

// ---- HB-768 add. 1: consumer-less media options are gone ---------------------------

test('HB-768 add. 1: ClientConfigOptions no longer declares fetchAgent / customUploadHosts / mediaCache', () => {
	const source = readFileSync(new URL('../src/services/events-config.ts', import.meta.url), 'utf8')
	const declaration = source.slice(source.indexOf('export interface ClientConfigOptions'), source.indexOf('export const EXCLUDED_CONFIG_OPTIONS'))
	assert.equal(declaration.includes('fetchAgent'), false)
	assert.equal(declaration.includes('customUploadHosts'), false)
	assert.equal(declaration.includes('mediaCache'), false)
})

// ---- HB-878 add. 4: redirect gates refuse a non-default port -----------------------

test('HB-878 add. 4: a download redirect to an allowlisted host on a non-default port is refused and never fetched', async () => {
	const { fetch, fetches, urls } = scriptedFetch([
		() => streamResponse(302, { location: 'https://mmg.whatsapp.net:8443/mms/image/y' }, []),
		() => streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN])
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN)), hasCode('service/download-failed'))
	assert.equal(fetches(), 1, 'the ported target is refused at the gate, not fetched')
	assert.equal(urls.some((url) => url.includes(':8443')), false)
})

test('HB-878 add. 4: a download that LANDS on a non-default port (fetch followed the redirect itself) is refused', async () => {
	const { fetch } = scriptedFetch([
		() => streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN], { url: 'https://mmg.whatsapp.net:8443/mms/image/y' })
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.downloadMedia(plainRequest(PLAIN)), hasCode('service/download-failed'))
})

test('HB-878 add. 4: an upload 307 redirect to a non-default port is refused', async () => {
	const { fetch, urls } = scriptedFetch([
		() => streamResponse(307, { location: 'https://mmg.whatsapp.net:8443/up2' }, []),
		() => jsonUploadResponse({ direct_path: '/dl/ok' })
	])
	const media = mediaWithFetch(fetch)
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }), hasCode('service/upload-failed'))
	assert.equal(urls.some((url) => url.includes(':8443')), false, 'the encrypted body is never replayed to the ported target')
})

test('HB-878 add. 4 control: a download redirect to the same host without a port is followed', async () => {
	const { fetch, fetches } = scriptedFetch([
		() => streamResponse(302, { location: 'https://mmg.whatsapp.net/mms/image/y' }, []),
		() => streamResponse(200, { 'content-length': String(PLAIN.length) }, [PLAIN])
	])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia(plainRequest(PLAIN))
	assert.deepEqual(out, PLAIN)
	assert.equal(fetches(), 2)
})

// ---- HB-878 add. 5: the upload-response url gate refuses a port ---------------------

test('HB-878 add. 5: an upload response url with a non-default port is never embedded verbatim', async () => {
	// Batch 3.0.27 (HB-878 add.27): the port-bearing url is dropped
	// and rebuilt on the upload host from the valid direct_path.
	const { media, fetches } = uploadWithPayload({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net:8443/dl/evil' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://up.example.test/dl/ok')
	assert.equal(out.directPath, '/dl/ok')
	assert.equal(fetches(), 1, 'the response is judged once, not retried across hosts')
})

test('HB-878 add. 5: an upload response url on a custom upload host with a non-default port is never embedded verbatim', async () => {
	const { media } = uploadWithPayload(
		{ direct_path: '/dl/ok', url: 'https://up.example.test:8443/dl/evil' },
		{ customUploadHosts: ['up.example.test'] }
	)
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://up.example.test/dl/ok')
	assert.equal(out.directPath, '/dl/ok')
})

test('HB-878 add. 5 control: an upload response url without a port is accepted verbatim', async () => {
	const { media } = uploadWithPayload({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' })
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
	assert.equal(out.url, 'https://mmg.whatsapp.net/dl/ok')
})

// ---- HB-953: an empty-string mention is refused --------------------------------------

const mediaSlot = (extra = {}) => ({
	url: 'https://mmg.whatsapp.net/mms/image/x',
	mimetype: 'image/jpeg',
	fileSha256: new Uint8Array(32).fill(5),
	fileEncSha256: new Uint8Array(32).fill(6),
	mediaKey: KEY,
	...extra
})

test('HB-953: buildMessageProto refuses an empty-string mention on an image', () => {
	assert.throws(() => buildMessageProto({ image: mediaSlot({ mentions: [''] }) }), hasCode('content/invalid-mentions'))
})

test('HB-953: buildMessageProto refuses an empty-string mention on extended text', () => {
	assert.throws(() => buildMessageProto({ extendedText: { text: 'hi', mentions: [''] } }), hasCode('content/invalid-mentions'))
})

test('HB-953 control: a real mention JID still builds', () => {
	const bytes = buildMessageProto({ image: mediaSlot({ mentions: ['628123@s.whatsapp.net'] }) })
	assert.ok(bytes.length > 0)
})

test('HB-953 control: a non-string mention is still refused', () => {
	assert.throws(() => buildMessageProto({ image: mediaSlot({ mentions: [42] }) }), hasCode('content/invalid-mentions'))
})

// ---- HB-957: the encrypted branch verifies the plaintext hash after decryption -------

const encryptWithInfo = (plaintext, mediaKey, info) => {
	const expanded = new Uint8Array(hkdfSync('sha256', mediaKey, new Uint8Array(0), new TextEncoder().encode(info), 112))
	const cipher = createCipheriv('aes-256-cbc', expanded.subarray(16, 48), expanded.subarray(0, 16))
	const ciphertext = new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final()]))
	const mac = new Uint8Array(createHmac('sha256', expanded.subarray(48, 80)).update(expanded.subarray(0, 16)).update(ciphertext).digest()).subarray(0, 10)
	return new Uint8Array(Buffer.concat([ciphertext, mac]))
}

const blobResponse = (blob) => streamResponse(200, { 'content-length': String(blob.length) }, [blob])

test('HB-957: an encrypted blob whose plaintext hash differs from fileSha256 is refused as media-hash-mismatch', async () => {
	const mediaKey = new Uint8Array(32).fill(7)
	const plaintextB2 = new TextEncoder().encode('plaintext-B2-payload')
	const blob = encryptWithInfo(plaintextB2, mediaKey, 'WhatsApp Image Keys')
	const { fetch } = scriptedFetch([() => blobResponse(blob)])
	const media = mediaWithFetch(fetch)
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://mmg.whatsapp.net/mms/image/enc',
				mediaType: 'image',
				mediaKey,
				// The hash of a DIFFERENT plaintext than the blob decrypts to.
				fileSha256: sha256(new TextEncoder().encode('plaintext-B1-other')),
				fileEncSha256: sha256(blob)
			}),
		hasCode('service/media-hash-mismatch')
	)
})

test('HB-957 control: an encrypted blob whose plaintext matches fileSha256 downloads', async () => {
	const mediaKey = new Uint8Array(32).fill(7)
	const plaintext = new TextEncoder().encode('plaintext-B2-payload')
	const blob = encryptWithInfo(plaintext, mediaKey, 'WhatsApp Image Keys')
	const { fetch } = scriptedFetch([() => blobResponse(blob)])
	const media = mediaWithFetch(fetch)
	const out = await media.downloadMedia({
		url: 'https://mmg.whatsapp.net/mms/image/enc',
		mediaType: 'image',
		mediaKey,
		fileSha256: sha256(plaintext),
		fileEncSha256: sha256(blob)
	})
	assert.deepEqual(out, plaintext)
})

test('HB-957 control: the plaintext branch still refuses a wrong hash (HB-724)', async () => {
	const { fetch } = scriptedFetch([() => blobResponse(PLAIN)])
	const media = mediaWithFetch(fetch)
	const wrong = sha256(new TextEncoder().encode('not the plaintext'))
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: wrong, fileEncSha256: wrong }),
		hasCode('service/media-hash-mismatch')
	)
})

// ---- HB-965: gif uploads to a newsletter reach the video path --------------------------

test('HB-965: NEWSLETTER_MEDIA_PATH carries a gif entry derived from the video path', () => {
	assert.equal(NEWSLETTER_MEDIA_PATH.gif, '/newsletter/newsletter-video')
})

test('HB-965: a gif upload to a newsletter reaches the fetch at the newsletter video path', async () => {
	const { fetch, fetches, urls } = scriptedFetch([() => jsonUploadResponse({ direct_path: '/dl/g', url: 'https://mmg.whatsapp.net/dl/g' })])
	const media = mediaWithFetch(fetch)
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'gif', mediaKey: KEY, newsletter: true })
	assert.equal(out.directPath, '/dl/g')
	assert.equal(fetches(), 1)
	assert.ok(urls[0].includes('/newsletter/newsletter-video'), `upload went to ${urls[0]}`)
})

test('HB-965 control: a video upload to a newsletter still works', async () => {
	const { fetch, fetches } = scriptedFetch([() => jsonUploadResponse({ direct_path: '/dl/v', url: 'https://mmg.whatsapp.net/dl/v' })])
	const media = mediaWithFetch(fetch)
	const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'video', mediaKey: KEY, newsletter: true })
	assert.equal(out.directPath, '/dl/v')
	assert.equal(fetches(), 1)
})

// ---- HB-973: send() refuses keyless non-plaintext media --------------------------------

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_ID = '628222'
const instantSleep = async () => {}

class MsgFakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async sendNodeTracked(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	messages() {
		return this.sent.filter((sentNode) => sentNode.tag === 'message')
	}
}

class StubSignal {
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		throw new Error('not used by these tests')
	}

	async processGroupDistribution() {}

	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
	async decryptFromPeer() {
		throw new Error('not used by these tests')
	}

	async resetPeer() {}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

const makeMsgService = () => {
	const signal = new StubSignal()
	const port = new MsgFakePort(signal, A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { signal, port, bus, service }
}

test('HB-973: send() refuses an image with no mediaKey and no plaintext hash pair, before any frame or dead letter', async () => {
	const { port, service } = makeMsgService()
	await assert.rejects(
		() =>
			service.send(B_JID, {
				image: {
					url: 'https://mmg.whatsapp.net/mms/image/x',
					mimetype: 'image/jpeg',
					fileSha256: new Uint8Array(32).fill(5),
					fileEncSha256: new Uint8Array(32).fill(6)
				}
			}),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	service.dispose()
})

test('HB-973: send() refuses a keyless video whose hash pair is not the plaintext pair', async () => {
	const { port, service } = makeMsgService()
	await assert.rejects(
		() =>
			service.send(B_JID, {
				video: {
					url: 'https://mmg.whatsapp.net/mms/video/x',
					mimetype: 'video/mp4',
					fileSha256: new Uint8Array(32).fill(5)
				}
			}),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.messages().length, 0)
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

test('HB-973 control: send() accepts media carrying a 32-byte mediaKey', async () => {
	const { port, service } = makeMsgService()
	await service.send(B_JID, {
		image: {
			url: 'https://mmg.whatsapp.net/mms/image/x',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(5),
			fileEncSha256: new Uint8Array(32).fill(6),
			mediaKey: KEY
		}
	})
	assert.equal(port.messages().length, 1, 'the keyed image was sent')
	service.dispose()
})

test('HB-973 control: send() accepts keyless plaintext media (fileSha256 == fileEncSha256, HB-724)', async () => {
	const { port, service } = makeMsgService()
	const hash = new Uint8Array(32).fill(5)
	await service.send(B_JID, {
		image: {
			url: 'https://mmg.whatsapp.net/mms/image/x',
			mimetype: 'image/jpeg',
			fileSha256: hash,
			fileEncSha256: hash
		}
	})
	assert.equal(port.messages().length, 1, 'the plaintext image was sent')
	service.dispose()
})

// ---- HB-973 add. 1: the refusal reaches media nested in composite kinds ----------------

const keylessNested = (url, mimetype) => ({
	url,
	mimetype,
	fileSha256: new Uint8Array(32).fill(5),
	fileEncSha256: new Uint8Array(32).fill(6)
})

const keyedNested = (url, mimetype) => ({ ...keylessNested(url, mimetype), mediaKey: KEY })

test('HB-973 add. 1: send() refuses a stickerAudio whose sticker half is keyless non-plaintext', async () => {
	const { port, service } = makeMsgService()
	await assert.rejects(
		() =>
			service.send(B_JID, {
				stickerAudio: {
					sticker: keylessNested('https://mmg.whatsapp.net/mms/image/s', 'image/webp'),
					audio: keyedNested('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus'),
					soundSha256: 'a'.repeat(64)
				}
			}),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	service.dispose()
})

test('HB-973 add. 1: send() refuses a stickerAudio whose audio half is keyless non-plaintext', async () => {
	const { port, service } = makeMsgService()
	await assert.rejects(
		() =>
			service.send(B_JID, {
				stickerAudio: {
					sticker: keyedNested('https://mmg.whatsapp.net/mms/image/s', 'image/webp'),
					audio: keylessNested('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus'),
					soundSha256: 'a'.repeat(64)
				}
			}),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	service.dispose()
})

test('HB-973 add. 1: send() refuses a product whose image is keyless non-plaintext', async () => {
	const { port, service } = makeMsgService()
	await assert.rejects(
		() =>
			service.send(B_JID, {
				product: {
					productId: 'P1',
					title: 'T',
					image: keylessNested('https://mmg.whatsapp.net/mms/image/p', 'image/jpeg')
				}
			}),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.messages().length, 0, 'no frame left')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	service.dispose()
})

test('HB-973 add. 1 control: send() accepts a stickerAudio whose halves both carry a mediaKey', async () => {
	const { port, service } = makeMsgService()
	await service.send(B_JID, {
		stickerAudio: {
			sticker: keyedNested('https://mmg.whatsapp.net/mms/image/s', 'image/webp'),
			audio: keyedNested('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus'),
			soundSha256: 'a'.repeat(64)
		}
	})
	assert.equal(port.messages().length, 1, 'the fully keyed sound sticker was sent')
	service.dispose()
})

test('HB-973 add. 1 control: send() accepts a stickerAudio whose keyless half is plaintext (HB-724 pair)', async () => {
	const { port, service } = makeMsgService()
	const hash = new Uint8Array(32).fill(5)
	await service.send(B_JID, {
		stickerAudio: {
			sticker: { url: 'https://mmg.whatsapp.net/mms/image/s', mimetype: 'image/webp', fileSha256: hash, fileEncSha256: hash },
			audio: keyedNested('https://mmg.whatsapp.net/mms/audio/a', 'audio/ogg; codecs=opus'),
			soundSha256: 'a'.repeat(64)
		}
	})
	assert.equal(port.messages().length, 1, 'the plaintext-half sound sticker was sent')
	service.dispose()
})

// ---- HB-974: PhotoReactions validates the upload descriptor before caching --------------

// HB-1037 addendum 2 fixture amendment: a real VP8L container.
const webpBytes = () => new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))

const REACTION_KEY = { chat: '628123@s.whatsapp.net', id: 'MSG1' }

test('HB-974: an upload answer without fileSha256 is refused at prepare time and never cached', async () => {
	let uploadCalls = 0
	const reactions = new PhotoReactions({
		upload: async () => {
			uploadCalls += 1
			return { url: 'https://mmg.whatsapp.net/s', mimetype: 'image/webp' }
		},
		send: async () => {},
		sleep: async () => {}
	})
	await assert.rejects(() => reactions.sendStickerReaction(REACTION_KEY, webpBytes()), hasCode('runtime/photo-reaction-invalid-upload'))
	assert.equal(reactions.cachedUploads, 0, 'the malformed descriptor was not cached')
	await assert.rejects(() => reactions.sendStickerReaction(REACTION_KEY, webpBytes()), hasCode('runtime/photo-reaction-invalid-upload'))
	assert.equal(uploadCalls, 2, 'the retry uploads again instead of reusing a poisoned cache entry')
	reactions.dispose()
})

test('HB-974: an upload answer with a non-byte mediaKey is refused before caching', async () => {
	const reactions = new PhotoReactions({
		upload: async (bytes) => ({ url: 'https://mmg.whatsapp.net/s', mimetype: 'image/webp', fileSha256: sha256(bytes), mediaKey: 'not-bytes' }),
		send: async () => {},
		sleep: async () => {}
	})
	await assert.rejects(() => reactions.sendStickerReaction(REACTION_KEY, webpBytes()), hasCode('runtime/photo-reaction-invalid-upload'))
	assert.equal(reactions.cachedUploads, 0)
	reactions.dispose()
})

test('HB-974 control: a complete upload descriptor is cached and reused across sends', async () => {
	let uploadCalls = 0
	let sent = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => {
			uploadCalls += 1
			return {
				url: 'https://mmg.whatsapp.net/s',
				mimetype: 'image/webp',
				fileSha256: sha256(bytes),
				// Batch 3.0.25 amendment (item 76): the enc hash is the
				// one this mediaKey produces over the uploaded bytes.
				fileEncSha256: computeMediaEncSha256(KEY, 'sticker', bytes),
				mediaKey: KEY
			}
		},
		send: async () => {
			sent += 1
		},
		sleep: async () => {}
	})
	await reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	await reactions.sendStickerReaction(REACTION_KEY, webpBytes())
	assert.equal(uploadCalls, 1, 'the second send reuses the cached upload')
	assert.equal(sent, 2)
	assert.equal(reactions.cachedUploads, 1)
	reactions.dispose()
})
