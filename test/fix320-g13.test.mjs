// fix320-g13.test.mjs — batch 3.0.20 group G13 (HB-974 addenda 4-23)
// regressions: numeric/status domains looser than their consumers —
// descriptor guards that let encoder-invalid media through after the
// upload, fractional values truncated silently, timestamps and counts
// outside their written domains stored verbatim, and fabricated
// success statuses. Fully offline against stubs and in-memory stores.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { isValidPairingRef } from '../dist/esm/kernel/session/pairing-code.js'
import { convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildStickerReaction } from '../dist/esm/services/relay-extras.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'
import { SingleFileKeyValueStore } from '../dist/esm/store/auth-state.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'
const CHANNEL = '120363999999999999@newsletter'
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err && typeof err === 'object' ? err.code : undefined
	}
	return undefined
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

const minimalWebp = () => {
	const vp8l = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	vp8l[0] = 0x2f
	new DataView(vp8l.buffer).setUint32(1, 511 | (511 << 14), true)
	const chunk = new Uint8Array(8 + vp8l.length + (vp8l.length % 2))
	chunk.set([0x56, 0x50, 0x38, 0x4c], 0)
	new DataView(chunk.buffer).setUint32(4, vp8l.length, true)
	chunk.set(vp8l, 8)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

// HB-957 addendum 2 fixture amendment: descriptor hashes
// are the SHA-256 of the bytes handed to the port.
// HB-1018 addendum 86 fixture amendment: the descriptor
// carries a mediaKey, as the encoder refuses media with
// neither a mediaKey nor the plaintext hash pair.
const goodDescriptor = (bytes) => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	mediaKey: new Uint8Array(32).fill(7),
	directPath: '/v/x',
	width: 512,
	height: 512
})

// HB-1041 addendum 2 fixture amendment: sound-sticker
// audio is probed as a complete Ogg/Opus stream and a
// caller-claimed duration may not exceed the probed one,
// so the fixture audio is a real stream (20 x 60 ms
// code-0 packets, a probed duration of 2 s) instead of
// garbage bytes.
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

// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const goodUpload = (bytes, mediaType = 'sticker') => ({
	url: 'https://mmg.whatsapp.net/v/x',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(9), mediaType, bytes),
	mediaKey: new Uint8Array(32).fill(9),
	mediaKeyTimestamp: 1700000000
})

// ---- HB-974 addendum 4 --------------------------------------------------------

test('HB-974 add. 4: a photo-reaction descriptor the encoder refuses on context grounds is never cached', async () => {
	const patches = [
		['spoiler true', { spoiler: true }],
		['empty mention', { mentions: [''] }],
		['forwardedNewsletter present', { forwardedNewsletter: { newsletterJid: CHANNEL, newsletterName: 'Kanal' } }],
		['malformed quoted', { quoted: { id: '', chat: PEER, sender: PEER } }]
	]
	for (const [name, patch] of patches) {
		let uploads = 0
		let sends = 0
		const reactions = new PhotoReactions({
			upload: async (bytes) => {
				uploads += 1
				return { ...goodDescriptor(bytes), ...patch }
			},
			send: async (_chat, content) => {
				sends += 1
				buildMessageProto(content)
			}
		})
		await assert.rejects(
			() => reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, minimalWebp()),
			hasCode('runtime/photo-reaction-invalid-upload'),
			name
		)
		assert.equal(sends, 0, name)
		assert.equal(reactions.cachedUploads, 0, name)
		await assert.rejects(
			() => reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, minimalWebp()),
			hasCode('runtime/photo-reaction-invalid-upload'),
			name
		)
		assert.equal(uploads, 2, `${name}: the retry uploads again instead of reusing a poisoned entry`)
		reactions.dispose()
	}

	// HB-975 addendum 87 recorded the group-status wire, so a
	// groupStatus descriptor is no longer encoder-refused: it
	// encodes, sends and caches like any valid descriptor (the
	// send layer still refuses it for non-group targets).
	{
		let gsUploads = 0
		const gsReactions = new PhotoReactions({
			upload: async (bytes) => {
				gsUploads += 1
				return { ...goodDescriptor(bytes), groupStatus: true }
			},
			send: async (_chat, content) => {
				buildMessageProto(content)
			}
		})
		assert.equal(await gsReactions.sendStickerReaction({ chat: PEER, id: 'M1' }, minimalWebp()), 1)
		assert.equal(gsUploads, 1)
		gsReactions.dispose()
	}

	// Control: a descriptor with a valid mention encodes, sends and caches once.
	let uploads = 0
	const reactions = new PhotoReactions({
		upload: async (bytes) => {
			uploads += 1
			return { ...goodDescriptor(bytes), mentions: ['628333@s.whatsapp.net'] }
		},
		send: async (_chat, content) => {
			buildMessageProto(content)
		}
	})
	assert.equal(await reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, minimalWebp()), 1)
	assert.equal(await reactions.sendStickerReaction({ chat: PEER, id: 'M1' }, minimalWebp()), 1)
	assert.equal(uploads, 1)
	assert.equal(reactions.cachedUploads, 1)
	reactions.dispose()
})

// ---- HB-974 addendum 5 --------------------------------------------------------

test('HB-974 add. 5: sticker/sound descriptor guards take the encoder 32-byte and count shapes', async () => {
	const webp = minimalWebp()
	const badStickerUploads = [
		['fileSha256 1B', (bytes) => ({ ...goodUpload(bytes), fileSha256: new Uint8Array(1) })],
		['mediaKey 16B', (bytes) => ({ ...goodUpload(bytes), mediaKey: new Uint8Array(16) })],
		['mediaKeyTimestamp -1.5', (bytes) => ({ ...goodUpload(bytes), mediaKeyTimestamp: -1.5 })]
	]
	for (const [name, makeDescriptor] of badStickerUploads) {
		await assert.rejects(() => buildSticker(async (bytes) => makeDescriptor(bytes), webp), hasCode('service/invalid-request'), name)
	}

	const audio = oggAudio()
	await assert.rejects(
		() => buildSoundSticker(async (bytes) => ({ ...goodUpload(bytes), fileEncSha256: new Uint8Array(3) }), webp, audio),
		hasCode('service/invalid-request'),
		'sound fileEncSha256 3B'
	)

	// Controls: complete descriptors build on both surfaces.
	const built = await buildSticker(async (bytes) => goodUpload(bytes), webp)
	assert.ok(built.protoBytes.length > 0)
	const builtSound = await buildSoundSticker(async (bytes, mediaType) => goodUpload(bytes, mediaType), webp, audio)
	assert.ok(builtSound.protoBytes.length > 0)
})

// ---- HB-974 addendum 6 --------------------------------------------------------

test('HB-974 add. 6: sticker/sound options take the encoder domains before any upload', async () => {
	const webp = minimalWebp()
	const audio = oggAudio()

	let uploads = 0
	const countingUpload = async (bytes, mediaType) => {
		uploads += 1
		return goodUpload(bytes, mediaType)
	}
	await assert.rejects(() => buildSticker(countingUpload, webp, { mentions: [''] }), hasCode('service/invalid-request'))
	assert.equal(uploads, 0, 'empty sticker mention refused before upload')
	await assert.rejects(() => buildSoundSticker(countingUpload, webp, audio, { mentions: [' '] }), hasCode('service/invalid-request'))
	assert.equal(uploads, 0, 'whitespace sound mention refused before upload')
	await assert.rejects(() => buildSoundSticker(countingUpload, webp, audio, { seconds: 1e308 }), hasCode('service/invalid-request'))
	assert.equal(uploads, 0, 'seconds past the safe-integer bound refused before upload')

	// A Proxy whose length flips from 2 to 300 cannot pass the 256 cap.
	let lengthReads = 0
	const flipping = new Proxy(['628333@s.whatsapp.net', '628444@s.whatsapp.net'], {
		get(target, prop, receiver) {
			if (prop === 'length') {
				lengthReads += 1
				return lengthReads === 1 ? 2 : 300
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(() => buildSoundSticker(countingUpload, webp, audio, { mentions: flipping }), hasCode('service/invalid-request'))
	assert.equal(uploads, 0, 'flipping mentions length refused before upload')

	// Control: valid options build.
	const built = await buildSoundSticker(countingUpload, webp, audio, { seconds: 2, mentions: ['628333@s.whatsapp.net'] })
	assert.ok(built.protoBytes.length > 0)
})

// ---- HB-974 addendum 12 -------------------------------------------------------

test('HB-974 add. 12: fractional sound-sticker seconds/maxSeconds are refused, not truncated', async () => {
	const webp = minimalWebp()
	const audio = oggAudio()
	let uploads = 0
	const countingUpload = async (bytes, mediaType) => {
		uploads += 1
		return goodUpload(bytes, mediaType)
	}
	await assert.rejects(() => buildSoundSticker(countingUpload, webp, audio, { seconds: 1.9 }), hasCode('service/invalid-request'))
	await assert.rejects(
		() => buildSoundSticker(countingUpload, webp, audio, { seconds: 0.5, maxSeconds: 0.9 }),
		hasCode('service/invalid-request')
	)
	assert.equal(uploads, 0)
	const built = await buildSoundSticker(countingUpload, webp, audio, { seconds: 2, maxSeconds: 5 })
	assert.equal(built.audio.seconds, 2)
})

// ---- HB-974 addendum 7 --------------------------------------------------------

// HB-795 add. 43 / HB-625 add. 22 (3.0.22): normalization proves
// pair consistency, so fixtures carry genuine X25519 pairs.
const fixturePair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
	const priv = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)
	return { public: new Uint8Array(pub), private: new Uint8Array(priv) }
}
const rawCreds = (patch = {}) => ({
	identityKey: fixturePair(),
	noiseKey: fixturePair(),
	registrationId: 4242,
	...patch
})

test('HB-974 add. 7: store numeric domains refuse immortal TTLs, astronomical timestamps and unbounded attempts', async () => {
	assert.equal(codeOf(() => new BoundedMap({ maxEntries: 4, ttlMs: Number.MAX_VALUE })), 'config/invalid-ttl')
	// A finite clock at the float ceiling plus a TTL must not overflow into immortality.
	const ceiling = new BoundedMap({ maxEntries: 4, ttlMs: 1000, now: () => Number.MAX_VALUE })
	ceiling.set('k', 1)
	assert.equal(ceiling.has('k'), false, 'an overflowing expiry is already expired, never immortal')
	// Control: an ordinary TTL still expires on schedule.
	let now = 1000
	const ordinary = new BoundedMap({ maxEntries: 4, ttlMs: 1000, now: () => now })
	ordinary.set('k', 1)
	now = 2500
	assert.equal(ordinary.has('k'), false)

	assert.equal(codeOf(() => normalizeCredentials(rawCreds({ pairingCodeGeneratedAt: 1e308 }))), 'session/bad-credentials')
	// fix1533 (batch 3.0.31): a lone generatedAt is a partial
	// provisional subset — the accepted shape carries the full
	// coherent marker set.
	assert.equal(normalizeCredentials(rawCreds({ pairingCode: 'ABCD1234', pairingEphemeralKeyPair: fixturePair(), pairingCodeRef: Buffer.from('ref-test-01', 'utf8'), pairingCodeGeneratedAt: 1700000000000 })).pairingCodeGeneratedAt, 1700000000000)

	const store = makeStatusStore()
	const saved = store.saveStatus({ id: 'S1', author: PEER, timestamp: 1e308, content: { text: 'x' } })
	assert.equal(saved.timestamp, 0, 'an astronomical status timestamp sanitises to 0')
	const savedNegative = store.saveStatus({ id: 'S2', author: PEER, timestamp: -1e308, content: { text: 'x' } })
	assert.equal(savedNegative.timestamp, 0)

	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		() => credsStore.savePairingWindow({ attempts: Number.MAX_SAFE_INTEGER, windowStartedAt: 1700000000000 }),
		hasCode('session/bad-pairing-window')
	)
	await credsStore.savePairingWindow({ attempts: 3, windowStartedAt: 1700000000000 })
	assert.deepEqual(await credsStore.loadPairingWindow(), { attempts: 3, windowStartedAt: 1700000000000 })
})

// ---- HB-974 addendum 8 --------------------------------------------------------

const plainProto = buildOutgoing({ text: 'hello' }).protoBytes
const encNode = () => ({ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([1, 2, 3]) })

const makeMessages = ({ signalOver = {}, storeOver = {}, options = {} } = {}) => {
	const bus = new TypedBus()
	const handlers = {}
	const sent = []
	const calls = { bundle: [], reset: [] }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async (peerId, bundle) => {
			calls.bundle.push({ peerId, registrationId: bundle.registrationId })
		},
		decryptFromPeer: async () => plainProto,
		decryptFromGroup: async () => plainProto,
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => {
			calls.reset.push(peerId)
		},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 7, keyPair: { publicKey: new Uint8Array(32).fill(2) }, signature: new Uint8Array(64).fill(3) },
			preKeys: [{ keyId: 9, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(5) }),
		registrationId: async () => 42,
		peerSessionInfo: async () => undefined,
		...signalOver
	}
	const store = {
		upsert: async () => {},
		get: async () => undefined,
		getInbound: async () => undefined,
		...storeOver
	}
	const port = {
		onNode: (tag, fn) => {
			handlers[tag] = fn
			return () => {}
		},
		creds: () => ({ me: { id: SELF } }),
		sendNode: async (node) => {
			sent.push(node)
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		signal
	}
	const svc = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store, ...options })
	svc.start()
	return { svc, bus, handlers, sent, calls }
}

const bundleChildren = (regBytes) => [
	{ tag: 'registration', attrs: {}, content: regBytes },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(1) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: new Uint8Array([7]) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(2) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(3) }
				]
			}
		]
	}
]

test('HB-974 add. 8: registration ids take the shared 1..16383 domain at builder, bundle parser and session info', async () => {
	for (const reg of [0, 20000, 4294967295]) {
		const env = makeMessages({
			signalOver: {
				decryptFromPeer: async () => {
					throw new SignalError('no-session', 'gone')
				},
				registrationId: async () => reg
			}
		})
		env.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'M1' }, content: [encNode()] })
		await settle()
		const receipt = env.sent.find((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
		assert.equal(receipt, undefined, `reg ${reg}: recovery aborts instead of stamping an out-of-domain registration`)
		await env.svc.dispose()
	}

	// Control: an in-domain id stamps its 4 bytes.
	const control = makeMessages({
		signalOver: {
			decryptFromPeer: async () => {
				throw new SignalError('no-session', 'gone')
			},
			registrationId: async () => 42
		}
	})
	control.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'M1' }, content: [encNode()] })
	await settle()
	const controlReceipt = control.sent.find((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
	const controlReg = controlReceipt.content?.find((child) => child.tag === 'registration')
	assert.deepEqual([...controlReg.content], [0, 0, 0, 42])
	await control.svc.dispose()

	// A bundle carrying registration 0 is not injected.
	const bundleEnv = makeMessages()
	bundleEnv.handlers['receipt']({
		tag: 'receipt',
		attrs: { type: 'retry', from: PEER, id: 'MX' },
		content: bundleChildren(new Uint8Array([0]))
	})
	await settle()
	assert.equal(bundleEnv.calls.bundle.length, 0, 'a registration-0 bundle injects nothing')
	await bundleEnv.svc.dispose()

	// A stored session reporting an out-of-domain registration id is no evidence: no reset.
	const storedRec = { id: 'MX', chatId: PEER, from: SELF, fromMe: true, content: { text: 'hi' }, timestamp: 1 }
	const infoEnv = makeMessages({
		signalOver: { peerSessionInfo: async () => ({ registrationId: 999999999, baseKey: 'abc' }) },
		storeOver: { get: async () => storedRec }
	})
	infoEnv.handlers['receipt']({
		tag: 'receipt',
		attrs: { type: 'retry', from: PEER, id: 'MX' },
		content: [{ tag: 'registration', attrs: {}, content: new Uint8Array([42]) }]
	})
	await settle()
	assert.equal(infoEnv.calls.reset.length, 0, 'an out-of-domain peer registration id resets nothing')
	await infoEnv.svc.dispose()
})

// ---- HB-974 addendum 9 --------------------------------------------------------

test('HB-974 add. 9: event locations and windows take the location/time domains', () => {
	assert.equal(
		codeOf(() =>
			buildMessageProto({ event: { name: 'Meet', startTime: 2000, endTime: 1000, location: { latitude: 999, longitude: -999 } } })
		),
		'content/invalid-location'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ event: { name: 'Meet', startTime: 2000, endTime: 1000 } })),
		'content/invalid-event'
	)
	// Control: a valid event encodes and parses back whole.
	const bytes = buildMessageProto({
		event: { name: 'Meet', startTime: 1000, endTime: 2000, location: { latitude: -6.2, longitude: 106.8, name: 'Jakarta' } }
	})
	const parsed = parseMessageProto(bytes)
	assert.equal(parsed.content.event.location.latitude, -6.2)
	assert.equal(parsed.content.event.endTime, 2000)
	// The plain location control keeps its own refusal.
	assert.equal(codeOf(() => buildMessageProto({ location: { latitude: 999, longitude: 0 } })), 'content/invalid-location')
})

// ---- HB-974 addenda 10 + 16 ---------------------------------------------------

const zeroPoint = () => {
	const key = new Uint8Array(33)
	key[0] = 0x05
	return key
}
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

test('HB-974 add. 10: a group distribution with an all-zero signing key is refused, state unpoisoned', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const distribution = new TextEncoder().encode(
		JSON.stringify({ v: 1, keyId: 1, iteration: 0, chainKey: b64(new Uint8Array(32).fill(4)), signingPublicKey: b64(zeroPoint()) })
	)
	await assert.rejects(() => provider.processGroupDistribution(GROUP, '628222.1', distribution), hasCode('signal/invalid-distribution'))

	// Control: a real group session distribution processes.
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const session = await sender.createGroupSession(GROUP)
	await provider.processGroupDistribution(GROUP, '628222.1', session.distributionMessage)
})

test('HB-974 add. 16: all-zero one-time/signed bundle keys and store saves are refused', async () => {
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await sender.ownPreKeyBundle({ oneTimeCount: 1 })
	const base = {
		registrationId: await sender.registrationId(),
		identityKey: (await sender.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
	await assert.rejects(
		() => receiver.processPeerBundle('628222', { ...base, signedPreKey: { ...base.signedPreKey, publicKey: zeroPoint() } }),
		hasCode('signal/invalid-bundle')
	)
	await assert.rejects(
		() => receiver.processPeerBundle('628222', { ...base, oneTimePreKey: { ...base.oneTimePreKey, publicKey: zeroPoint() } }),
		hasCode('signal/invalid-bundle')
	)
	// Control: the honest bundle establishes a session.
	await receiver.processPeerBundle('628222', base)
	const encrypted = await receiver.encryptForPeer('628222', new TextEncoder().encode('hello'))
	assert.ok(encrypted.body.length > 0)

	const store = new InMemorySignalStore()
	await assert.rejects(() => store.savePeerIdentity('628222.1', zeroPoint()), hasCode('signal/invalid-record'))
	await assert.rejects(
		() =>
			store.saveSenderKeyState('628222.1:group:1', {
				keyId: 1,
				iteration: 0,
				chainKey: new Uint8Array(32).fill(3),
				signingPublicKey: zeroPoint(),
				skippedMessageKeys: []
			}),
		hasCode('signal/invalid-record')
	)
	// Controls: a non-zero point saves; a 32-byte key still refuses on shape.
	const goodPoint = new Uint8Array(33).fill(5)
	await store.savePeerIdentity('628222.1', goodPoint)
	await assert.rejects(() => store.savePeerIdentity('628222.1', new Uint8Array(32).fill(5)), hasCode('signal/invalid-record'))
})

// ---- HB-974 addendum 11 -------------------------------------------------------

const iqNode = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}
	return built
}
const iqResult = (content) => iqNode('iq', { type: 'result' }, content)

class FakeIqPort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}
		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}
		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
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

const mexResponder = (payload) => (queryNode) =>
	iqResult([iqNode('result', {}, JSON.stringify({ data: payload }))])
const variablesOf = (port, index = 0) => JSON.parse(new TextDecoder().decode(port.queries[index].content[0].content)).variables

test('HB-974 add. 11: newsletter metric ids and descriptions take their domains', async () => {
	const port = new FakeIqPort()
	port.responder = mexResponder({ xwa2_newsletter_insights: [{ metric_id: '7', value: 42 }] })
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, [-5]), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, [1.9]), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'out-of-domain metric ids never reach the wire')
	const insights = await newsletter.fetchInsights(CHANNEL, [7])
	assert.deepEqual(variablesOf(port), { newsletter_id: CHANNEL, metric_ids: ['7'] })
	assert.deepEqual(insights, [{ metric: '7', value: 42 }])

	const descPort = new FakeIqPort()
	descPort.responder = mexResponder({ xwa2_newsletter_update: { id: CHANNEL } })
	const descNewsletter = new NewsletterService(descPort)
	await assert.rejects(() => descNewsletter.updateNewsletterDescription(CHANNEL, 42), hasCode('service/invalid-request'))
	await assert.rejects(
		() => descNewsletter.updateNewsletterDescription(CHANNEL, { toJSON: () => 'hacked' }),
		hasCode('service/invalid-request')
	)
	assert.equal(descPort.queries.length, 0, 'a non-string description never reaches the wire')
	await descNewsletter.updateNewsletterDescription(CHANNEL, 'Deskripsi sah')
	assert.equal(descPort.queries.length, 1)
})

// ---- HB-974 addendum 13 -------------------------------------------------------

test('HB-974 add. 13: residual store numeric domains are capped (map cap, fractional TTL, lock timeout, migration version)', async () => {
	assert.equal(codeOf(() => new BoundedMap({ maxEntries: Number.MAX_SAFE_INTEGER })), 'config/invalid-max-entries')
	assert.equal(codeOf(() => new BoundedMap({ maxEntries: 4, ttlMs: 0.5 })), 'config/invalid-ttl')
	assert.ok(new BoundedMap({ maxEntries: 1000, ttlMs: 1000 }))

	const dir = await mkdtemp(join(tmpdir(), 'fix320-g13-'))
	const file = join(dir, 'auth.json')
	assert.equal(codeOf(() => new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 1e15 })), 'config/invalid-file-lock-timeout')
	assert.equal(codeOf(() => new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 0.5 })), 'config/invalid-file-lock-timeout')
	assert.ok(new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 200 }))

	const fixtureCreds = await readFile(new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url))
	const legacyDir = await mkdtemp(join(tmpdir(), 'fix320-g13-legacy-'))
	await writeFile(join(legacyDir, 'creds.json'), fixtureCreds)
	await writeFile(join(legacyDir, 'app-state-sync-version-critical_block.json'), '{"version":9007199254740993}')
	const converted = await convertLegacyAuthState(legacyDir)
	assert.equal(converted.appStateSyncVersions.length, 0, 'an out-of-domain version does not move, rounded or otherwise')
	const goodDir = await mkdtemp(join(tmpdir(), 'fix320-g13-legacy-good-'))
	await writeFile(join(goodDir, 'creds.json'), fixtureCreds)
	// HB-975 addendum 75 (batch 3.0.26): the version record
	// crosses only inside the creds domain — hash and MAC
	// map included — so the in-domain control carries them.
	await writeFile(
		join(goodDir, 'app-state-sync-version-critical_block.json'),
		JSON.stringify({
			version: 7,
			hash: Buffer.alloc(128, 3).toString('base64'),
			indexValueMap: { [Buffer.alloc(32, 4).toString('base64')]: Buffer.alloc(32, 5).toString('base64') }
		})
	)
	const convertedGood = await convertLegacyAuthState(goodDir)
	assert.equal(convertedGood.appStateSyncVersions[0]?.version, 7)
})

// ---- HB-974 addendum 14 -------------------------------------------------------

test('HB-974 add. 14: an out-of-domain clock never reaches receipt t or stored timestamps', async () => {
	const failingDecrypt = {
		decryptFromPeer: async () => {
			throw new SignalError('no-session', 'gone')
		}
	}
	for (const badNow of [-5000, 1e20]) {
		const env = makeMessages({ signalOver: failingDecrypt, options: { now: () => badNow } })
		env.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'M1' }, content: [encNode()] })
		await settle()
		const receipt = env.sent.find((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
		assert.ok(receipt, 'a retry receipt still goes out')
		const retryNode = receipt.content?.find((child) => child.tag === 'retry')
		const t = Number(retryNode.attrs.t)
		assert.ok(Number.isSafeInteger(t) && t > 0 && t <= 4102444800, `t=${retryNode.attrs.t} is a plausible epoch second`)
		await env.svc.dispose()
	}

	// Control: a sane injected clock stamps verbatim.
	const env = makeMessages({ signalOver: failingDecrypt, options: { now: () => 1700000000000 } })
	env.handlers['message']({ tag: 'message', attrs: { from: PEER, id: 'M1' }, content: [encNode()] })
	await settle()
	const receipt = env.sent.find((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
	const retryNode = receipt.content?.find((child) => child.tag === 'retry')
	assert.equal(retryNode.attrs.t, '1700000000')
	await env.svc.dispose()
})

// ---- HB-974 addendum 15 -------------------------------------------------------

test('HB-974 add. 15: the vote clock is snapshotted and validated before the port runs', async () => {
	let portCalls = 0
	const port = async () => {
		portCalls += 1
		return { acknowledged: true }
	}
	const input = { serverId: 'S1', options: ['A'] }

	const negative = new NewsletterVotePoll(port, { now: () => -5000 })
	await assert.rejects(() => negative.vote(CHANNEL, input), hasCode('runtime/newsletter-vote-clock-failed'))
	const nan = new NewsletterVotePoll(port, { now: () => Number.NaN })
	await assert.rejects(() => nan.vote(CHANNEL, input), hasCode('runtime/newsletter-vote-clock-failed'))
	const throwing = new NewsletterVotePoll(port, {
		now: () => {
			throw new Error('clock boom')
		}
	})
	await assert.rejects(() => throwing.vote(CHANNEL, input), hasCode('runtime/newsletter-vote-clock-failed'))
	assert.equal(portCalls, 0, 'no vote is cast behind a broken clock, so no retry can double-vote')

	const sane = new NewsletterVotePoll(port, { now: () => 1700000000000 })
	const receipt = await sane.vote(CHANNEL, input)
	assert.equal(receipt.sentAt, 1700000000000)
	assert.equal(portCalls, 1)
})

// ---- HB-974 addendum 17 -------------------------------------------------------

test('HB-974 add. 17: a present-but-malformed participant error never fabricates a 200 outcome', async () => {
	const port = new FakeIqPort()
	port.responder = () =>
		iqResult([
			iqNode('add', {}, [
				iqNode('participant', { jid: '628222@s.whatsapp.net', error: '' }),
				iqNode('participant', { jid: '628333@s.whatsapp.net', error: ' 403 ' }),
				iqNode('participant', { jid: '628444@s.whatsapp.net', error: 'bogus!' }),
				iqNode('participant', { jid: '628555@s.whatsapp.net', error: 'x'.repeat(5000) }),
				iqNode('participant', { jid: '628666@s.whatsapp.net' }),
				iqNode('participant', { jid: '628777@s.whatsapp.net', error: '403' })
			])
		])
	const bus = new TypedBus()
	const applied = []
	bus.on('group-participants.update', (event) => applied.push(event))
	const groups = new GroupsService(port, bus)
	const outcomes = await groups.participantsUpdate(
		'12345@g.us',
		['628222@s.whatsapp.net', '628333@s.whatsapp.net', '628444@s.whatsapp.net', '628555@s.whatsapp.net', '628666@s.whatsapp.net', '628777@s.whatsapp.net'],
		'add'
	)
	// HB-852 add. 3: the malformed-status participants earn an
	// explicit 'missing' outcome instead of vanishing — still
	// never a fabricated '200'.
	assert.deepEqual(outcomes, [
		{ jid: '628666@s.whatsapp.net', status: '200' },
		{ jid: '628777@s.whatsapp.net', status: '403' },
		{ jid: '628222@s.whatsapp.net', status: 'missing' },
		{ jid: '628333@s.whatsapp.net', status: 'missing' },
		{ jid: '628444@s.whatsapp.net', status: 'missing' },
		{ jid: '628555@s.whatsapp.net', status: 'missing' }
	])
	assert.equal(applied.length, 1)
	assert.deepEqual(applied[0].participants, ['628666@s.whatsapp.net'], 'only the truly applied participant is emitted')
})

// ---- HB-974 addendum 18 -------------------------------------------------------

const mediaPort = () => ({
	queries: 0,
	async query() {
		this.queries += 1
		return iqNode('iq', { type: 'result' }, [
			iqNode('media_conn', { auth: 'auth-token', ttl: '3600' }, [iqNode('host', { hostname: 'mmg.whatsapp.net' })])
		])
	}
})

test('HB-974 add. 18: media outcomes and inspected file lengths take their domains', async () => {
	const blob = new TextEncoder().encode('hello')
	const blobHash = new Uint8Array(createHash('sha256').update(blob).digest())
	const plainReq = { url: 'https://mmg.whatsapp.net/v/a', mediaType: 'image', fileSha256: blobHash, fileEncSha256: blobHash }
	const plainResp = (extra = {}) => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
		...extra
	})
	const download = (fetchFn) => new MediaService(mediaPort(), undefined, { fetch: fetchFn }).downloadMedia(plainReq)

	await assert.rejects(() => download(async () => plainResp({ ok: 'yes', status: '200' })), hasCode('service/download-failed'))
	await assert.rejects(() => download(async () => plainResp({ ok: true, status: 404 })), hasCode('service/download-failed'))
	await assert.rejects(() => download(async () => plainResp({ ok: false, status: 200 })), hasCode('service/download-failed'))
	const downloaded = await download(async () => plainResp())
	assert.equal(new TextDecoder().decode(downloaded), 'hello')

	const jsonResp = (obj, extra = {}) => {
		const body = new TextEncoder().encode(JSON.stringify(obj))
		return {
			ok: true,
			status: 200,
			json: async () => obj,
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			...extra
		}
	}
	const badUpload = new MediaService(mediaPort(), undefined, {
		fetch: async () => jsonResp({ direct_path: '/v/a' }, { ok: 1, status: 999 })
	})
	await assert.rejects(() => badUpload.uploadMedia(new Uint8Array([1]), { mediaType: 'image' }), hasCode('service/upload-failed'))
	const goodUploadService = new MediaService(mediaPort(), undefined, { fetch: async () => jsonResp({ direct_path: '/v/a' }) })
	assert.equal((await goodUploadService.uploadMedia(new Uint8Array([1]), { mediaType: 'image' })).directPath, '/v/a')

	const fractional = inspectMediaDownload({
		imageMessage: { mediaKey: new Uint8Array(32), directPath: '/v/a', fileLength: 1.9, fileSha256: new Uint8Array(32).fill(5) }
	})
	assert.equal(fractional.media.fileLength, undefined, 'a fractional fileLength is omitted, not truncated to 1')
	const astronomical = inspectMediaDownload({
		imageMessage: { mediaKey: new Uint8Array(32), directPath: '/v/a', fileLength: 1e21, fileSha256: new Uint8Array(32).fill(5) }
	})
	assert.equal(astronomical.media.fileLength, undefined)
	const honest = inspectMediaDownload({
		imageMessage: { mediaKey: new Uint8Array(32), directPath: '/v/a', fileLength: 1234, fileSha256: new Uint8Array(32).fill(5) }
	})
	assert.equal(honest.media.fileLength, 1234)
	assert.equal(honest.status, 'ready')
})

// ---- HB-974 addendum 19 -------------------------------------------------------

test('HB-974 add. 19: fractional epoch timestamps are refused at every creds/window site', async () => {
	assert.equal(codeOf(() => normalizeCredentials(rawCreds({ pairingCodeGeneratedAt: 1700000000000.5 }))), 'session/bad-credentials')
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		() => credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 1700000000000.5 }),
		hasCode('session/bad-pairing-window')
	)
	await credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 1700000000000 })
	assert.deepEqual(await credsStore.loadPairingWindow(), { attempts: 1, windowStartedAt: 1700000000000 })

	// The adapter store mirrors the domain on save and load.
	const auth = await import('../dist/esm/store/index.js').then(({ MemoryAuthKeyValueStore, makeAuthStateFromStore }) =>
		makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	)
	await assert.rejects(
		() => auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: 1700000000000.5 }),
		hasCode('auth-state/invalid-pairing-window')
	)
	await auth.credsStore.savePairingWindow({ attempts: 2, windowStartedAt: 1700000000000 })
	assert.deepEqual(await auth.credsStore.loadPairingWindow(), { attempts: 2, windowStartedAt: 1700000000000 })
})

// ---- HB-974 addendum 20 -------------------------------------------------------

test('HB-974 add. 20: fractional counts refuse at the queue, encoder and sticker-reaction boundaries', () => {
	assert.equal(codeOf(() => createSendQueue(async () => {}, { maxPerMinute: 1.9 })), 'runtime/send-queue-invalid-options')
	assert.equal(codeOf(() => createSendQueue(async () => {}, { maxQueueSize: 1.9 })), 'runtime/send-queue-invalid-options')
	assert.equal(codeOf(() => createSendQueue(async () => {}, { minDelayMs: 1.9 })), 'runtime/send-queue-invalid-options')
	const queue = createSendQueue(async () => {}, { maxPerMinute: 2, maxQueueSize: 2, minDelayMs: 1 })
	queue.dispose()

	assert.equal(
		codeOf(() => buildMessageProto({ pollCreation: { name: 'Q?', options: ['a', 'b'], selectableCount: 1.9 } })),
		'content/invalid-number'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ event: { name: 'Meet', startTime: 1000.9 } })),
		'content/invalid-number'
	)
	assert.ok(buildMessageProto({ pollCreation: { name: 'Q?', options: ['a', 'b'], selectableCount: 1 } }).length > 0)

	assert.equal(
		codeOf(() => buildStickerReaction({ chat: PEER, id: 'M1' }, 'x', 1.9)),
		'content/sticker-reaction-invalid-timestamp'
	)
	const built = buildStickerReaction({ chat: PEER, id: 'M1' }, 'x', 1700000000000)
	assert.equal(built.content.reaction.senderTimestampMs, 1700000000000)
})

// ---- HB-974 addendum 21 -------------------------------------------------------

test('HB-974 add. 21: PairingMachine and pairing-ref numeric domains are written ranges', () => {
	assert.equal(codeOf(() => new PairingMachine({ maxAttempts: 1e15 })), 'session/bad-pairing-config')
	assert.equal(codeOf(() => new PairingMachine({ attemptWindowMs: 0.5 })), 'session/bad-pairing-config')
	assert.equal(codeOf(() => new PairingMachine({ attemptWindowMs: 1e18 })), 'session/bad-pairing-config')
	assert.equal(codeOf(() => new PairingMachine({ attemptWindowMs: 999 })), 'session/bad-pairing-config')
	assert.ok(new PairingMachine({ maxAttempts: 5, attemptWindowMs: 600_000 }))

	// A fractional clock degrades to the wall clock: the snapshot start is an integer epoch.
	const machine = new PairingMachine({ maxAttempts: 5, attemptWindowMs: 600_000, now: () => 1700000000000.5 })
	machine.restoreAttemptWindow({ attempts: 1, windowStartedAt: 1700000000000 })
	const snapshot = machine.snapshotAttemptWindow()
	assert.ok(Number.isSafeInteger(snapshot.windowStartedAt), `windowStartedAt=${snapshot.windowStartedAt} is an epoch integer`)

	const ref = new Uint8Array([1, 2, 3])
	assert.equal(isValidPairingRef(ref, ref, 1700000000000.5, 1700000001000), false, 'a fractional generatedAt is not an epoch time')
	assert.equal(isValidPairingRef(ref, ref, 1700000000000, 1700000001000.5), false, 'a fractional nowMs is not an epoch time')
	assert.equal(isValidPairingRef(ref, ref, 1700000000000, 1700000001000), true)
})

// ---- HB-974 addendum 22 -------------------------------------------------------

test('HB-974 add. 22: out-of-range inspected coordinates never earn a ready verdict', () => {
	const outOfRange = inspectMediaDownload({
		locationMessage: { degreesLatitude: 999, degreesLongitude: -999 }
	})
	assert.equal(outOfRange.location, undefined, 'an impossible location is not surfaced')
	assert.notEqual(outOfRange.status, 'ready', 'an impossible location earns no ready verdict')
	const inRange = inspectMediaDownload({
		locationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8 }
	})
	assert.equal(inRange.status, 'ready')
	assert.equal(inRange.location?.degreesLatitude, -6.2)
	assert.equal(inRange.location?.degreesLongitude, 106.8)
})

// ---- HB-974 addendum 23 -------------------------------------------------------

test('HB-974 add. 23: restored attempts and status timestamps take the persistable domains', async () => {
	const machine = new PairingMachine({ maxAttempts: 5, attemptWindowMs: 600_000, now: () => 1700000000000 })
	assert.equal(
		codeOf(() => machine.restoreAttemptWindow({ attempts: 2 ** 60, windowStartedAt: 1700000000000 })),
		'session/bad-pairing-window'
	)
	machine.restoreAttemptWindow({ attempts: 3, windowStartedAt: 1700000000000 })
	const snapshot = machine.snapshotAttemptWindow()
	assert.deepEqual(snapshot, { attempts: 3, windowStartedAt: 1700000000000 })
	// The snapshot the machine emits is one both stores accept.
	const credsStore = new MemoryCredsStore()
	await credsStore.savePairingWindow(snapshot)
	assert.deepEqual(await credsStore.loadPairingWindow(), snapshot)

	const store = makeStatusStore()
	assert.equal(store.saveStatus({ id: 'S1', author: PEER, timestamp: -5, content: { text: 'x' } }).timestamp, 0)
	assert.equal(store.saveStatus({ id: 'S2', author: PEER, timestamp: 1.5, content: { text: 'x' } }).timestamp, 0)
	assert.equal(store.saveStatus({ id: 'S3', author: PEER, timestamp: 'x', content: { text: 'x' } }).timestamp, 0)
	assert.equal(store.saveStatus({ id: 'S4', author: PEER, timestamp: 1700000000000, content: { text: 'x' } }).timestamp, 1700000000000)

	const extracted = extractStatusEntry({
		chatId: 'status@broadcast',
		id: 'S5',
		from: PEER,
		timestamp: 1.5,
		content: { text: 'x' }
	})
	assert.equal(extracted?.timestamp, 0, 'the extractor path sanitises the same way')
})
