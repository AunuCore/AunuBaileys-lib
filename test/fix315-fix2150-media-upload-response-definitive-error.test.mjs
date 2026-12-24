// fix2150 (HB-878 addendum 41): an upload response payload
// carrying a definitive refusal field beside a lawful
// locator resolved as a stored blob. It now refuses
// service/invalid-response before locator extraction, the
// verdict an error-only payload already earned; empty
// refusal fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const KEY = new Uint8Array(32).fill(9)
const headersOf = () => ({ get: () => null })
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const port = {
	query: async () =>
		node('iq', { type: 'result' }, [
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])
		]),
	onNode: () => () => {},
	sendNode: () => {}
}
const jsonResponse = (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	return {
		ok: true,
		status: 200,
		json: async () => JSON.parse(new TextDecoder().decode(body)),
		arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		headers: headersOf()
	}
}
const uploadWithPayload = (payload) => {
	let fetches = 0
	const media = new MediaService(port, undefined, {
		fetch: async () => {
			fetches += 1
			return jsonResponse(payload)
		}
	})
	return { media, fetches: () => fetches }
}
const hasCode = (code) => (err) => err && err.code === code

for (const [label, refusal] of [
	['error', { error: 'store failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: [{ message: 'store failed' }] }]
]) {
	test(`fix2150: an upload payload with ${label} beside a locator refuses invalid-response`, async () => {
		const { media, fetches } = uploadWithPayload({ ...refusal, direct_path: '/v/t62.7118-24/abc.enc' })
		await assert.rejects(
			() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }),
			hasCode('service/invalid-response')
		)
		assert.equal(fetches(), 1, 'the refusal is terminal, not retried as a host failure')
	})
}

test('fix2150 contrast: an error-only payload keeps the invalid-response verdict', async () => {
	const { media } = uploadWithPayload({ error: 'store failed' })
	await assert.rejects(
		() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY }),
		hasCode('service/invalid-response')
	)
})

test('fix2150 control: a clean locator payload, and empty refusal fields, still resolve', async () => {
	for (const payload of [
		{ direct_path: '/v/t62.7118-24/abc.enc' },
		{ direct_path: '/v/t62.7118-24/abc.enc', error: '', errors: [], acknowledged: true }
	]) {
		const { media } = uploadWithPayload(payload)
		const out = await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: KEY })
		assert.equal(out.directPath, '/v/t62.7118-24/abc.enc')
	}
})
