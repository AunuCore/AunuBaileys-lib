// fix319-g-integration.test.mjs — 3.0.19 cross-file residue batch:
// HB-1018 add. 19/20/25, HB-982 add. 11/13/18/19,
// HB-1004 add. 59/61/68.
//
// Control-bearing identifiers/locators rode verbatim past trim-only
// guards, caller-sized collections were spread/scanned whole before
// their caps, the stored-message deep copy recursed unbounded into a
// raw RangeError, getters were re-read after validation, and a
// shadowed typed-array length claimed a size the view did not have.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { parseJid } from '../dist/esm/kernel/codec/jid.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/creds.js'
import { applyMigration } from '../dist/esm/migration/convert.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import {
	buildChannelSticker,
	buildMessageSticker,
	buildMusicAllowlist,
	buildMusicMessage
} from '../dist/esm/services/status-stickers.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import { buildStickerExifPayload } from '../dist/esm/services/sticker-exif.js'
import {
	hasUsableMediaCredentials,
	RecentMessageStore,
	ViewOnceDownloader
} from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (error) => error && error.code === code
const CHAT = '628111@s.whatsapp.net'
const CTRL = '\u0001'
const DEL = '\u007f'

// Minimal VP8L WebP the EXIF stamper can size (fix319-e pattern).
const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = new Uint8Array(8 + data.length + (data.length % 2))
	chunk.set([0x56, 0x50, 0x38, 0x4c], 0)
	new DataView(chunk.buffer).setUint32(4, data.length, true)
	chunk.set(data, 8)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// HB-1018 addendum 86: an upload descriptor the encoder
// accepts carries a mediaKey (or the plaintext hash pair).
const uploadOk = async (bytes) => ({ url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) })

/** Array whose every element read is counted. */
const getterArray = (length, valueAt) => {
	let reads = 0
	const array = new Array(length)
	for (let index = 0; index < length; index += 1) {
		Object.defineProperty(array, index, {
			enumerable: true,
			get() {
				reads += 1
				return valueAt(index)
			}
		})
	}

	return { array, reads: () => reads }
}

const storedMessage = (patch = {}) => ({
	id: 'M1',
	chatId: CHAT,
	from: CHAT,
	fromMe: false,
	timestamp: 1,
	content: { image: { mediaKey: new Uint8Array(32).fill(3), url: 'https://mmg.whatsapp.net/v/x', viewOnce: true } },
	...patch
})

// ---- HB-1018 addenda 20/25: link-preview locator ------------------------------

test('HB-1018 add. 20/25: social preview url refuses whitespace and C0/DEL, display text keeps spaces', () => {
	for (const url of [
		' https://example.test/page ',
		'https://example.test/pa\tge',
		`https://example.test/pa${CTRL}ge`,
		`https://example.test/page${DEL}`
	]) {
		assert.throws(() => buildSocialPreview({ text: 'look at this', url }), hasCode('content/social-preview-invalid-input'))
	}

	const control = buildSocialPreview({
		text: 'look at this',
		url: 'https://example.test/page',
		title: ' A Title ',
		description: 'two words'
	})
	assert.equal(control.content.extendedText.matchedText, 'https://example.test/page')
	assert.equal(control.content.extendedText.title, ' A Title ')
})

// ---- HB-1018 addendum 25 residue ----------------------------------------------

test('HB-1018 add. 25: media-inspect drops a control-bearing mimetype and locator', () => {
	const ready = inspectMediaDownload({
		imageMessage: {
			mediaKey: new Uint8Array(32).fill(1),
			directPath: '/v/x',
			// The ready verdict requires the media hash
			// (fix321 media-inspect envelope rules).
			fileSha256: new Uint8Array(32).fill(5),
			mimetype: `image/webp${CTRL}`
		}
	})
	assert.equal(ready.status, 'ready')
	// HB-974 add. 54: a control-bearing mimetype substitutes
	// the plain default.
	assert.equal(ready.media.mimetype, 'image/jpeg')
	assert.equal(ready.media.directPath, '/v/x')

	for (const media of [
		{ mediaKey: new Uint8Array(32).fill(1), directPath: `/v/${CTRL}x` },
		{ mediaKey: new Uint8Array(32).fill(1), url: `https://mmg.whatsapp.net/v/${DEL}x` }
	]) {
		const verdict = inspectMediaDownload({ imageMessage: media })
		assert.equal(verdict.status, 'unavailable')
		assert.equal(verdict.reason, 'missing-media-location')
	}
})

test('HB-1018 add. 25: recent store refuses control-bearing id/chatId and stores nothing', () => {
	const store = new RecentMessageStore()
	for (const patch of [{ id: `M${CTRL}1` }, { id: `M${DEL}1` }, { chatId: `628111${CTRL}@s.whatsapp.net` }]) {
		assert.throws(() => store.remember(storedMessage(patch)), hasCode('runtime/recent-store-invalid-message'))
	}

	assert.equal(store.size, 0)
	store.remember(storedMessage())
	assert.equal(store.size, 1)
})

test('HB-1018 add. 25: sticker EXIF pack fields and emojis refuse controls, display name keeps spaces', () => {
	for (const input of [
		{ packId: `pack${CTRL}1` },
		{ packId: 'pack 1' },
		{ packName: `My${DEL}Pack` },
		{ packPublisher: `Pub${CTRL}lisher` },
		{ packId: 'pack-1', emojis: [`😀${CTRL}`] }
	]) {
		assert.throws(() => buildStickerExifPayload(input), hasCode('service/invalid-request'))
	}

	assert.ok(buildStickerExifPayload({ packId: 'pack-1', packName: 'My Pack', emojis: ['😀'] }).length > 0)
})

test('HB-1018 add. 25: status-sticker identifiers, locators and message keys refuse controls', () => {
	const invalid = hasCode('content/sticker-invalid-input')
	assert.throws(() => buildChannelSticker({ stickerRef: 'ref', channelId: `123${CTRL}` }), invalid)
	assert.throws(() => buildChannelSticker({ stickerRef: `ref${DEL}`, channelId: '123' }), invalid)
	assert.throws(
		() => buildMusicMessage({ title: `Song${CTRL}`, url: 'https://music.example.test/x' }),
		invalid
	)
	assert.throws(
		() => buildMessageSticker({ stickerRef: 'ref', messageKey: { chat: `628111${CTRL}@s.whatsapp.net`, id: 'M1' } }),
		invalid
	)
	assert.throws(
		() => buildMessageSticker({ stickerRef: 'ref', messageKey: { chat: CHAT, id: `M${DEL}1` } }),
		invalid
	)
	assert.throws(
		() =>
			buildMessageSticker({
				stickerRef: 'ref',
				messageKey: { chat: CHAT, id: 'M1', participant: `628111${CTRL}@s.whatsapp.net` }
			}),
		invalid
	)
	// A clean key earns the deferred verdict, not invalid-input.
	assert.throws(
		() => buildMessageSticker({ stickerRef: 'ref', messageKey: { chat: CHAT, id: 'M1' } }),
		hasCode('content/sticker-constructor-deferred')
	)
})

test('HB-1018 add. 25: sticker descriptor url and target jid refuse controls', async () => {
	await assert.rejects(
		() =>
			buildSticker(
				async () => ({ url: `https://mmg.whatsapp.net/${CTRL}x`, fileSha256: new Uint8Array(32).fill(1) }),
				vp8lWebP(64, 64)
			),
		hasCode('service/invalid-request')
	)

	let uploads = 0
	await assert.rejects(
		() =>
			sendSticker({ send: async () => {} }, `628111${DEL}@s.whatsapp.net`, vp8lWebP(64, 64), async () => {
				uploads += 1
				return uploadOk()
			}),
		hasCode('service/invalid-request')
	)
	assert.equal(uploads, 0)
})

// ---- HB-982 addendum 11 residue -----------------------------------------------

test('HB-982 add. 11: sticker EXIF emojis are capped before any element is read', () => {
	const huge = getterArray(20000, () => '😀')
	assert.throws(() => buildStickerExifPayload({ packId: 'p', emojis: huge.array }), hasCode('service/invalid-request'))
	assert.equal(huge.reads(), 0)
	assert.throws(
		() => buildStickerExifPayload({ packId: 'p', emojis: Array.from({ length: 65 }, (_, i) => String.fromCodePoint(0x1f600 + i)) }),
		hasCode('service/invalid-request')
	)
	assert.ok(buildStickerExifPayload({ packId: 'p', emojis: Array.from({ length: 64 }, () => '😀') }).length > 0)
})

test('HB-982 add. 11: plain-sticker mentions are capped at 256 before copying', async () => {
	const huge = getterArray(20000, () => CHAT)
	let uploads = 0
	await assert.rejects(
		() =>
			buildSticker(
				async () => {
					uploads += 1
					return uploadOk()
				},
				vp8lWebP(64, 64),
				{ mentions: huge.array }
			),
		hasCode('service/invalid-request')
	)
	assert.equal(huge.reads(), 0)
	assert.equal(uploads, 0)

	const built = await buildSticker(uploadOk, vp8lWebP(64, 64), {
		mentions: Array.from({ length: 256 }, (_, i) => `628${1000 + i}@s.whatsapp.net`)
	})
	assert.equal(built.sticker.mentions.length, 256)
})

test('HB-982 add. 11: stored-message deep copy refuses depth/node overflow structurally, not RangeError', () => {
	const store = new RecentMessageStore()
	let nested = { leaf: true }
	for (let depth = 0; depth < 5000; depth += 1) {
		nested = { next: nested }
	}

	assert.throws(
		() => store.remember(storedMessage({ content: { image: { viewOnce: true }, nested } })),
		(error) => error.code === 'runtime/recent-store-invalid-message' && !(error instanceof RangeError)
	)

	const flat = getterArray(50000, (index) => index)
	assert.throws(
		() => store.remember(storedMessage({ content: { image: { viewOnce: true }, extra: flat.array } })),
		hasCode('runtime/recent-store-invalid-message')
	)
	assert.ok(flat.reads() <= 1, `read ${flat.reads()} flat elements before refusing`)
	assert.equal(store.size, 0)

	// A normal message still remembers, and the copy is isolated.
	const message = storedMessage()
	store.remember(message)
	message.content.image.url = 'https://mmg.whatsapp.net/v/mutated'
	assert.equal(store.get(CHAT, 'M1').content.image.url, 'https://mmg.whatsapp.net/v/x')
})

// ---- HB-1004 addendum 61 residue ----------------------------------------------

test('HB-1004 add. 61: plain-sticker sender.send is pinned once', async () => {
	let sendReads = 0
	const sent = []
	const sender = {
		get send() {
			sendReads += 1
			if (sendReads > 1) {
				throw new Error('flipped')
			}

			return async (jid, content) => { sent.push({ jid, content }) } // fix1995: void ack; push() number is a refused primitive ack
		}
	}
	await sendSticker(sender, CHAT, vp8lWebP(64, 64), uploadOk)
	assert.equal(sendReads, 1)
	assert.equal(sent.length, 1)
	assert.equal(sent[0].jid, CHAT)
})

// ---- HB-982 addendum 18 residue -----------------------------------------------

test('HB-982 add. 18: music allowlist is capped before any element is read', () => {
	const huge = getterArray(20000, (index) => `h${index}.example.test`)
	assert.throws(() => buildMusicAllowlist(huge.array), hasCode('content/music-invalid-allowlist'))
	assert.equal(huge.reads(), 0)
	assert.deepEqual(buildMusicAllowlist(['Music.Example.Test', 'music.example.test']), ['music.example.test'])
})

test('HB-982 add. 18: stub-parameter scan stops at its bound', () => {
	const huge = getterArray(20000, (index) => (index === 0 ? 'view_once_unavailable' : 'junk'))
	const verdict = inspectMediaDownload({ messageStubParameters: huge.array })
	assert.equal(verdict.reason, 'view-once-unavailable')
	assert.ok(huge.reads() <= 65, `read ${huge.reads()} stub parameters`) // HB-982 addendum 59: cap+1 stop probe

	const late = Array.from({ length: 200 }, (_, index) => (index === 100 ? 'view_once_unavailable' : 'junk'))
	assert.equal(inspectMediaDownload({ messageStubParameters: late }).reason, 'missing-media')
})

test('HB-982 add. 18: placeholder-resend batch is snapshotted under a bound', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	const huge = getterArray(20000, (index) => storedMessage({ id: `M${index}` }))
	assert.throws(() => downloader.onPlaceholderResend(huge.array), hasCode('runtime/view-once-invalid-input'))
	assert.ok(huge.reads() <= 3001, `placeholder reads ${huge.reads()}`) // HB-1004 addendum 76: bounded pull cap+1
	assert.equal(downloader.onPlaceholderResend([storedMessage(), storedMessage({ id: 'M2' })]), 2)
	assert.equal(downloader.onPlaceholderResend(storedMessage({ id: 'M3' })), 1)
})

// ---- HB-1004 addendum 68 residue ----------------------------------------------

test('HB-1004 add. 68: shadowed length/byteLength cannot pass media-inspect key/hash gates', () => {
	const lyingKey = new Uint8Array(1)
	Object.defineProperty(lyingKey, 'length', { value: 32 })
	Object.defineProperty(lyingKey, 'byteLength', { value: 32 })
	const refused = inspectMediaDownload({ imageMessage: { mediaKey: lyingKey, directPath: '/v/x' } })
	assert.equal(refused.reason, 'missing-media-key')

	const realKey = new Uint8Array(32).fill(7)
	Object.defineProperty(realKey, 'length', { value: 1 })
	Object.defineProperty(realKey, 'byteLength', { value: 1 })
	// A 1-byte hash shadowed to 32 cannot pass the hash gate:
	// with the hash now required for ready, the lie refuses
	// as missing-media-hash instead of being dropped.
	const lyingHash = new Uint8Array(1)
	Object.defineProperty(lyingHash, 'byteLength', { value: 32 })
	const hashRefused = inspectMediaDownload({
		imageMessage: { mediaKey: realKey, directPath: '/v/x', fileSha256: lyingHash }
	})
	assert.equal(hashRefused.status, 'unavailable')
	assert.equal(hashRefused.reason, 'missing-media-hash')

	const realHash = new Uint8Array(32).fill(5)
	Object.defineProperty(realHash, 'length', { value: 1 })
	Object.defineProperty(realHash, 'byteLength', { value: 1 })
	const ready = inspectMediaDownload({
		imageMessage: { mediaKey: realKey, directPath: '/v/x', fileSha256: realHash }
	})
	assert.equal(ready.status, 'ready')
	assert.equal(ready.media.mediaKey.length, 32)
	assert.equal(ready.media.fileSha256.length, 32)
})

test('HB-1004 add. 68: shadowed length cannot make view-once credentials usable', () => {
	const lyingKey = new Uint8Array(1)
	Object.defineProperty(lyingKey, 'length', { value: 32 })
	assert.equal(
		hasUsableMediaCredentials({ content: { image: { mediaKey: lyingKey, url: 'https://mmg.whatsapp.net/v/x' } } }),
		false
	)

	const realKey = new Uint8Array(32).fill(7)
	Object.defineProperty(realKey, 'length', { value: 1 })
	assert.equal(
		hasUsableMediaCredentials({ content: { image: { mediaKey: realKey, url: 'https://mmg.whatsapp.net/v/x' } } }),
		true
	)
})

test('HB-1004 add. 68: sticker pack and status message-key chat getters are read once', async () => {
	let packReads = 0
	const options = {
		get pack() {
			packReads += 1
			if (packReads > 1) {
				throw new Error('flipped')
			}

			return { packId: 'pack-1', packName: 'My Pack' }
		}
	}
	const built = await buildSticker(uploadOk, vp8lWebP(64, 64), options)
	assert.equal(packReads, 1)
	assert.ok(built.bytes.length > 0)

	let chatReads = 0
	const messageKey = {
		get chat() {
			chatReads += 1
			return chatReads === 1 ? CHAT : `628111${CTRL}@s.whatsapp.net`
		},
		id: 'M1'
	}
	assert.throws(
		() => buildMessageSticker({ stickerRef: 'ref', messageKey }),
		hasCode('content/sticker-constructor-deferred')
	)
	assert.equal(chatReads, 1)
})

// ---- HB-1018 addendum 19 root --------------------------------------------------

test('HB-1018 add. 19: parseJid refuses C0/DEL in either part, legitimate JIDs still parse', () => {
	for (const jid of [
		`628111${CTRL}@s.whatsapp.net`,
		`628111${DEL}@s.whatsapp.net`,
		`628111@s.whatsapp${CTRL}.net`,
		'628111\t@s.whatsapp.net',
		'628111 @s.whatsapp.net'
	]) {
		assert.equal(parseJid(jid), undefined, jid)
	}

	assert.deepEqual(parseJid('628111:4@s.whatsapp.net'), {
		user: '628111',
		server: 's.whatsapp.net',
		domainType: 0,
		device: 4
	})
	assert.equal(parseJid('99887766554433@lid').server, 'lid')
	assert.equal(parseJid('120363000000000000@g.us').server, 'g.us')
	assert.equal(parseJid('120363000000000000@newsletter').server, 'newsletter')
})

// ---- HB-982 addendum 13 residue -----------------------------------------------

test('HB-982 add. 13: ownJids is capped before spread/scan', () => {
	const huge = getterArray(20000, () => CHAT)
	assert.throws(
		() => buildPdoResendKeys({ targetId: 'M1', targetParticipant: CHAT, ownJids: huge.array }),
		hasCode('pdo-resend/invalid-input')
	)
	assert.equal(huge.reads(), 0)

	const keys = buildPdoResendKeys({ targetId: 'M1', targetParticipant: CHAT, ownJids: [CHAT] })
	assert.equal(keys[0].fromMe, true)
})

// ---- HB-982 addendum 19 ---------------------------------------------------------

const migrationPair = async () => {
	const providerStore = new InMemorySignalStore()
	const provider = new EngineSignalProvider(providerStore)
	const identity = await provider.identityKeyPair()
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	const peerBundle = await peer.ownPreKeyBundle({ oneTimeCount: 1 })
	await provider.processPeerBundle('628222', {
		registrationId: await peer.registrationId(),
		identityKey: (await peer.identityKeyPair()).publicKey,
		signedPreKey: { keyId: peerBundle.signedPreKey.keyId, publicKey: peerBundle.signedPreKey.keyPair.publicKey, signature: peerBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: peerBundle.preKeys[0].keyId, publicKey: peerBundle.preKeys[0].keyPair.publicKey }
	})
	const sessionText = await providerStore.loadSession('628222.0')
	return {
		identity: { publicKey: identity.publicKey.slice(1), privateKey: identity.privateKey },
		noise: { publicKey: bundle.preKeys[0].keyPair.publicKey.slice(1), privateKey: bundle.preKeys[0].keyPair.privateKey },
		sessionText
	}
}
const migrationPairs = await migrationPair()
const migrationResult = (patch = {}) => {
	return {
		creds: { identityKey: migrationPairs.identity, noiseKey: migrationPairs.noise, registrationId: 1234 },
		preKeys: [],
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: [],
		...patch
	}
}

const migrationTargets = () => ({ credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })

test('HB-982 add. 19: applyMigration coarse-caps collections before reading elements', async () => {
	const preKeys = getterArray(50000, () => ({}))
	await assert.rejects(
		applyMigration(migrationResult({ preKeys: preKeys.array }), migrationTargets()),
		(error) => error.code === 'migration/bad-result' && error.context?.field === 'preKeys'
	)
	assert.equal(preKeys.reads(), 0)

	const sessions = getterArray(20000, () => ({}))
	await assert.rejects(
		applyMigration(migrationResult({ sessions: sessions.array }), migrationTargets()),
		(error) => error.code === 'migration/bad-result' && error.context?.field === 'sessions'
	)
	assert.equal(sessions.reads(), 0)

	// Duplicates past the distinct cap but under the coarse cap
	// still collapse and apply, exactly as before.
	const duplicates = Array.from({ length: 3000 }, () => ({ address: '628222.5', serialized: migrationPairs.sessionText }))
	const summary = await applyMigration(migrationResult({ sessions: duplicates }), migrationTargets())
	assert.equal(summary.sessions, 1)

	const empty = await applyMigration(migrationResult(), migrationTargets())
	assert.deepEqual(empty, {
		preKeys: 0,
		signedPreKey: false,
		sessions: 0,
		peerIdentities: 0,
		senderKeys: 0,
		lidMappings: 0
	})
})

// ---- HB-1004 addendum 59 residue ----------------------------------------------

test('HB-1004 add. 59: watchdog probes and clock getters are read once', () => {
	const emitted = []
	const bus = { emit: (event, payload) => emitted.push({ event, payload }) }
	const flipping = (value) => {
		let reads = 0
		return {
			get value() {
				reads += 1
				if (reads > 1) {
					throw new Error('flipped')
				}

				return value
			},
			reads: () => reads
		}
	}

	const connected = flipping(() => true)
	const healthy = flipping(() => true)
	const now = flipping(() => 1_000_000)
	const options = { bus, quietAfterMs: 1000 }
	Object.defineProperty(options, 'isConnected', { get: () => connected.value })
	Object.defineProperty(options, 'isHealthy', { get: () => healthy.value })
	Object.defineProperty(options, 'now', { get: () => now.value })

	const watchdog = new SessionWatchdogService(options)
	assert.equal(connected.reads(), 1)
	assert.equal(healthy.reads(), 1)
	assert.equal(now.reads(), 1)
	assert.equal(watchdog.checkNow(), false)
	assert.equal(emitted.length, 0)
	watchdog.dispose()
})
