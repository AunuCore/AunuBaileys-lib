// fix318-d-media.test.mjs — 3.0.18 media/send-surfaces batch:
// HB-1018 addenda 15/16/17 + HB-878 addendum 8 regression tests.
//
// Whitespace-only values used to pass length-only guards across
// the media and send surfaces: ghost store entries, blank EXIF
// fields, deferred verdicts for blank sticker inputs, a blank
// mimetype in a ready verdict, padded locators embedded verbatim,
// blank newsletter-status identifiers, a whitespace-only text
// status posting as a false success, blank ad-reply/link-preview
// text, and a photo reaction sent to the chat ' '. A whitespace-
// only upload direct_path beside a valid url was condemned
// terminally instead of counting as absent like '' already did.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import {
	ChannelStatusService,
	buildChannelStatusPublishNode,
	buildNewsletterStatusReactionNode,
	buildNewsletterStatusRevokeNode,
	parseChannelStatusNode
} from '../dist/esm/services/newsletter-status.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import {
	buildChannelSticker,
	buildMessageSticker
} from '../dist/esm/services/status-stickers.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import {
	buildExifChunkData,
	buildStickerExifPayload,
	readStickerExifFromWebP,
	writeWebpExif
} from '../dist/esm/services/sticker-exif.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (error) => error && error.code === code
const CHANNEL = '120363000000000001@newsletter'

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) {
		out[i] = fourCC.charCodeAt(i)
	}

	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}

const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = chunkBytes('VP8L', data)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

// ---- HB-1018 addendum 15: media surfaces -------------------------------------

test('HB-1018 add. 15: RecentMessageStore refuses whitespace-only id/chatId and stores nothing', () => {
	const store = new RecentMessageStore()
	for (const message of [
		{ id: ' ', chatId: '628111@s.whatsapp.net', content: { text: 'x' } },
		{ id: 'M1', chatId: ' \t', content: { text: 'x' } }
	]) {
		assert.throws(() => store.remember(message), hasCode('runtime/recent-store-invalid-message'))
	}

	assert.equal(store.size, 0)
	store.remember({ id: 'M1', chatId: '628111@s.whatsapp.net', content: { text: 'x' } })
	assert.equal(store.size, 1)
	assert.equal(store.get('628111@s.whatsapp.net', 'M1').id, 'M1')
})

test('HB-1018 add. 15: sticker EXIF payload refuses blank pack fields and blank emojis', () => {
	for (const input of [
		{ packId: ' ' },
		{ packName: ' \t' },
		{ packPublisher: ' ' },
		{ emojis: [' '] },
		{ emojis: ['😀', ''] }
	]) {
		assert.throws(() => buildStickerExifPayload(input), hasCode('service/invalid-request'))
	}

	assert.ok(buildStickerExifPayload({ packId: 'pack-1', emojis: ['😀'] }).length > 0)
})

test('HB-1018 add. 15: received sticker EXIF drops blank pack fields and blank emojis', () => {
	const webp = writeWebpExif(
		vp8lWebP(64, 64),
		buildExifChunkData({
			'sticker-pack-id': ' ',
			'sticker-pack-name': 'Pack',
			emojis: [' ', '😀', '']
		})
	)
	assert.deepEqual(readStickerExifFromWebP(webp), { packName: 'Pack', emojis: ['😀'] })
})

test('HB-1018 add. 15: status-sticker constructors refuse blank text and blank message keys as invalid-input', () => {
	for (const build of [
		() => buildChannelSticker({ stickerRef: ' ', channelId: 'chan-1' }),
		() => buildChannelSticker({ stickerRef: 'ref-1', channelId: ' ' }),
		() => buildMessageSticker({ stickerRef: 'ref-1', messageKey: { chat: ' ', id: 'M1' } }),
		() => buildMessageSticker({ stickerRef: 'ref-1', messageKey: { chat: '628111@s.whatsapp.net', id: ' ' } }),
		() =>
			buildMessageSticker({
				stickerRef: 'ref-1',
				messageKey: { chat: '628111@s.whatsapp.net', id: 'M1', participant: ' ' }
			})
	]) {
		assert.throws(build, hasCode('content/sticker-invalid-input'))
	}

	// Control: a valid input still reaches the deferred verdict.
	assert.throws(
		// HB-858 addendum 10 (G50): the control channel is a real newsletter address.
		() => buildChannelSticker({ stickerRef: 'ref-1', channelId: '120363000000000000@newsletter' }),
		hasCode('content/sticker-constructor-deferred')
	)
})

test('HB-1018 add. 15: inspect drops a whitespace-only mimetype and a padded url from the ready verdict', () => {
	const verdict = inspectMediaDownload({
		imageMessage: {
			mediaKey: new Uint8Array(32).fill(3),
			directPath: '/v/x',
			url: ' https://mmg.whatsapp.net/v/x ',
			mimetype: ' ',
			// HB-982 add. 107: complete media carries its 32-byte digest.
			fileSha256: new Uint8Array(32).fill(4)
		}
	})
	assert.equal(verdict.status, 'ready')
	assert.equal(verdict.media.directPath, '/v/x')
	assert.equal(verdict.media.url, undefined)
	// HB-974 add. 54: a whitespace-only mimetype substitutes
	// the plain default.
	assert.equal(verdict.media.mimetype, 'image/jpeg')

	const control = inspectMediaDownload({
		imageMessage: {
			mediaKey: new Uint8Array(32).fill(3),
			directPath: '/v/x',
			url: 'https://mmg.whatsapp.net/v/x',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(4)
		}
	})
	assert.equal(control.media.url, 'https://mmg.whatsapp.net/v/x')
	assert.equal(control.media.mimetype, 'image/jpeg')
})


// HB-1041 addendum 2 (G50): sound-sticker audio is probed as
// Ogg/Opus before upload, so fixture audio is a real minimal
// stream instead of garbage bytes.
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
		const out = new Uint8Array(28 + packet.length)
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
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	return new Uint8Array([
		...page(0x02, 0, 0, head),
		...page(0x00, 0, 1, tags),
		...page(0x00, 960, 2, new Uint8Array([8, 1, 2, 3])),
		...page(0x04, 1920, 3, new Uint8Array([8, 2, 3, 4]))
	])
})()

test('HB-1018 add. 15: sticker and sound-sticker descriptors refuse a padded url', async () => {
	// HB-1018 addendum 86 (G50): descriptors carry a media key so the padded-url guard is what refuses.
	const padded = async (bytes) => ({ url: ' https://mmg.whatsapp.net/m/abc ', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) })
	await assert.rejects(() => buildSticker(padded, vp8lWebP(64, 64)), hasCode('service/invalid-request'))
	await assert.rejects(
		() => buildSoundSticker(padded, vp8lWebP(64, 64), oggAudio),
		hasCode('service/invalid-request')
	)

	const clean = async (bytes) => ({ url: 'https://mmg.whatsapp.net/m/abc', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) })
	const built = await buildSticker(clean, vp8lWebP(64, 64))
	assert.equal(built.sticker.url, 'https://mmg.whatsapp.net/m/abc')
	const sound = await buildSoundSticker(clean, vp8lWebP(64, 64), oggAudio)
	assert.ok(sound.protoBytes.length > 0)
})

// ---- HB-878 addendum 8 + HB-1018 addendum 15: upload response locators -------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class MediaFakePort {
	constructor(hosts = ['up.example.test']) {
		this.hosts = hosts
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return node('iq', { type: 'result' }, [
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, this.hosts.map((hostname) => node('host', { hostname })))
		])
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

const uploadWithPayload = (payload) => {
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		const body = new TextEncoder().encode(JSON.stringify(payload))
		return {
			ok: true,
			status: 200,
			json: async () => JSON.parse(new TextDecoder().decode(body)),
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			headers: { get: () => null }
		}
	}

	return { media: new MediaService(new MediaFakePort(), undefined, { fetch }), fetches: () => fetches }
}

const upload = (media) => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: new Uint8Array(32).fill(9) })

test('HB-878 add. 8: a whitespace-only direct_path beside a valid url counts as absent', async () => {
	for (const directPath of ['   ', ' \t']) {
		const { media, fetches } = uploadWithPayload({ direct_path: directPath, url: 'https://mmg.whatsapp.net/dl/ok' })
		const out = await upload(media)
		assert.equal(out.url, 'https://mmg.whatsapp.net/dl/ok')
		// HB-878 addendum 17: a whitespace direct_path counts as
		// absent, so the locator pair derives it from the url.
		assert.equal(out.directPath, '/dl/ok')
		assert.equal(fetches(), 1)
	}
})

test('HB-878 add. 8 controls: blank locators alone stay invalid-response; a malformed direct_path beside a valid url is dropped', async () => {
	for (const payload of [
		{ direct_path: '   ' },
		{ direct_path: '   ', url: '   ' }
	]) {
		const { media } = uploadWithPayload(payload)
		await assert.rejects(() => upload(media), hasCode('service/invalid-response'))
	}
	// Batch 3.0.27 (HB-878 add.27): a broken non-blank locator beside
	// a valid companion is dropped and the pair re-derived — the
	// relative direct_path never embeds verbatim.
	const { media } = uploadWithPayload({ direct_path: 'dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' })
	const out = await upload(media)
	assert.equal(out.url, 'https://mmg.whatsapp.net/dl/ok')
	assert.equal(out.directPath, '/dl/ok')
})

test('HB-1018 add. 15: a padded upload-response url is never embedded verbatim', async () => {
	// Batch 3.0.27 (HB-878 add.27): the padded url is dropped and
	// rebuilt clean from host + directPath; the padding never
	// reaches the returned locator.
	const { media } = uploadWithPayload({ direct_path: '/dl/ok', url: ' https://mmg.whatsapp.net/dl/ok ' })
	const padded = await upload(media)
	assert.equal(padded.url, 'https://up.example.test/dl/ok')
	assert.equal(padded.directPath, '/dl/ok')

	const control = uploadWithPayload({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' })
	const out = await upload(control.media)
	assert.equal(out.url, 'https://mmg.whatsapp.net/dl/ok')
	assert.equal(out.directPath, '/dl/ok')
})

// ---- HB-1018 addendum 16: newsletter-status / ad reply / link preview --------

test('HB-1018 add. 16: newsletter-status builders refuse whitespace identifiers and codes', () => {
	for (const build of [
		() => buildNewsletterStatusReactionNode({ jid: CHANNEL, serverId: ' ', reaction: '😀' }),
		() => buildNewsletterStatusReactionNode({ jid: CHANNEL, serverId: 'S1', reaction: ' ' }),
		() => buildNewsletterStatusRevokeNode({ jid: CHANNEL, serverId: ' ' }),
		() => buildChannelStatusPublishNode({ jid: CHANNEL, id: ' ', content: { text: 'hi' } }),
		() => buildChannelStatusPublishNode({ jid: CHANNEL, id: 'S1', content: { text: 'hi' }, type: ' ' })
	]) {
		assert.throws(build, hasCode('newsletter-status/invalid-input'))
	}

	const control = buildNewsletterStatusReactionNode({ jid: CHANNEL, serverId: 'S1', reaction: '😀' })
	assert.equal(control.attrs.server_id, 'S1')
	assert.equal(control.content[0].attrs.code, '😀')
})

test('HB-1018 add. 16: postTextStatus refuses whitespace-only text and sends nothing', async () => {
	const sent = []
	const port = {
		sendNode: (sentNode) => { sent.push(sentNode) }, // fix2017: void ack; push() number is a refused primitive ack
		onNode: () => () => {},
		query: async () => node('iq', { type: 'result' })
	}
	const service = new ChannelStatusService(port, async () => ({ id: CHANNEL, viewerRole: 'OWNER' }))
	await assert.rejects(() => service.postTextStatus(CHANNEL, ' '), hasCode('newsletter-status/invalid-input'))
	assert.equal(sent.length, 0)

	// Control: padded real text still posts.
	const result = await service.postTextStatus(CHANNEL, ' hi ')
	assert.equal(result.type, 'text')
	assert.equal(sent.length, 1)
})

test('HB-1018 add. 16: parseChannelStatusNode treats blank server_id/type as absent', () => {
	const plaintext = node('plaintext', {}, buildMessageProto({ text: 'hi' }))
	const received = parseChannelStatusNode(
		node('status', { from: CHANNEL, server_id: ' ', id: 'S1', type: ' ' }, [plaintext])
	)
	assert.equal(received.id, 'S1')
	assert.equal(received.type, undefined)

	assert.throws(
		() => parseChannelStatusNode(node('status', { from: CHANNEL, server_id: ' ', id: ' ' }, [plaintext])),
		hasCode('newsletter-status/invalid-status-node')
	)

	const control = parseChannelStatusNode(
		node('status', { from: CHANNEL, server_id: 'S2', id: 'S1', type: 'text' }, [plaintext])
	)
	assert.equal(control.id, 'S2')
	assert.equal(control.type, 'text')
})

test('HB-1018 add. 16: external ad reply refuses blank text and whitespace-bearing urls', () => {
	for (const options of [
		{ title: ' ' },
		{ body: ' \t' },
		{ thumbnailUrl: ' ' },
		{ sourceUrl: ' ' },
		{ thumbnailUrl: ' https://mmg.whatsapp.net/x.png ' }
	]) {
		assert.throws(() => buildExternalAdReplyContext(options), hasCode('content/invalid-external-ad-reply'))
	}

	const control = buildExternalAdReplyContext({ title: ' hi ', sourceUrl: 'https://example.test/' })
	assert.equal(control.contextInfo.externalAdReply.title, ' hi ')
})

test('HB-1018 add. 16: social preview refuses blank text, title and description', () => {
	const base = { text: 'look', url: 'https://example.test/page' }
	for (const input of [
		{ ...base, text: ' ' },
		{ ...base, title: ' ' },
		{ ...base, description: ' \t' }
	]) {
		assert.throws(() => buildSocialPreview(input), hasCode('content/social-preview-invalid-input'))
	}

	const control = buildSocialPreview({ ...base, title: ' Title ' })
	assert.equal(control.content.extendedText.title, ' Title ')
})

// ---- HB-1018 addendum 17: photo reactions ------------------------------------

test('HB-1018 add. 17: PhotoReactions refuses a whitespace-only chat, id or participant and sends nothing', async () => {
	const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
	let sends = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => ({
			url: 'https://mmg.whatsapp.net/v/x',
			mimetype: 'image/webp',
			fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
			// HB-957 addendum 3 + HB-1018 addendum 86 (G50).
			mediaKey: new Uint8Array(32).fill(7),
			directPath: '/v/x',
			width: 10,
			height: 12
		}),
		send: async () => {
			sends += 1
		}
	})
	for (const key of [
		{ chat: ' ', id: 'M1' },
		{ chat: '628111@s.whatsapp.net', id: ' ' },
		{ chat: '628111@s.whatsapp.net', id: 'M1', participant: ' ' }
	]) {
		await assert.rejects(
			() => reactions.sendStickerReaction(key, webp),
			hasCode('runtime/photo-reaction-invalid-key')
		)
	}

	assert.equal(sends, 0)
	assert.equal(await reactions.sendStickerReaction({ chat: '628111@s.whatsapp.net', id: 'M1' }, webp), 1)
	assert.equal(sends, 1)
})
