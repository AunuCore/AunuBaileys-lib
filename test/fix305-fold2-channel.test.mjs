// Channel (newsletter) send parity — D-1768-A.
//
// Everything sendable to a normal chat must also be sendable to a
// channel (*@newsletter): buttons (native URL/copy-code included),
// rich kinds, stickers, sticker packs and sound stickers. The wire
// shape is the recorded plaintext one (D-1703-A receive precedent,
// D-1704-C addendum 1 publish precedent): a <message> stanza whose
// <plaintext> child carries bytes byte-identical to the chat
// generate bytes from the ONE shared buildOutgoing function — no
// Signal encryption is ever attempted for a channel target, and the
// store commit + dedup stay keyed on the channel JID.
//
// Fully offline: FakePort/StubSignal harness mirrored from
// test/fix305-messages.test.mjs.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { MediaService, NEWSLETTER_MEDIA_PATH } from '../dist/esm/services/media.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { sendSoundSticker } from '../dist/esm/services/sound-sticker.js'

const A_JID = '628111@s.whatsapp.net'
const CHANNEL = '120363025123456@newsletter'
const instantSleep = async () => {}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
		this.sent.push(node)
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
		return this.sent.filter((node) => node.tag === 'message')
	}

	messagesTo(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}
}

class StubSignal {
	constructor() {
		this.encryptCalls = 0
		this.groupEncryptCalls = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([0xaa]), keyId: 100 }
	}

	async encryptForGroup(_groupId, plaintext) {
		this.groupEncryptCalls += 1
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		this.encryptCalls += 1
		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async decryptFromGroup() {
		throw new Error('decrypt is not used by these tests')
	}

	async decryptFromPeer() {
		throw new Error('decrypt is not used by these tests')
	}

	async processGroupDistribution() {}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
	async resetPeer() {}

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

const makeService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, service }
}

/**
 * The expected generate bytes for a content value, built exactly the
 * way sendOnce builds them (legacyInteractive shim on, the pinned
 * message secret the service actually stamped).
 */
const expectedBytes = (content, stored) =>
	buildOutgoing(content, {
		legacyInteractive: false,
		...(stored.messageSecret !== undefined ? { messageSecret: stored.messageSecret } : {})
	})

/** Send one content value to the channel and assert the full D-1768-A shape. */
const assertChannelSend = async (content, { id, type }) => {
	const { signal, port, service } = makeService()
	const stored = await service.send(CHANNEL, content, { messageId: id })
	assert.equal(signal.encryptCalls, 0, 'no 1:1 Signal encryption for a channel target')
	assert.equal(signal.groupEncryptCalls, 0, 'no group Signal encryption for a channel target')
	const nodes = port.messagesTo(CHANNEL)
	assert.equal(nodes.length, 1, 'exactly one <message> node left for the channel')
	const node = nodes[0]
	assert.equal(node.attrs.id, id)
	assert.equal(node.attrs.type, type, 'stanza type follows stanzaTypeFor(kind)')
	const plain = node.content.find((child) => child.tag === 'plaintext')
	assert.ok(plain, 'the stanza carries a <plaintext> child')
	const expected = expectedBytes(content, stored)
	assert.deepEqual(plain.content, expected.protoBytes, 'plaintext bytes are byte-identical to the chat generate bytes')
	assert.equal(node.content.some((child) => child.tag === 'enc'), false, 'no <enc> child on a channel stanza')
	const biz = node.content.find((child) => child.tag === 'biz')
	if (expected.requiresBiz) {
		assert.ok(biz, 'a biz-required kind carries the <biz> sibling on the channel stanza (D-1768-A decision)')
	} else {
		assert.equal(biz, undefined, 'a non-biz kind carries no <biz> sibling')
	}

	assert.equal(stored.chatId, CHANNEL)
	const committed = service.messageStore.get(CHANNEL, id)
	assert.ok(committed, 'the store commit is keyed on the channel JID')
	assert.equal(committed.fromMe, true)
	assert.equal(service.deadLetters().length, 0, 'zero dead letters')
	service.dispose()
	return { node, stored }
}

const sha = new Uint8Array(32).fill(0x11)
const enc = new Uint8Array(32).fill(0x22)
const mkey = new Uint8Array(32).fill(0x33)
const media = {
	url: 'https://mmg.whatsapp.net/m/abc',
	mimetype: 'image/jpeg',
	fileSha256: sha,
	fileEncSha256: enc,
	mediaKey: mkey,
	fileLength: 1234,
	directPath: '/m/abc',
	mediaKeyTimestamp: 1700000000
}

// ---- per-kind channel sends ---------------------------------------------------

test('D-1768-A: plain text sends to a channel as plaintext', async () => {
	await assertChannelSend({ text: 'halo channel' }, { id: 'CH-TEXT', type: 'text' })
})

test('D-1768-A: native buttons (cta_url + cta_copy) send to a channel with the <biz> sibling', async () => {
	await assertChannelSend(
		{
			interactive: {
				headerTitle: 'Judul Kartu',
				bodyText: 'Isi kartu interaktif',
				footerText: 'Kaki kartu',
				buttons: [
					{
						name: 'cta_url',
						paramsJson: '{"display_text":"Open Website","url":"https://example.com","merchant_url":"https://example.com"}'
					},
					{ name: 'cta_copy', paramsJson: '{"display_text":"Copy Code","id":"KODE-1","copy_code":"KODE-1"}' }
				]
			}
		},
		{ id: 'CH-BTN', type: 'text' }
	)
})

test('D-1768-A: legacy buttons and legacy list send to a channel', async () => {
	await assertChannelSend(
		{ buttons: { contentText: 'Pilih jawaban', footerText: 'Cepat ya', buttons: [{ buttonId: 'b1', displayText: 'Satu' }, { buttonId: 'b2', displayText: 'Dua' }] } },
		{ id: 'CH-LBTN', type: 'text' }
	)
	await assertChannelSend(
		{
			list: {
				title: 'Daftar Menu',
				buttonText: 'Buka',
				description: 'Pilih menu',
				sections: [{ title: 'Utama', rows: [{ title: 'Nasi', rowId: 'r1' }, { title: 'Mie', description: 'Pedas', rowId: 'r2' }] }]
			}
		},
		{ id: 'CH-LIST', type: 'text' }
	)
})

test('D-1768-A: rich kinds (aiRichResponse + richTagCard) send to a channel', async () => {
	await assertChannelSend({ aiRichResponse: { text: 'Ringkasan hasil untukmu.' } }, { id: 'CH-RICH', type: 'text' })
	await assertChannelSend(
		{
			richTagCard: {
				text: 'Halo',
				modelNameOverride: 'AunuCore-1',
				invokerJid: '6281281@s.whatsapp.net',
				caps: ['RICH_RESPONSE_TABLE', 'RICH_RESPONSE_CODE']
			}
		},
		{ id: 'CH-TAG', type: 'text' }
	)
})

test('D-1768-A: a plain sticker sends to a channel as media', async () => {
	await assertChannelSend({ sticker: { ...media, mimetype: 'image/webp', height: 512, width: 512 } }, { id: 'CH-STK', type: 'media' })
})

test('D-1768-A: a sticker pack sends to a channel as media', async () => {
	await assertChannelSend(
		{
			stickerPack: {
				stickerPackId: 'pack1',
				name: 'Paket Lucu',
				publisher: 'AunuCore',
				stickers: [{ fileName: '01.webp', emojis: ['😀'], isAnimated: true }, { fileName: '02.webp' }],
				packDescription: 'Paket pertama'
			}
		},
		{ id: 'CH-PACK', type: 'media' }
	)
})

test('D-1768-A: a poll creation sends to a channel as poll', async () => {
	await assertChannelSend(
		{ pollCreation: { name: 'Makan apa?', options: ['Nasi', 'Mie', 'Sate'], selectableCount: 1, encKey: new Uint8Array(32).fill(0x42) } },
		{ id: 'CH-POLL', type: 'poll' }
	)
})

// ---- sound sticker end to end ---------------------------------------------------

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

const uploadDescriptor = {
	url: 'https://mmg.whatsapp.net/m/abc',
	fileSha256: sha,
	fileEncSha256: enc,
	mediaKey: mkey,
	directPath: '/m/abc',
	mediaKeyTimestamp: 1700000000
}

// A structurally valid Ogg/Opus stream (BOS OpusHead page,
// OpusTags page, two audio pages, EOS last) — the sound-sticker
// builder refuses anything less (batch 3.0.20 G43a).
const oggCrcTable = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}
		table[i] = r >>> 0
	}
	return table
})()

const oggPage = (headerType, granule, seq, packet) => {
	const page = new Uint8Array(27 + 1 + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ oggCrcTable[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}
	view.setUint32(22, crc, true)
	return page
}

const opusStream = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	// 150 audio packets of 960 samples (20 ms at 48 kHz) with
	// continuous granules: the stream really carries the
	// 3 seconds the test declares.
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags)]
	for (let i = 0; i < 150; i++) {
		pages.push(oggPage(i === 149 ? 0x04 : 0x00, 312 + 960 * (i + 1), 2 + i, new Uint8Array([8, i & 0xff, 2, 3])))
	}
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}
	return out
}

test('D-1768-A: a sound sticker sends end-to-end to a channel (real MessagesService + real sendSoundSticker)', async () => {
	const { signal, port, service } = makeService()
	const uploads = []
	const upload = async (bytes, mediaType, options) => {
		uploads.push({ bytes, mediaType, options })
		// The descriptor's fileSha256 must hash the uploaded
		// bytes (batch 3.0.20 G50 descriptor verification).
		// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
		return { ...uploadDescriptor, fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), fileEncSha256: computeMediaEncSha256(mkey, mediaType, bytes) }
	}
	const sender = { send: (jid, content) => service.send(jid, content, { messageId: 'CH-SOUND' }) }
	const built = await sendSoundSticker(sender, CHANNEL, vp8lWebP(32, 32), opusStream(), upload, {
		seconds: 3,
		ptt: true
	})
	assert.equal(uploads.length, 2, 'both media were uploaded')
	assert.deepEqual(
		uploads.map((entry) => entry.options),
		[{ newsletter: true }, { newsletter: true }],
		'both uploads carry the newsletter flag for a channel target'
	)
	assert.equal(signal.encryptCalls, 0)
	assert.equal(signal.groupEncryptCalls, 0)
	const nodes = port.messagesTo(CHANNEL)
	assert.equal(nodes.length, 1, 'exactly one <message> node left for the channel')
	assert.equal(nodes[0].attrs.type, 'media', 'stickerAudio maps to the media stanza type')
	const plain = nodes[0].content.find((child) => child.tag === 'plaintext')
	assert.ok(plain, 'the stanza carries a <plaintext> child')
	assert.deepEqual(plain.content, built.protoBytes, 'the plaintext bytes are the sound sticker build bytes')
	const committed = service.messageStore.get(CHANNEL, 'CH-SOUND')
	assert.ok(committed, 'the store commit is keyed on the channel JID')
	assert.equal(service.deadLetters().length, 0, 'zero dead letters')
	service.dispose()
})

// ---- newsletter sticker upload path ----------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const mediaConnResult = (hosts) =>
	node('iq', { type: 'result' }, [
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, hosts.map((hostname) => node('host', { hostname })))
	])

class MediaFakePort {
	constructor() {
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return mediaConnResult(['h1.example.test'])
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

test('D-1768-A: uploadMedia with newsletter:true and mediaType sticker resolves through the newsletter image path', async () => {
	assert.equal(NEWSLETTER_MEDIA_PATH.sticker, '/newsletter/newsletter-image', 'the derived sticker entry is the recorded newsletter image path')
	const urls = []
	const fetch = async (url) => {
		urls.push(url)
		const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/newsletter/newsletter-image/abc', url: 'https://h1.example.test/newsletter/newsletter-image/abc' }))
		return {
			ok: true,
			status: 200,
			json: async () => JSON.parse(new TextDecoder().decode(body)),
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
		}
	}
	const mediaService = new MediaService(new MediaFakePort(), undefined, { fetch })
	const uploaded = await mediaService.uploadMedia(new TextEncoder().encode('fake webp bytes'), { newsletter: true, mediaType: 'sticker' })
	assert.ok(uploaded.url.length > 0, 'the newsletter sticker upload resolves')
	assert.equal(urls.length, 1)
	assert.ok(urls[0].includes('/newsletter/newsletter-image/'), `the upload used the newsletter path, got ${urls[0]}`)
	assert.ok(urls[0].includes('server_thumb_gen=1'), 'the recorded newsletter thumb flag rides along')
})
