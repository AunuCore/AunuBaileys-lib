// fix325-h-port-bounds.test.mjs — batch 3.0.25 item
// 75 (HB-1043 addendum 11): host-port awaits on the
// sticker, sound-sticker, photo-reaction and
// view-once surfaces were unbounded — a port that
// never settled hung the caller forever. Each
// surface now bounds its port awaits with
// portTimeoutMs and settles dispose at once. Trials
// fail (hang) without the fix; controls pin healthy
// ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sha = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const never = () => new Promise(() => {})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const key = { chat: '628111@s.whatsapp.net', id: 'M1' }
const goodDescriptor = (bytes) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: sha(bytes),
	fileEncSha256: sha(bytes),
	directPath: '/v/x'
})

const within = async (promise, ms = 3000) => Promise.race([promise, sleep(ms).then(() => 'hung')])

test('item 75: a hung sticker upload port times out', async () => {
	const outcome = await within(
		buildSticker(never, webp, { portTimeoutMs: 30 }).then(
			() => 'resolved',
			(err) => err
		)
	)
	assert.notEqual(outcome, 'hung', 'the upload await was unbounded')
	assert.ok(hasCode('service/sticker-port-timeout')(outcome), `got ${outcome}`)
})

test('item 75: a hung photo upload port times out', async () => {
	const reactions = new PhotoReactions({
		upload: never,
		send: async () => {},
		portTimeoutMs: 30
	})
	const outcome = await within(
		reactions.sendStickerReaction(key, webp).then(
			() => 'resolved',
			(err) => err
		)
	)
	assert.notEqual(outcome, 'hung', 'the upload await was unbounded')
	assert.ok(hasCode('service/photo-reaction-port-timeout')(outcome), `got ${outcome}`)
})

// Minimal Ogg/Opus stream (head, tags, one 20 ms frame).
const oggAudio = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}

		table[i] = r >>> 0
	}

	const crc = (page) => {
		let c = 0
		for (let i = 0; i < page.length; i++) {
			c = (((c << 8) >>> 0) ^ table[((c >>> 24) & 0xff) ^ page[i]]) >>> 0
		}

		return c >>> 0
	}

	const page = (type, granule, seq, packet) => {
		const out = new Uint8Array(27 + 1 + packet.length)
		out.set([0x4f, 0x67, 0x67, 0x53], 0)
		out[5] = type
		const view = new DataView(out.buffer)
		view.setBigUint64(6, BigInt(granule), true)
		view.setUint32(14, 42, true)
		view.setUint32(18, seq, true)
		out[26] = 1
		out[27] = packet.length
		out.set(packet, 28)
		view.setUint32(22, crc(out), true)
		return out
	}

	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 312 & 0xff
	head[11] = (312 >> 8) & 0xff
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const frame = new Uint8Array([(1 << 3) | 0, 1, 2, 3])
	const pages = [page(0x02, 0, 0, head), page(0x00, 0, 1, tags), page(0x04, 312 + 960, 2, frame)]
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
})()

test('item 75: a hung sound upload port times out', async () => {
	const outcome = await within(
		buildSoundSticker(never, webp, oggAudio, { portTimeoutMs: 30 }).then(
			() => 'resolved',
			(err) => err
		)
	)
	assert.notEqual(outcome, 'hung', 'the upload await was unbounded')
	assert.ok(hasCode('service/sound-sticker-port-timeout')(outcome), `got ${outcome}`)
})

test('item 75: a hung view-once download port times out', async () => {
	const downloader = new ViewOnceDownloader(never, { portTimeoutMs: 30 })
	const message = {
		id: 'm1',
		chatId: '628111@s.whatsapp.net',
		from: '628111@s.whatsapp.net',
		fromMe: false,
		timestamp: 1_700_000_000,
		viewOnce: 'v2',
		content: { image: { mediaKey: new Uint8Array(32).fill(7), url: 'https://mmg.whatsapp.net/x', directPath: '/x' } }
	}
	const outcome = await within(
		downloader.downloadViewOnce(message).then(
			() => 'resolved',
			(err) => err
		)
	)
	assert.notEqual(outcome, 'hung', 'the download await was unbounded')
	assert.ok(hasCode('runtime/view-once-port-timeout')(outcome), `got ${outcome}`)
})

test('item 75: dispose settles a hung view-once download at once', async () => {
	const downloader = new ViewOnceDownloader(never, { portTimeoutMs: 60_000 })
	const message = {
		id: 'm1',
		chatId: '628111@s.whatsapp.net',
		from: '628111@s.whatsapp.net',
		fromMe: false,
		timestamp: 1_700_000_000,
		viewOnce: 'v2',
		content: { image: { mediaKey: new Uint8Array(32).fill(7), url: 'https://mmg.whatsapp.net/x', directPath: '/x' } }
	}
	const pending = downloader.downloadViewOnce(message).then(
		() => 'resolved',
		(err) => err
	)
	await sleep(10)
	downloader.dispose()
	const outcome = await within(pending)
	assert.notEqual(outcome, 'hung', 'dispose did not settle the in-flight await')
	assert.ok(hasCode('runtime/view-once-disposed')(outcome), `got ${outcome}`)
})

test('item 75 control: a healthy sticker upload still builds', async () => {
	const built = await buildSticker(async (bytes) => goodDescriptor(bytes), webp, { portTimeoutMs: 5000 })
	assert.equal(built.info.width, 10)
})
