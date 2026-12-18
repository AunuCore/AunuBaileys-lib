// fix320-g14.test.mjs — batch 3.0.20 cluster G14 (misc part 1)
// regressions: identity binding for re-fetched / uploaded /
// inspected media, definitive backend delete acks, ghost-domain
// bindings on the receive and key-building surfaces, truthy
// non-boolean verdicts, first-usable-child selection, signal
// record consistency, and newsletter ref/metric/timestamp
// binding. Fully offline: fake ports, the in-memory signal
// store and the fake-server rig only.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient, fetchLatestWaWebVersion } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MemoryCredsStore, PairingCodeManager, classifyNodeError, extractPairingReference, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterService, parseNewsletterInsights } from '../dist/esm/services/newsletter.js'
import { ChannelStatusReceiver, buildChannelStatusPublishNode, parseChannelStatusNode } from '../dist/esm/services/newsletter-status.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { KeepInChat, validateKeepMessageKey } from '../dist/esm/services/relay-extras.js'
import { buildScheduledMsgMetaNode, buildUnscheduleProtocolMessage } from '../dist/esm/services/scheduled.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import { MongoKeyValueStore, RedisKeyValueStore } from '../dist/esm/store/auth-state.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const hasCode = (code) => (err) => err && err.code === code
const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))
const KEY = new Uint8Array(32).fill(9)
const HASH = new Uint8Array(32).fill(5)
// HB-957 addendum 2 fixture amendment: descriptor hashes
// are the SHA-256 of the bytes handed to the port.
const sha256Of = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_LID = '111222@lid'
const GROUP = '120363333@g.us'
const CHANNEL = '120363000@newsletter'

// ---- HB-1007 addendum 8 ------------------------------------------------------

const voMsg = (id, chatId, caption) => ({
	id,
	chatId,
	from: chatId,
	fromMe: false,
	timestamp: 1,
	viewOnce: 'v2',
	content: { image: { viewOnce: true, mediaKey: KEY, url: 'https://mmg.whatsapp.net/v/vo', caption } }
})
const voStub = (id, chatId) => ({
	id,
	chatId,
	from: chatId,
	fromMe: false,
	timestamp: 1,
	viewOnce: 'v2',
	content: { image: { viewOnce: true } }
})

test('HB-1007 add. 8: a re-fetch answering a different message is never downloaded or cached', async () => {
	const dl = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), {
		getMessage: async () => voMsg('MSG-OTHER', '628999@s.whatsapp.net', 'other-caption')
	})
	await assert.rejects(() => dl.downloadViewOnce(voStub('MSG-A', SELF)), hasCode('runtime/view-once-key-missing'))
	assert.equal(dl.recentMessages.get('628999@s.whatsapp.net', 'MSG-OTHER'), undefined, 'the foreign message was not remembered')

	const sameChat = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), {
		getMessage: async () => voMsg('MSG-OTHER', SELF, 'other-caption')
	})
	await assert.rejects(() => sameChat.downloadViewOnce(voStub('MSG-A', SELF)), hasCode('runtime/view-once-key-missing'))
})

test('HB-1007 add. 8: a re-fetch answering the requested message still downloads (control)', async () => {
	const dl = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), {
		getMessage: async () => voMsg('MSG-A', SELF, 'same-caption')
	})
	const result = await dl.downloadViewOnce(voStub('MSG-A', SELF))
	assert.equal(result.caption, 'same-caption')
	assert.equal(result.data.length, 3)
})

test('HB-1007 add. 8: the identity binding covers the quoted re-fetch too', async () => {
	const reply = { id: 'MSG-R', chatId: SELF, from: SELF, fromMe: false, timestamp: 1, content: { text: 'reply' } }
	const dl = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), {
		getMessage: async () => voMsg('MSG-OTHER', '628999@s.whatsapp.net', 'other-caption')
	})
	await assert.rejects(() => dl.downloadViewOnce(reply, voStub('MSG-Q', SELF)), (err) => err && typeof err.code === 'string' && err.code.startsWith('runtime/view-once'))
	assert.equal(dl.recentMessages.get('628999@s.whatsapp.net', 'MSG-OTHER'), undefined)

	const ok = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), {
		getMessage: async () => voMsg('MSG-Q', SELF, 'quoted-caption')
	})
	const result = await ok.downloadViewOnce(reply, voStub('MSG-Q', SELF))
	assert.equal(result.caption, 'quoted-caption')
})

// ---- HB-878 addendum 9 -------------------------------------------------------

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const uploadTrial = async (payload) => {
	const body = new TextEncoder().encode(JSON.stringify(payload))
	const port = {
		query: async () => node('iq', { type: 'result' }, [node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])])
	}
	const svc = new MediaService(port, undefined, {
		fetch: async () => ({
			ok: true,
			status: 200,
			headers: { get: () => null },
			body: null,
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			json: async () => payload
		})
	})
	return svc.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
}

test('HB-878 add. 9: an upload response whose url path disagrees with direct_path is refused', async () => {
	await assert.rejects(() => uploadTrial({ direct_path: '/v/aaa', url: 'https://mmg.whatsapp.net/v/bbb' }), hasCode('service/invalid-response'))
})

test('HB-878 add. 9: a url-only upload response derives its directPath; a consistent pair stands (controls)', async () => {
	const urlOnly = await uploadTrial({ url: 'https://mmg.whatsapp.net/v/ccc' })
	assert.equal(urlOnly.directPath, '/v/ccc')
	assert.equal(urlOnly.url, 'https://mmg.whatsapp.net/v/ccc')

	const pair = await uploadTrial({ direct_path: '/v/aaa', url: 'https://mmg.whatsapp.net/v/aaa?x=1' })
	assert.equal(pair.directPath, '/v/aaa')
	assert.equal(pair.url, 'https://mmg.whatsapp.net/v/aaa?x=1')

	// Batch 3.0.27 (HB-878 add.27): a foreign-host url beside a
	// valid direct_path is dropped and rebuilt on the upload
	// host; the foreign locator never embeds.
	const dropped = await uploadTrial({ direct_path: '/v/aaa', url: 'https://evil.example.test/v/aaa' })
	assert.equal(dropped.directPath, '/v/aaa')
	assert.ok(!dropped.url.includes('evil.example.test'), `foreign host survived in ${dropped.url}`)
})

// ---- HB-878 addendum 10 ------------------------------------------------------

const chunkBytes = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	for (let i = 0; i < 4; i++) out[i] = fourCC.charCodeAt(i)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const riffWrap = (chunks) => {
	const bodyLength = chunks.reduce((s, c) => s + c.length, 0)
	const out = new Uint8Array(12 + bodyLength)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	let cursor = 12
	for (const chunk of chunks) {
		out.set(chunk, cursor)
		cursor += chunk.length
	}
	return out
}
const vp8l = (w, h) => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, (w - 1) | ((h - 1) << 14), true)
	return riffWrap([chunkBytes('VP8L', data)])
}
const WEBP = vp8l(8, 8)
// HB-1041 addendum 2 fixture amendment: sound-sticker
// audio is probed as a complete Ogg/Opus stream, so the
// fixture audio is a real stream (20 x 60 ms code-0
// packets) instead of garbage bytes.
const OGG_CRC_TABLE = (() => {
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
const oggCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	return crc >>> 0
}
const oggPage = (headerType, granule, seq, packet) => {
	const page = new Uint8Array(28 + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const oggAudio = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags)]
	for (let i = 0; i < 20; i++) {
		pages.push(oggPage(i === 19 ? 0x04 : 0x00, 2880 * (i + 1), 2 + i, new Uint8Array([24, 1, 2, 3])))
	}

	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

test('HB-878 add. 10: a sticker descriptor url is bound to https and to its directPath', async () => {
	await assert.rejects(
		() => buildSticker(async (bytes) => ({ url: 'https://evil.example.test/v/evil', directPath: '/v/real', fileSha256: sha256Of(bytes), mediaKey: KEY }), WEBP),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() => buildSticker(async (bytes) => ({ url: 'javascript:alert(1)', directPath: '/v/real', fileSha256: sha256Of(bytes), mediaKey: KEY }), WEBP),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() => buildSticker(async (bytes) => ({ url: 'https://evil.example.test/v/real', fileSha256: sha256Of(bytes), mediaKey: KEY }), WEBP),
		hasCode('service/invalid-request'),
		'a sole-locator url on a foreign host is refused'
	)
})

test('HB-878 add. 10: a consistent sticker descriptor stands, and explicit extra hosts are honoured (controls)', async () => {
	const built = await buildSticker(async (bytes) => ({ url: 'https://mmg.whatsapp.net/v/real', directPath: '/v/real', fileSha256: sha256Of(bytes), mediaKey: KEY }), WEBP)
	assert.equal(built.sticker.url, 'https://mmg.whatsapp.net/v/real')
	assert.equal(built.sticker.directPath, '/v/real')

	const custom = await buildSticker(async (bytes) => ({ url: 'https://mmg.whatsapp.net/v/real', directPath: '/v/real', fileSha256: sha256Of(bytes), mediaKey: KEY }), WEBP, undefined, {
		allowedUploadHosts: ['cdn.example.test']
	})
	assert.equal(custom.sticker.url, 'https://mmg.whatsapp.net/v/real')

	await assert.rejects(
		() =>
			buildSticker(async (bytes) => ({ url: 'https://evil.example.test/v/real', directPath: '/v/real', fileSha256: sha256Of(bytes), mediaKey: KEY }), WEBP, undefined, {
				allowedUploadHosts: ['cdn.example.test']
			}),
		hasCode('service/invalid-request'),
		'with an explicit host list, an unlisted host is refused even with a matching path'
	)
})

test('HB-878 add. 10: a sound-sticker descriptor url is bound the same way', async () => {
	await assert.rejects(
		() =>
			buildSoundSticker(
				async (bytes, type) =>
					type === 'sticker'
						? { url: 'javascript:alert(1)', directPath: '/v/sticker', fileSha256: sha256Of(bytes), mediaKey: KEY }
						: { url: 'https://mmg.whatsapp.net/v/audio', directPath: '/v/audio', fileSha256: sha256Of(bytes), mediaKey: KEY },
				WEBP,
				oggAudio()
			),
		hasCode('service/invalid-request')
	)

	const built = await buildSoundSticker(
		async (bytes, type) =>
			type === 'sticker'
				? { url: 'https://mmg.whatsapp.net/v/sticker', directPath: '/v/sticker', fileSha256: sha256Of(bytes), mediaKey: KEY }
				: { url: 'https://mmg.whatsapp.net/v/audio', directPath: '/v/audio', fileSha256: sha256Of(bytes), mediaKey: KEY },
		WEBP,
		oggAudio()
	)
	assert.equal(built.sticker.url, 'https://mmg.whatsapp.net/v/sticker')
	assert.equal(built.audio.url, 'https://mmg.whatsapp.net/v/audio')
})

// ---- HB-633 addendum 7 + HB-878 addendum 11 ----------------------------------

test('HB-633 add. 7: a mimetype outside its mediaType domain is dropped from the verdict', () => {
	// The ready verdict requires the media hash beside the key
	// and locator (fix321 media-inspect envelope rules).
	const image = inspectMediaDownload({ imageMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/v/x', mimetype: 'text/html', fileLength: 10, fileSha256: HASH } })
	assert.equal(image.status, 'ready')
	// HB-974 add. 54: an out-of-domain mimetype substitutes
	// the media type's plain default.
	assert.equal(image.media?.mimetype, 'image/jpeg')

	const sticker = inspectMediaDownload({ stickerMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/v/x', mimetype: '../../evil.sh', fileSha256: HASH } })
	assert.equal(sticker.status, 'ready')
	assert.equal(sticker.media?.mimetype, 'image/webp')

	const audio = inspectMediaDownload({ audioMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/v/x', mimetype: 'audio/ogg; codecs=opus', fileSha256: HASH } })
	assert.equal(audio.media?.mimetype, 'audio/ogg; codecs=opus', 'parameters ride with a fitting base type')
})

test('HB-633 add. 7: a fitting mimetype stands (control)', () => {
	const image = inspectMediaDownload({ imageMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/v/x', mimetype: 'image/jpeg', fileSha256: HASH } })
	assert.equal(image.media?.mimetype, 'image/jpeg')

	const doc = inspectMediaDownload({ documentMessage: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/v/x', mimetype: 'application/pdf', fileSha256: HASH } })
	assert.equal(doc.media?.mimetype, 'application/pdf', 'a document names no single domain')
})

test('HB-878 add. 11: an inspect url disagreeing with its directPath is dropped', () => {
	const mismatch = inspectMediaDownload({
		imageMessage: { mediaKey: KEY, directPath: '/v/aaa', url: 'https://mmg.whatsapp.net/v/bbb', mimetype: 'image/jpeg', fileSha256: HASH }
	})
	assert.equal(mismatch.status, 'ready')
	assert.equal(mismatch.media?.directPath, '/v/aaa')
	assert.equal(mismatch.media?.url, undefined)

	const consistent = inspectMediaDownload({
		imageMessage: { mediaKey: KEY, directPath: '/v/aaa', url: 'https://mmg.whatsapp.net/v/aaa?x=1', mimetype: 'image/jpeg', fileSha256: HASH }
	})
	assert.equal(consistent.media?.url, 'https://mmg.whatsapp.net/v/aaa?x=1', 'a query string is the url\u2019s own (control)')
})

// ---- HB-1015 addendum 8 ------------------------------------------------------

test('HB-1015 add. 8: a definitive no-delete backend ack is a structured failure', async () => {
	let mongoAck = false
	const docs = new Map([['default:creds', { _id: 'default:creds', value: 'secret' }]])
	const collection = {
		findOne: async ({ _id }) => docs.get(_id) ?? null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 0, upsertedCount: 1 }),
		deleteOne: async ({ _id }) => {
			if (!mongoAck) return { acknowledged: false, deletedCount: 0 }
			docs.delete(_id)
			return { acknowledged: true, deletedCount: 1 }
		},
		find: () => ({ toArray: async () => [...docs.values()] })
	}
	const mongo = new MongoKeyValueStore(collection)
	await assert.rejects(() => mongo.delete('default:creds'), hasCode('auth-state/write-failed'))
	assert.equal(await mongo.get('default:creds'), 'secret', 'the refused delete left the record stored')
	mongoAck = true
	await mongo.delete('default:creds')
	assert.equal(await mongo.get('default:creds'), undefined)
	await mongo.delete('default:absent')

	let redisAck = false
	const kv = new Map([['auth:default:creds', 'secret']])
	const client = {
		get: async (k) => kv.get(k) ?? null,
		set: async () => 'OK',
		del: async (k) => {
			if (!redisAck) return null
			return kv.delete(k) ? 1 : 0
		},
		keys: async () => [...kv.keys()]
	}
	const redis = new RedisKeyValueStore(client)
	await assert.rejects(() => redis.delete('default:creds'), hasCode('auth-state/write-failed'))
	assert.equal(await redis.get('default:creds'), 'secret')
	redisAck = true
	await redis.delete('default:creds')
	assert.equal(await redis.get('default:creds'), undefined)
	await redis.delete('default:absent')
})

// ---- messages receive harness ------------------------------------------------

const plainProto = buildOutgoing({ text: 'hello' }).protoBytes
const makeMessages = ({ signalOver = {}, identityOver = {}, options = {} } = {}) => {
	const bus = new TypedBus()
	const handlers = {}
	const sent = []
	const calls = { peer: [], group: [], bundle: [], upsert: [] }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async (peerId) => {
			calls.bundle.push(peerId)
		},
		decryptFromPeer: async (peerId, kind) => {
			calls.peer.push(`${peerId}:${kind}`)
			return plainProto
		},
		decryptFromGroup: async (groupId, senderId) => {
			calls.group.push(`${groupId}|${senderId}`)
			return plainProto
		},
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => undefined,
		identityKeyPair: async () => undefined,
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined,
		...signalOver
	}
	const store = {
		upsert: async (chatId, msg) => {
			calls.upsert.push(`${chatId}|${msg.id}|fromMe=${msg.fromMe}`)
		},
		get: async () => undefined,
		getInbound: async () => undefined
	}
	const port = {
		onNode: (tag, fn) => {
			handlers[tag] = fn
			return () => {}
		},
		creds: () => ({ me: { id: SELF } }),
		sendNode: async (n) => {
			sent.push(n)
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false, ...identityOver },
		signal
	}
	const svc = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store, ...options })
	svc.start()
	return { svc, bus, handlers, sent, calls }
}
const enc = (type) => [{ tag: 'enc', attrs: { v: '2', type }, content: new Uint8Array([9, 9]) }]
const receiptsOf = (sent) => sent.filter((n) => n.tag === 'receipt').map((n) => n.attrs)

// ---- HB-688 addendum 2 -------------------------------------------------------

test('HB-688 add. 2: an own-device echo recipient outside the user domains commits no ghost chat', async () => {
	const { svc, bus, handlers, calls } = makeMessages()
	try {
		const upserts = []
		bus.on('messages.upsert', (e) => upserts.push(`${e.message.chatId}|fromMe=${e.message.fromMe}`))
		for (const [label, recipient] of [
			['T1', CHANNEL],
			['T2', GROUP],
			['T3', '999@evil.example'],
			['T4', 'status@broadcast']
		]) {
			upserts.length = 0
			calls.upsert.length = 0
			handlers['message']({ tag: 'message', attrs: { from: SELF, id: label, type: 'text', recipient }, content: enc('msg') })
			await tick()
			assert.deepEqual(upserts, [`${SELF}|fromMe=true`], `recipient ${recipient} fell back to the echo chat`)
			assert.deepEqual(calls.upsert, [`${SELF}|${label}|fromMe=true`])
		}

		upserts.length = 0
		handlers['message']({ tag: 'message', attrs: { from: SELF, id: 'C1', type: 'text', recipient: PEER }, content: enc('msg') })
		await tick()
		assert.deepEqual(upserts, [`${PEER}|fromMe=true`], 'a peer recipient still names the commit chat (control)')
	} finally {
		svc.dispose()
	}
})

// ---- HB-1027 addendum 1 ------------------------------------------------------

test('HB-1027 add. 1: a ghost-domain identity form never widens the peer', async () => {
	for (const ghost of [GROUP.replace('120363333', '120363999'), CHANNEL]) {
		const env = makeMessages({ identityOver: { pnFor: (jid) => (jid === PEER ? ghost : undefined) } })
		try {
			env.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'B1', type: 'text' }, content: enc('msg') })
			await tick()
			assert.deepEqual(env.calls.peer, ['628222.0:msg'], `pnFor=${ghost} left decryption on the real peer (HB-1045: per-device slot)`)
		} finally {
			env.svc.dispose()
		}
	}

	const lidGhost = makeMessages({ identityOver: { lidFor: (jid) => (jid === PEER ? CHANNEL : undefined) } })
	try {
		lidGhost.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'B2', type: 'text' }, content: enc('msg') })
		await tick()
		assert.deepEqual(lidGhost.calls.peer, ['628222.0:msg'], 'a ghost lidFor answer is refused the same way')
	} finally {
		lidGhost.svc.dispose()
	}

	const ok = makeMessages({ identityOver: { pnFor: (jid) => (jid === PEER_LID ? PEER : undefined) } })
	try {
		ok.handlers['message']({ tag: 'message', attrs: { from: PEER_LID, id: 'B3', type: 'text' }, content: enc('msg') })
		await tick()
		assert.deepEqual(ok.calls.peer, ['628222.0:msg'], 'a legitimate LID-to-PN form still canonicalises (control)')
	} finally {
		ok.svc.dispose()
	}
})

// ---- HB-723 addendum 2 -------------------------------------------------------

test('HB-723 add. 2: a view-once-unavailable notice from a ghost domain emits nothing and draws no receipt', async () => {
	const { svc, bus, handlers, sent } = makeMessages({ options: { viewOnceResend: true } })
	try {
		const events = []
		bus.on('messages.view-once-unavailable', (e) => events.push(e.key))
		handlers['notification']({ tag: 'notification', attrs: { type: 'view_once_unavailable_fanout', from: CHANNEL, id: 'C1', participant: GROUP }, content: [] })
		await tick()
		assert.deepEqual(events, [])
		assert.deepEqual(receiptsOf(sent), [])

		handlers['notification']({ tag: 'notification', attrs: { type: 'view_once_unavailable_fanout', from: '999@evil.example', id: 'C2', participant: CHANNEL }, content: [] })
		await tick()
		assert.deepEqual(events, [])
		assert.deepEqual(receiptsOf(sent), [])

		handlers['notification']({ tag: 'notification', attrs: { type: 'view_once_unavailable_fanout', from: PEER, id: 'C3' }, content: [] })
		await tick()
		assert.deepEqual(events, [{ chatId: PEER, id: 'C3' }], 'a peer notice still reports (control)')
		assert.deepEqual(receiptsOf(sent), [{ id: 'C3', to: PEER, type: 'retry' }])
	} finally {
		svc.dispose()
	}
})

// ---- HB-729 addendum 8 -------------------------------------------------------

test('HB-729 add. 8: only a literal true linkAltClaim announces a mapping', async () => {
	for (const [label, verdict, expected] of [
		['false-string', 'false', 0],
		['false', false, 0],
		['true', true, 1]
	]) {
		const env = makeMessages({ identityOver: { linkAltClaim: () => verdict } })
		try {
			const mappings = []
			env.bus.on('lid-mapping.update', (e) => mappings.push(e.mappings))
			env.handlers['message']({ tag: 'message', attrs: { from: PEER, id: `D-${label}`, type: 'text', participant_alt: PEER_LID }, content: enc('msg') })
			await tick()
			assert.equal(mappings.length, expected, `linkAltClaim=${label}`)
		} finally {
			env.svc.dispose()
		}
	}
})

test('HB-729 add. 8: only a literal true history verdict counts as handled', async () => {
	const notification = new ProtoWriter().varintField(6, 3).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	const historyProto = new ProtoWriter().bytesField(12, protocol).finish()
	const run = async (verdict) => {
		let decrypts = 0
		const env = makeMessages({
			signalOver: {
				decryptFromPeer: async () => {
					decrypts += 1
					if (decrypts > 1) throw new KernelError('signal/replayed-message', 'replayed')
					return historyProto
				}
			},
			options: { historySyncProcessor: { handleNotification: async () => verdict } }
		})
		try {
			const failures = []
			env.bus.on('messages.decrypt-failure', (e) => failures.push(e.code))
			env.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'D2', type: 'text' }, content: enc('msg') })
			await tick()
			env.sent.length = 0
			env.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'D2', type: 'text' }, content: enc('msg') })
			await tick()
			return { redeliveryReceipts: receiptsOf(env.sent), failures, decrypts }
		} finally {
			env.svc.dispose()
		}
	}

	const refused = await run(false)
	assert.deepEqual(refused.failures, ['signal/replayed-message'])
	assert.equal(refused.decrypts, 2)

	const stringVerdict = await run('false')
	assert.deepEqual(stringVerdict, refused, "a 'false' string verdict is a refusal, not a handled notification")

	const handled = await run(true)
	assert.equal(handled.decrypts, 1, 'a handled notification dedupes its redelivery (control)')
	// Batch 3.0.25 amendment (HB-561 add. 1): the deduped
	// redelivery of the receipted notification draws no
	// second receipt.
	assert.equal(handled.redeliveryReceipts.length, 0)
})

// ---- HB-953 addendum 2 -------------------------------------------------------

test('HB-953 add. 2: keep-in-chat keys are bound to known chat and user domains', async () => {
	const portCalls = []
	const keep = new KeepInChat({
		setKept: async (input) => {
			portCalls.push(input)
		}
	})
	for (const key of [
		{ chat: CHANNEL, id: 'M1', participant: GROUP },
		{ chat: '999@evil.example', id: 'M2', participant: CHANNEL },
		{ chat: 'status@broadcast', id: 'M3' },
		{ chat: 'abc@s.whatsapp.net', id: 'M5', participant: 'hello' }
	]) {
		portCalls.length = 0
		await assert.rejects(() => keep.keepMessage(key), hasCode('service/keep-in-chat-invalid-key'), JSON.stringify(key))
		assert.equal(portCalls.length, 0, 'nothing reached the port')
	}

	const ok = await keep.keepMessage({ chat: GROUP, id: 'M4', participant: PEER })
	assert.equal(ok.key.chat, GROUP)
	assert.equal(portCalls.length, 1, 'a group chat with a user participant stands (control)')
	assert.equal(codeOf(() => validateKeepMessageKey({ chat: CHANNEL, id: 'M6' })), undefined, 'a channel chat alone is a known chat domain')
})

test('HB-953 add. 2: pdo-resend candidate keys are bound to known chat and user domains', () => {
	assert.throws(
		() => buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: CHANNEL, targetParticipant: GROUP, altRemoteJid: '999@evil.example', altParticipant: CHANNEL }),
		hasCode('pdo-resend/invalid-input')
	)
	assert.throws(() => buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: '999@evil.example' }), hasCode('pdo-resend/invalid-input'))
	assert.throws(() => buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: PEER, targetParticipant: '777@evil.example' }), hasCode('pdo-resend/invalid-input'))

	const ghostOwn = buildPdoResendKeys({ targetId: 'M2', targetRemoteJid: PEER, targetParticipant: PEER, ownJids: ['777@evil.example'] })
	assert.ok(
		ghostOwn.every((key) => key.participant === undefined || key.participant === PEER),
		'no ghost participant enumerates'
	)

	const ok = buildPdoResendKeys({ targetId: 'M3', targetRemoteJid: GROUP, targetParticipant: PEER, altParticipant: PEER_LID, targetFromMe: false })
	assert.ok(ok.length >= 2)
	assert.ok(ok.every((key) => key.remoteJid === GROUP), 'the group chat stands (control)')

	const resolvedGhost = buildPdoResendKeys({ targetId: 'M4', targetRemoteJid: PEER, targetFromMe: false, resolveAltJid: () => '999@evil.example' })
	assert.ok(
		resolvedGhost.every((key) => key.remoteJid === PEER),
		'a ghost-domain resolver answer degrades to no alternate'
	)
	const resolvedGhostParticipant = buildPdoResendKeys({
		targetId: 'M5',
		targetRemoteJid: GROUP,
		targetParticipant: PEER,
		targetFromMe: false,
		resolveAltJid: (jid) => (jid === PEER ? CHANNEL : undefined)
	})
	assert.ok(
		resolvedGhostParticipant.every((key) => key.participant === undefined || key.participant === PEER),
		'a channel-domain participant answer degrades the same way'
	)
})

// ---- HB-1031 addendum 2 ------------------------------------------------------

test('HB-1031 add. 2: scheduled meta and unschedule builders refuse ghost targets', () => {
	for (const chatId of ['status@broadcast', '999@evil.example', 'abc@s.whatsapp.net']) {
		assert.equal(codeOf(() => buildScheduledMsgMetaNode({ id: 'S1', chatId, sendAtSeconds: 2000000000 })), 'scheduled/invalid-target', chatId)
		assert.equal(codeOf(() => buildUnscheduleProtocolMessage({ chatId, scheduledId: 'S1' })), 'scheduled/invalid-target', chatId)
	}

	const meta = buildScheduledMsgMetaNode({ id: 'S1', chatId: PEER, sendAtSeconds: 2000000000 })
	assert.equal(meta.attrs.to, PEER)
	const channelMeta = buildScheduledMsgMetaNode({ id: 'S1', chatId: CHANNEL, sendAtSeconds: 2000000000 })
	assert.equal(channelMeta.attrs.to, CHANNEL, 'a channel target stands (control)')
	assert.equal(buildUnscheduleProtocolMessage({ chatId: GROUP, scheduledId: 'S1' }).chatId, GROUP)
})

// ---- HB-609 addendum 48 ------------------------------------------------------

test('HB-609 add. 48: the first usable pairing ref wins over empty leading children', () => {
	const emptyRefFirst = {
		tag: 'iq',
		attrs: {},
		content: [
			{
				tag: 'link_code_companion_reg',
				attrs: {},
				content: [
					{ tag: 'ref', attrs: {}, content: Buffer.alloc(0) },
					{ tag: 'ref', attrs: {}, content: Buffer.from('REF-OK') }
				]
			}
		]
	}
	assert.equal(extractPairingReference(emptyRefFirst)?.toString(), 'REF-OK')

	const emptyLinkFirst = {
		tag: 'iq',
		attrs: {},
		content: [
			{ tag: 'link_code_companion_reg', attrs: {}, content: [] },
			{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF-OK') }] }
		]
	}
	assert.equal(extractPairingReference(emptyLinkFirst)?.toString(), 'REF-OK')

	const single = {
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF-OK') }] }]
	}
	assert.equal(extractPairingReference(single)?.toString(), 'REF-OK', 'control')
})

test('HB-609 add. 48: the first coded error child wins over an empty leading one', () => {
	const errNode = {
		tag: 'iq',
		attrs: { type: 'error' },
		content: [
			{ tag: 'error', attrs: {}, content: [] },
			{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit', retry_after: '60' }, content: [] }
		]
	}
	assert.equal(classifyNodeError(errNode)?.code, 'session/rate-limited')

	const single = {
		tag: 'iq',
		attrs: { type: 'error' },
		content: [{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit', retry_after: '60' }, content: [] }]
	}
	assert.equal(classifyNodeError(single)?.code, 'session/rate-limited', 'control')
})

test('HB-609 add. 48: a ref-bearing pair-device behind an empty one still issues a QR', async () => {
	const replyIq = (n) => ({ tag: 'iq', attrs: { id: n.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })
	const rig = await startFakeServer({ script: (n) => (n.tag === 'iq' && n.attrs?.id ? replyIq(n) : undefined) })
	const client = createClient({ url: rig.url, certRootPublicKey: rig.rootPublicKey, certRootSerial: 0, qrTimeoutMs: 40, reconnect: { enabled: false } })
	try {
		const qrs = []
		client.events.on('qr', (p) => qrs.push(p.value.split('#')[1].split(',')[0]))
		await client.connect()
		const push = async (stanza) => {
			const deadline = Date.now() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode(stanza)
					return
				} catch (err) {
					if (Date.now() > deadline) throw err
					await tick(20)
				}
			}
		}
		await push({
			tag: 'iq',
			attrs: { from: '@s.whatsapp.net', type: 'set', id: 'pd1', xmlns: 'md' },
			content: [
				{ tag: 'pair-device', attrs: {}, content: [] },
				{ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('r-ok') }] }
			]
		})
		const deadline = Date.now() + 5000
		while (qrs.length === 0 && Date.now() < deadline) {
			await tick(10)
		}
		assert.deepEqual(qrs, ['r-ok'])
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-729 addendum 9 -------------------------------------------------------

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so the base64 fixture pairs are genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}
const IDENTITY_PAIR = genuineB64Pair()
const NOISE_PAIR = genuineB64Pair()
const rawCreds = () => ({ identityKey: IDENTITY_PAIR, noiseKey: NOISE_PAIR, registrationId: 42 })

test('HB-729 add. 9: only a literal true isRegistered refuses a pairing code', async () => {
	const makeManager = (isRegistered) => {
		const store = new MemoryCredsStore()
		let current = normalizeCredentials(rawCreds())
		return new PairingCodeManager({
			port: {
				query: async () => ({
					tag: 'iq',
					attrs: { type: 'result' },
					content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF1') }] }]
				}),
				sendNode: () => {}
			},
			host: {
				getCreds: () => current,
				setCreds: (c) => {
					current = c
				},
				saveCreds: async (c) => store.save(c),
				isRegistered
			},
			timeoutMs: 60000
		})
	}

	const stringFalse = makeManager(() => 'false')
	assert.equal(await stringFalse.requestPairingCode('628123456789', 'ABCD1234'), 'ABCD1234')
	await stringFalse.dispose().catch(() => {})

	const registered = makeManager(() => true)
	await assert.rejects(() => registered.requestPairingCode('628123456789', 'ABCD1234'), hasCode('session/pairing-conflict'))
	await registered.dispose().catch(() => {})
})

test('HB-729 add. 9: only literal-true ok/done answers are trusted by the version fetcher', async () => {
	const okString = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({ ok: 'false', status: 500, text: async () => '{"client_revision":1059999999}' })
	})
	assert.equal(okString.isLatest, false, "an ok of 'false' on a 500 is not a success")
	assert.notEqual(okString.version[2], 1059999999)

	const chunks = [{ done: 'false', value: new TextEncoder().encode('{"client_revision":1059999999}') }, { done: true }]
	let reads = 0
	const doneString = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			text: async () => '',
			body: {
				getReader: () => ({
					read: async () => chunks[reads++],
					cancel: async () => {},
					releaseLock: () => {}
				})
			}
		})
	})
	assert.equal(doneString.isLatest, true, "a done of 'false' does not end the body")
	assert.equal(doneString.version[2], 1059999999)
	assert.equal(reads, 2)
})

// ---- signal harness ----------------------------------------------------------

const rv = (n) => {
	const out = []
	let v = n >>> 0
	do {
		let b = v & 0x7f
		v >>>= 7
		if (v) b |= 0x80
		out.push(b)
	} while (v)
	return Buffer.from(out)
}
const ev = (field, value) => Buffer.concat([rv((field << 3) | 0), rv(value)])
const fieldsOf = (buf) => {
	const out = []
	let pos = 0
	const readVarint = () => {
		let result = 0
		let shift = 0
		for (;;) {
			const b = buf[pos++]
			result |= (b & 0x7f) << shift
			if (!(b & 0x80)) return result >>> 0
			shift += 7
		}
	}
	while (pos < buf.length) {
		const start = pos
		const key = readVarint()
		const field = key >> 3
		const wire = key & 7
		if (wire === 0) readVarint()
		else if (wire === 2) {
			const len = readVarint()
			pos += len
		} else if (wire === 5) pos += 4
		else throw new Error(`wire ${wire}`)
		out.push({ field, raw: buf.subarray(start, pos) })
	}
	return out
}
const setField = (buf, field, raw) => {
	const fields = fieldsOf(buf)
	const idx = fields.findIndex((f) => f.field === field)
	const entry = { field, raw }
	if (idx >= 0) fields[idx] = entry
	else fields.push(entry)
	return Buffer.concat(fields.map((f) => f.raw))
}
const bundleFor = async (provider, start = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(start, 1)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
}
const mkEnginePair = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	await b.processPeerBundle('a', await bundleFor(a))
	await a.processPeerBundle('b', await bundleFor(b))
	return { a, b, storeA, storeB }
}
const flipB64 = (value) => {
	const bytes = Buffer.from(value, 'base64')
	bytes[10] ^= 0xff
	return bytes.toString('base64')
}
const mutateRecord = async (store, mutate) => {
	const raw = await store.loadSession('a.0')
	assert.equal(typeof raw, 'string', 'a session record is stored')
	const record = JSON.parse(raw)
	mutate(record)
	const next = JSON.stringify(record)
	assert.notEqual(next, raw, 'the mutation must change the record')
	await store.saveSession('a.0', next)
}
// HB-625 addendum 19: the save guard refuses deep-shape
// mutations at save, so load-refusal tests inject the
// mutated record through a loadSession override on a
// fresh provider instead.
const providerWithMutatedRecord = async (store, mutate) => {
	const raw = await store.loadSession('a.0')
	assert.equal(typeof raw, 'string', 'a session record is stored')
	const record = JSON.parse(raw)
	mutate(record)
	const next = JSON.stringify(record)
	assert.notEqual(next, raw, 'the mutation must change the record')
	const wrapped = Object.create(store)
	wrapped.loadSession = async (address) => (address === 'a.0' ? next : store.loadSession(address))
	return new EngineSignalProvider(wrapped)
}
const entriesOf = (record) => Object.values(record._sessions)
const establishedPair = async () => {
	const pair = await mkEnginePair()
	const c = await pair.a.encryptForPeer('b', new TextEncoder().encode('hi'))
	assert.equal(new TextDecoder().decode(await pair.b.decryptFromPeer('a', c.kind, c.body)), 'hi')
	return pair
}

// ---- HB-609 addendum 49 ------------------------------------------------------

test('HB-609 add. 49: a pre-key envelope registration id outside the 14-bit domain is refused before the engine', async () => {
	for (const bad of [16384, 4294967295]) {
		const { a, b } = await mkEnginePair()
		const c = await a.encryptForPeer('b', new TextEncoder().encode('hi'))
		assert.equal(c.kind, 'pkmsg')
		const poisoned = Buffer.concat([Buffer.from(c.body).subarray(0, 1), setField(Buffer.from(c.body).subarray(1), 5, ev(5, bad))])
		await assert.rejects(() => b.decryptFromPeer('a', c.kind, new Uint8Array(poisoned)), hasCode('signal/invalid-ciphertext'), `registration ${bad}`)
	}

	const { a, b } = await mkEnginePair()
	const c = await a.encryptForPeer('b', new TextEncoder().encode('hi'))
	assert.equal(new TextDecoder().decode(await b.decryptFromPeer('a', c.kind, c.body)), 'hi', 'the in-domain control decrypts')
	const reply = await b.encryptForPeer('a', new TextEncoder().encode('yo'))
	assert.equal(new TextDecoder().decode(await a.decryptFromPeer('b', reply.kind, reply.body)), 'yo', 'and the reply path stays healthy')
})

// ---- HB-636 addendum 19 ------------------------------------------------------

test('HB-636 add. 19: a pending prekey bound to a foreign base key is refused at load', async () => {
	const { a, storeB } = await establishedPair()
	const b = await providerWithMutatedRecord(storeB, (record) => {
		const entry = entriesOf(record).find((e) => e.pendingPreKey !== undefined)
		assert.ok(entry, 'an entry carries a pending prekey')
		entry.pendingPreKey.baseKey = flipB64(entry.pendingPreKey.baseKey)
	})
	const c = await a.encryptForPeer('b', new TextEncoder().encode('again'))
	await assert.rejects(() => b.decryptFromPeer('a', c.kind, c.body), hasCode('signal/corrupt-session'))
})

test('HB-636 add. 19: a zero closed marker on a closed entry is refused at load', async () => {
	const { a, storeB } = await establishedPair()
	const b = await providerWithMutatedRecord(storeB, (record) => {
		const closed = entriesOf(record).find((e) => e.indexInfo.closed !== -1)
		assert.ok(closed, 'a closed entry exists')
		closed.indexInfo.closed = 0
	})
	const c = await a.encryptForPeer('b', new TextEncoder().encode('again'))
	await assert.rejects(() => b.decryptFromPeer('a', c.kind, c.body), hasCode('signal/corrupt-session'))
})

test('HB-636 add. 19: an ephemeral outside the keyed chains on a closed entry is refused at load', async () => {
	const { a, storeB } = await establishedPair()
	const b = await providerWithMutatedRecord(storeB, (record) => {
		const closed = entriesOf(record).find((e) => e.indexInfo.closed !== -1)
		assert.ok(closed, 'a closed entry exists')
		closed.currentRatchet.ephemeralKeyPair.pubKey = flipB64(closed.currentRatchet.ephemeralKeyPair.pubKey)
	})
	const c = await a.encryptForPeer('b', new TextEncoder().encode('again'))
	await assert.rejects(() => b.decryptFromPeer('a', c.kind, c.body), hasCode('signal/corrupt-session'))

	const control = await establishedPair()
	const ok = await control.a.encryptForPeer('b', new TextEncoder().encode('again'))
	assert.equal(new TextDecoder().decode(await control.b.decryptFromPeer('a', ok.kind, ok.body)), 'again', 'the unmutated record decrypts (control)')
})

// ---- HB-800 addendum 3 -------------------------------------------------------

test('HB-800 add. 3: an open entry whose remote identity disagrees with the trusted pin is refused at load', async () => {
	const { a, b, storeB } = await establishedPair()
	await mutateRecord(storeB, (record) => {
		const open = entriesOf(record).find((e) => e.indexInfo.closed === -1)
		assert.ok(open, 'an open entry exists')
		open.indexInfo.remoteIdentityKey = flipB64(open.indexInfo.remoteIdentityKey)
	})
	const c = await a.encryptForPeer('b', new TextEncoder().encode('again'))
	await assert.rejects(() => b.decryptFromPeer('a', c.kind, c.body), hasCode('signal/corrupt-session'))

	const control = await establishedPair()
	const ok = await control.a.encryptForPeer('b', new TextEncoder().encode('again'))
	assert.equal(new TextDecoder().decode(await control.b.decryptFromPeer('a', ok.kind, ok.body)), 'again', 'a pin-matching identity decrypts (control)')
})

test('HB-800 add. 3: a closed entry keeps its historical identity (control)', async () => {
	const { a, b, storeB } = await establishedPair()
	await mutateRecord(storeB, (record) => {
		const closed = entriesOf(record).find((e) => e.indexInfo.closed !== -1)
		assert.ok(closed, 'a closed entry exists')
		closed.indexInfo.remoteIdentityKey = flipB64(closed.indexInfo.remoteIdentityKey)
	})
	const c = await a.encryptForPeer('b', new TextEncoder().encode('again'))
	assert.equal(new TextDecoder().decode(await b.decryptFromPeer('a', c.kind, c.body)), 'again', 'a closed entry is history, not a live claim')
})

// ---- HB-657 addendum 6 / HB-896 addendum 1 -----------------------------------

const chanIq = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const makeNewsletter = (content) => {
	const bus = new TypedBus()
	const svc = new NewsletterService({ query: async () => chanIq(content), sendNode: async () => {} }, bus)
	return { svc, bus }
}

test('HB-657 add. 6: fetched refs are clean-identifier bound, identity-required, deduped and view-counted honestly', async () => {
	const { svc, bus } = makeNewsletter([
		{
			tag: 'message_updates',
			attrs: {},
			content: [
				node('message', {}),
				node('message', { server_id: ' ', id: 'A B', type: 'bogus-type' }),
				node('message', { server_id: '100', id: 'ABC', type: 'text' }),
				node('message', { server_id: '100', id: 'ABC', type: 'text' }),
				node('message', { server_id: '10\u0007', id: 'X', type: '\u0001' }),
				node('message', { type: 'text' })
			]
		}
	])
	const events = []
	bus.on('newsletter.view', (e) => events.push(e.count))
	const refs = await svc.fetchMessages(CHANNEL, 10)
	assert.deepEqual(refs, [
		{ serverId: '100', id: 'ABC', type: 'text' },
		{ id: 'X' }
	])
	assert.deepEqual(events, [2], 'the view count counts only surviving refs')
})

test('HB-657 add. 6: a clean ref list stands (control)', async () => {
	const { svc, bus } = makeNewsletter([{ tag: 'message_updates', attrs: {}, content: [node('message', { server_id: '100', id: 'ABC', type: 'text' })] }])
	const events = []
	bus.on('newsletter.view', (e) => events.push(e.count))
	assert.deepEqual(await svc.fetchMessages(CHANNEL, 10), [{ serverId: '100', id: 'ABC', type: 'text' }])
	assert.deepEqual(events, [1])
})

test('HB-896 add. 1: insight metric names are clean-identifier bound', () => {
	const doc = (entries) => entries.map(([metric, value]) => ({ metric, value }))
	for (const metric of [' ', 'a\u0007b', 'bad metric!']) {
		assert.equal(codeOf(() => parseNewsletterInsights(doc([[metric, 1]]))), 'service/invalid-response', JSON.stringify(metric))
	}
	assert.deepEqual(parseNewsletterInsights(doc([['views', 10]])), [{ metric: 'views', value: 10 }], 'control')
	assert.deepEqual(parseNewsletterInsights(doc([['views', 5], ['views', 6]])), [{ metric: 'views', value: 5 }], 'first copy wins (control)')
})

// ---- HB-1019 addendum 2 ------------------------------------------------------

test('HB-1019 add. 2: a channel-status timestamp is decimal epoch seconds within the wire bound', () => {
	const statusNode = (t) => {
		const built = buildChannelStatusPublishNode({ jid: CHANNEL, id: 'S1', content: { text: 'status text' } })
		return { ...built, attrs: { ...built.attrs, from: CHANNEL, t } }
	}
	const parsed = (t) => parseChannelStatusNode(statusNode(t))
	assert.equal(parsed('1700000000').messageTimestamp, 1700000000000, 'control')
	for (const t of ['99999999999999999999999', '1e308', '0x10', '1700000000.5', '-5', '4102444801']) {
		assert.equal(parsed(t).messageTimestamp, undefined, `t=${t} omits the timestamp`)
	}
})

// ---- HB-899 addendum 7 -------------------------------------------------------

test('HB-899 add. 7: registration is flag-owned, dispose silences, and a throwing release is structured', async () => {
	const built = buildChannelStatusPublishNode({ jid: CHANNEL, id: 'S1', content: { text: 'status text' } })
	const stanza = { ...built, attrs: { ...built.attrs, from: CHANNEL, t: '1700000000' } }
	const makeReceiver = (onNode) => {
		const bus = new TypedBus()
		const seen = []
		bus.on('newsletter.channel-status', (e) => seen.push(e.status.id))
		const receiver = new ChannelStatusReceiver({ onNode, sendNode: async () => {}, creds: () => ({ me: { id: SELF } }) }, bus)
		return { receiver, seen }
	}

	{
		let subs = 0
		let handler
		const { receiver, seen } = makeReceiver((tag, fn) => {
			subs += 1
			handler = fn
			return undefined
		})
		receiver.start()
		receiver.start()
		assert.equal(subs, 1, 'a port answering undefined registers once')
		handler(stanza)
		assert.deepEqual(seen, ['S1'])
		receiver.dispose()
		handler(stanza)
		assert.deepEqual(seen, ['S1'], 'dispose silences a handle-less subscription')
		receiver.start()
		assert.equal(subs, 2, 'start after dispose re-registers')
		handler(stanza)
		assert.deepEqual(seen, ['S1', 'S1'])
		receiver.dispose()
	}

	{
		let subs = 0
		const { receiver } = makeReceiver(() => {
			subs += 1
			return 42
		})
		receiver.start()
		receiver.start()
		assert.equal(subs, 1, 'a non-function return is not a handle')
		receiver.dispose()
		receiver.dispose()
	}

	{
		let subs = 0
		const { receiver } = makeReceiver(() => {
			subs += 1
			return () => {
				throw new Error('unsub boom')
			}
		})
		receiver.start()
		assert.equal(codeOf(() => receiver.dispose()), 'newsletter-status/unsubscribe-failed')
		receiver.dispose()
		receiver.start()
		assert.equal(subs, 2, 'a throwing release does not wedge re-registration')
		assert.equal(codeOf(() => receiver.dispose()), 'newsletter-status/unsubscribe-failed')
	}

	{
		let subs = 0
		let unsubs = 0
		const { receiver } = makeReceiver(() => {
			subs += 1
			return () => {
				unsubs += 1
			}
		})
		receiver.start()
		receiver.start()
		receiver.dispose()
		assert.deepEqual({ subs, unsubs }, { subs: 1, unsubs: 1 }, 'control')
	}
})

// ---- HB-877 addendum 10 ------------------------------------------------------

test('HB-877 add. 10: stream bytes beyond the stated segment or total fail the download instead of completing it', async () => {
	const plain = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
	const digest = new Uint8Array(createHash('sha256').update(plain).digest())
	const streamOf = (chunks, failAfter) => {
		let i = 0
		return new ReadableStream({
			pull(controller) {
				if (i < chunks.length) {
					controller.enqueue(chunks[i])
					i += 1
				} else if (failAfter) {
					controller.error(new Error('reset'))
				} else {
					controller.close()
				}
			}
		})
	}
	const resp = ({ status = 200, headers = {}, chunks = [], failAfter = false }) => ({
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (n) => headers[n.toLowerCase()] ?? null },
		body: streamOf(chunks, failAfter),
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0)
	})
	const run = async (secondChunks) => {
		const calls = []
		const fetchFn = async (url, init) => {
			calls.push(init.headers?.Range ?? null)
			if (calls.length === 1) return resp({ headers: { 'content-length': '10' }, chunks: [plain.subarray(0, 4)], failAfter: true })
			if (calls.length === 2) return resp({ status: 206, headers: { 'content-range': 'bytes 4-9/10', 'content-length': '6' }, chunks: secondChunks, failAfter: true })
			return resp({ status: 416 })
		}
		const svc = new MediaService(
			{
				query: async () => {
					throw new Error('no iq expected')
				}
			},
			undefined,
			{ fetch: fetchFn }
		)
		try {
			const data = await svc.downloadMedia({ url: 'https://mmg.whatsapp.net/v/x', mediaType: 'image', fileSha256: digest, fileEncSha256: digest })
			return { result: 'RESOLVED', len: data.length, calls }
		} catch (e) {
			return { result: 'THREW', code: e.code, calls }
		}
	}

	const over = await run([new Uint8Array(10).fill(9)])
	assert.equal(over.result, 'THREW', 'ten streamed bytes against a six-byte segment claim fail')
	assert.equal(over.code, 'service/download-failed')
	assert.ok(!over.calls.some((r) => typeof r === 'string' && r.includes('bytes=14-')), 'no resume was attempted from the overshoot')

	const exact = await run([plain.subarray(4, 10)])
	assert.equal(exact.result, 'RESOLVED', 'a segment-sized stream resumes and completes (control)')
	assert.equal(exact.len, 10)
})
