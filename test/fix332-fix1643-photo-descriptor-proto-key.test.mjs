// fix332-fix1643-photo-descriptor-proto-key — HB-507
// addendum 5 (batch 3.0.32 item 75): an own `__proto__`
// key in a photo-reactions upload descriptor was
// assigned plainly into the snapshot, installing the
// snapshot's prototype instead of landing as a field.
// The encoder read an inherited quoted id the
// descriptor never owned, the next copy dropped it,
// and the id-less descriptor poisoned the 6-hour
// upload cache as a fabricated success. The clone now
// defines every key as an own data property, so the
// descriptor is judged on the fields it owns.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

const webp = new Uint8Array(Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64'))
const sha = new Uint8Array(createHash('sha256').update(webp).digest())

const makeDescriptor = (quoted) => ({
	url: 'https://mmg.whatsapp.net/v/t62/probe',
	mimetype: 'image/webp',
	fileSha256: sha,
	fileEncSha256: sha,
	...(quoted !== undefined ? { quoted } : {})
})

const runCase = async (quoted) => {
	const sentContents = []
	let uploads = 0
	const pr = new PhotoReactions({
		upload: async () => {
			uploads += 1
			return makeDescriptor(quoted)
		},
		send: async (chat, content) => {
			sentContents.push(content)
		}
	})
	const key = { chat: '628111@s.whatsapp.net', id: 'MSG1', fromMe: false }
	try {
		const n = await pr.sendStickerReaction(key, webp)
		const n2 = await pr.sendStickerReaction(key, webp)
		return {
			outcome: 'resolved',
			sent: n,
			sent2: n2,
			uploads,
			cached: pr.cachedUploads,
			quotedId: sentContents[0]?.sticker?.quoted?.id,
			quotedId2: sentContents[1]?.sticker?.quoted?.id
		}
	} catch (err) {
		return { outcome: 'threw', code: err?.code, uploads, cached: pr.cachedUploads }
	} finally {
		pr.dispose()
	}
}

test('control: a quoted with an own id sends and caches intact', async () => {
	const result = await runCase({ id: 'QID1', chat: '628111@s.whatsapp.net', sender: '628222@s.whatsapp.net' })
	assert.equal(result.outcome, 'resolved')
	assert.equal(result.quotedId, 'QID1')
	assert.equal(result.quotedId2, 'QID1')
	assert.equal(result.uploads, 1)
	assert.equal(result.cached, 1)
})

test('control: a quoted without an id is refused and never cached', async () => {
	const result = await runCase({ chat: '628111@s.whatsapp.net', sender: '628222@s.whatsapp.net' })
	assert.equal(result.outcome, 'threw')
	assert.equal(result.code, 'runtime/photo-reaction-invalid-upload')
	assert.equal(result.cached, 0)
})

test('a quoted whose id lives only under an own __proto__ key is refused, not fabricated', async () => {
	const quoted = JSON.parse('{"__proto__":{"id":"INJECTEDID"},"chat":"628111@s.whatsapp.net","sender":"628222@s.whatsapp.net"}')
	const result = await runCase(quoted)
	assert.equal(result.outcome, 'threw')
	assert.equal(result.code, 'runtime/photo-reaction-invalid-upload')
	assert.equal(result.cached, 0)
})
