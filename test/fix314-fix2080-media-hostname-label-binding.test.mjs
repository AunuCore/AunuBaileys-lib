// fix2080 (HB-878 addendum 38): isAllowedMediaHost suffix-
// matched and parseMediaHost only capped total length, so
// hostnames with empty/underscore/over-long labels passed
// both gates and a download fetched '.whatsapp.net'. Labels
// are judged in both gates now. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { MediaService, isAllowedMediaHost } from '../dist/esm/services/media.js'

const mediaConnResult = (hosts) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'media_conn',
			attrs: { auth: 'AUTH1', ttl: '3600' },
			content: hosts.map((hostname) => ({ tag: 'host', attrs: { hostname } }))
		}
	]
})
const blob = new Uint8Array([1, 2, 3, 4])
const hash = new Uint8Array(createHash('sha256').update(blob).digest())

for (const ghost of ['.whatsapp.net', 'a..whatsapp.net', `${'a'.repeat(64)}.whatsapp.net`, '_a.whatsapp.net', '-a.whatsapp.net', 'a-.whatsapp.net']) {
	test(`fix2080: label-ghost host ${ghost.slice(0, 28)} is not allowed`, () => {
		assert.equal(isAllowedMediaHost(ghost), false)
	})
}

test('fix2080: a label-ghost custom upload host refuses construction', () => {
	assert.throws(
		() =>
			new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
				customUploadHosts: ['.evil.example'],
				timeoutMs: 5000
			}),
		(err) => err.code === 'service/invalid-request'
	)
})

test('fix2080: a download url on a label-ghost host never fetches', async () => {
	let fetches = 0
	const svc = new MediaService({ query: async () => mediaConnResult(['mmg.whatsapp.net']) }, undefined, {
		fetch: async () => {
			fetches += 1
			throw new Error('must not fetch')
		},
		timeoutMs: 5000
	})
	try {
		await assert.rejects(
			svc.downloadMedia({
				url: 'https://.whatsapp.net/v/k1',
				mediaType: 'image',
				fileSha256: hash,
				fileEncSha256: hash
			}),
			(err) => err.code === 'service/invalid-request'
		)
		assert.equal(fetches, 0)
	} finally {
		svc.dispose()
	}
})

test('fix2080 control: lawful media hosts stay allowed', () => {
	assert.equal(isAllowedMediaHost('mmg.whatsapp.net'), true)
	assert.equal(isAllowedMediaHost('whatsapp.net'), true)
	assert.equal(isAllowedMediaHost('a-b1.fbcdn.net'), true)
	assert.equal(isAllowedMediaHost('evilwhatsapp.net'), false)
})
