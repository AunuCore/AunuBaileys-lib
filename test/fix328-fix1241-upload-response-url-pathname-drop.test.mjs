// fix1241 (HB-878 add. 28): an upload response url with a broken
// pathname counted usable and condemned a valid direct_path companion
// at the agreement check. The broken url is dropped; directPath stands.
import assert from 'node:assert/strict'
import test from 'node:test'
import { MediaService } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(7)
const PLAINTEXT = new TextEncoder().encode('hello-media-blob-0123456789')
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const mediaConnResult = (hostnames) =>
	node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))])
const jsonResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true, status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
	}
}
const run = async (payload) => {
	const port = { query: async () => mediaConnResult(['mmg.whatsapp.net']) }
	const media = new MediaService(port, undefined, { fetch: async () => jsonResponse(payload) })
	try {
		const result = await media.uploadMedia(PLAINTEXT, { mediaType: 'image', mediaKey: KEY })
		return `OK:${result.directPath}`
	} catch (err) {
		return `THREW:${err?.code ?? 'unknown'}`
	}
}

test('fix1241: root-pathname url drops, valid direct_path resolves', async () => {
	assert.equal(await run({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/' }), 'OK:/mms/image/abc')
})

test('fix1241: empty-segment url drops, valid direct_path resolves', async () => {
	assert.equal(await run({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/v//abc' }), 'OK:/mms/image/abc')
})

test('fix1241 control: a valid disagreeing pair stays terminal', async () => {
	assert.equal(await run({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/other' }), 'THREW:service/invalid-response')
})

test('fix1241 control: url-only broken pathname stays terminal', async () => {
	assert.equal(await run({ url: 'https://mmg.whatsapp.net/' }), 'THREW:service/invalid-response')
})

test('fix1241 control: agreeing pair resolves', async () => {
	assert.equal(await run({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc' }), 'OK:/mms/image/abc')
})
