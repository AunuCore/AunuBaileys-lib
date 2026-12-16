// Fix 3.0.26 regression tests, cluster B6-content item 27
// (HB-878 addendum 26): media uploaded to a caller-configured
// custom host could not be sent (the encoder refused its
// url as an invalid locator) nor downloaded back (the
// download allowlist folded the host away). The
// caller-allowed host facet now rides the build, the relay
// and the download, so a custom-host upload round-trips.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	async query() {
		return node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])])
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '111@s.whatsapp.net' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const CUSTOM_HOST = 'cdn.example.test'
const DIRECT_PATH = '/v/t62.7118-24/abc123'

const makeCustomHostService = () => {
	let stored = null
	const fetchHosts = []
	const fetch = async (url, init) => {
		fetchHosts.push(new URL(url).hostname)
		if (init?.method === 'POST') {
			stored = new Uint8Array(init.body)
			const body = new TextEncoder().encode(JSON.stringify({ direct_path: DIRECT_PATH, url: `https://${CUSTOM_HOST}${DIRECT_PATH}` }))
			return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) }
		}

		return { ok: true, status: 200, arrayBuffer: async () => stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength) }
	}

	const media = new MediaService(new FakePort(), undefined, { fetch, customUploadHosts: [CUSTOM_HOST] })
	return { media, fetchHosts }
}

test('HB-878 add.26: a custom-host upload sends, relays and downloads back', async () => {
	const { media, fetchHosts } = makeCustomHostService()
	const plaintext = new TextEncoder().encode('hello custom host')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image' })
	assert.equal(uploaded.url, `https://${CUSTOM_HOST}${DIRECT_PATH}`)
	assert.equal(uploaded.directPath, DIRECT_PATH)

	// Send: the build honours the caller-allowed host facet.
	const content = {
		image: {
			url: uploaded.url,
			mimetype: 'image/jpeg',
			fileSha256: uploaded.fileSha256,
			fileEncSha256: uploaded.fileEncSha256,
			mediaKey: uploaded.mediaKey,
			directPath: uploaded.directPath
		}
	}
	const built = buildOutgoing(content, { allowedMediaHosts: [CUSTOM_HOST] })
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(parsed.content.image.directPath, DIRECT_PATH)

	// Relay: the parsed shape re-encodes (the directPath is
	// the locator the relay derives from).
	const relayed = relayOutgoing(built.protoBytes, { allowedMediaHosts: [CUSTOM_HOST] })
	assert.equal(parseMessageProto(relayed.protoBytes).content.image.directPath, DIRECT_PATH)

	// Download by url: the service's own custom upload host
	// counts as caller-allowed.
	const byUrl = await media.downloadMedia({
		url: uploaded.url,
		mediaKey: uploaded.mediaKey,
		mediaType: 'image',
		fileSha256: uploaded.fileSha256,
		fileEncSha256: uploaded.fileEncSha256
	})
	assert.deepEqual(byUrl, plaintext)

	// Download by directPath + mediaHost: an allowed host is
	// honoured, not folded to the default host.
	const byPath = await media.downloadMedia({
		directPath: uploaded.directPath,
		mediaHost: CUSTOM_HOST,
		allowedMediaHosts: [CUSTOM_HOST],
		mediaKey: uploaded.mediaKey,
		mediaType: 'image',
		fileSha256: uploaded.fileSha256,
		fileEncSha256: uploaded.fileEncSha256
	})
	assert.deepEqual(byPath, plaintext)
	assert.ok(fetchHosts.every((host) => host === CUSTOM_HOST), 'every fetch stayed on the custom host')
})

test('HB-878 add.26: without the facet the custom host is still refused everywhere', async () => {
	const content = {
		image: {
			url: `https://${CUSTOM_HOST}${DIRECT_PATH}`,
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(1),
			mediaKey: new Uint8Array(32).fill(2),
			directPath: DIRECT_PATH
		}
	}
	assert.throws(() => buildMessageProto(content), (error) => error.code === 'content/invalid-locator')
	assert.throws(() => buildOutgoing(content), (error) => error.code === 'content/invalid-locator')

	// A caller-allowed url with no directPath cannot relay,
	// so the encoder refuses it even with the facet.
	const urlOnly = { image: { ...content.image } }
	delete urlOnly.image.directPath
	assert.throws(
		() => buildMessageProto(urlOnly, { allowedMediaHosts: [CUSTOM_HOST] }),
		(error) => error.code === 'content/invalid-locator'
	)

	const media = new MediaService(new FakePort(), undefined, {
		fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) })
	})
	await assert.rejects(
		media.downloadMedia({ url: `https://${CUSTOM_HOST}${DIRECT_PATH}`, mediaKey: new Uint8Array(32).fill(1), mediaType: 'image' }),
		(error) => error.code === 'service/invalid-request'
	)
})
