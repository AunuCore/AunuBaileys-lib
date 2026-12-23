// fix320-b.test.mjs — batch 3.0.20 group B regression tests:
// HB-1004 add. 75/76/77/78, HB-676 add. 45/46/47,
// HB-982 add. 26/27/28.
// Shadowed typed-array lengths passed media/encrypt gates, async
// unsubscribe and then()/catch()-returning host thenables orphaned
// rejections, backend key enumerations and caller strings were
// unbounded, and a Proxy iterator bypassed the skipped/retired caps.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { AntiDeleteWatcher } from '../dist/esm/services/anti-delete.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { AudioNormalizer, validateBroadcastJidList } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	makeAuthStateFromStore,
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'

const PEER = '628222@s.whatsapp.net'
const SELF = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const hasCode = (code) => (err) => err && err.code === code
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'length', { value: claimed })
	return bytes
}
const shadowByteLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'byteLength', { value: claimed })
	return bytes
}
const trackUnhandled = () => {
	let count = 0
	const onUnhandled = () => {
		count += 1
	}
	process.on('unhandledRejection', onUnhandled)
	return {
		count: () => count,
		stop: () => process.off('unhandledRejection', onUnhandled)
	}
}

// ---- media harness (fix319-e pattern) ---------------------------------------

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

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class MediaFakePort {
	constructor() {
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		return node('iq', { type: 'result' }, [
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'up.example.test' })])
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

const uploadService = () => {
	let fetches = 0
	const fetch = async () => {
		fetches += 1
		const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' }))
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

// ---- messages harness (fix319-b pattern) ------------------------------------

const makeService = (options = {}) => {
	const bus = new TypedBus()
	const events = { media: [], overflow: [] }
	bus.on('messages.media-update', (p) => events.media.push(p))
	bus.on('messages.receive-queue-overflow', (p) => events.overflow.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined,
		...(options.signal ?? {})
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (nodeArg) => {
			sent.push(nodeArg)
			if (options.sendNode !== undefined) {
				return options.sendNode(nodeArg, sent.length)
			}

			return undefined
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return options.unsub ?? (() => handlers.get(tag).delete(handler))
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, {
		sleep: options.sleep ?? (async () => {}),
		now: () => 1700000000000,
		...(options.store ? { store: options.store } : {})
	})
	svc.start()
	const inject = (nodeArg) => {
		for (const handler of [...(handlers.get(nodeArg.tag) ?? [])]) handler(nodeArg)
	}
	return { svc, events, inject, sent, bus }
}

const encLens = (frames) =>
	frames
		.flatMap((f) => (Array.isArray(f.content) ? f.content : []))
		.filter((c) => c.tag === 'enc')
		.map((c) => (c.content instanceof Uint8Array ? c.content.length : -1))

// ---- HB-1004 addendum 75 -----------------------------------------------------

test('HB-1004 add. 75: shadow length cannot pass the uploadMedia or sound-sticker media gates', async () => {
	const empty = uploadService()
	await assert.rejects(
		() => empty.media.uploadMedia(shadowLength(new Uint8Array(0), 5), { mediaType: 'image' }),
		hasCode('service/invalid-request')
	)
	assert.equal(empty.fetches(), 0)

	const control = uploadService()
	await assert.rejects(() => control.media.uploadMedia(new Uint8Array(0), { mediaType: 'image' }), hasCode('service/invalid-request'))
	const out = await control.media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.ok(out.url.length > 0)

	let uploads = 0
	const uploadPort = async (bytes) => {
		uploads += 1
		// HB-1018 addendum 86 fixture amendment: the
		// descriptor carries a mediaKey, as the encoder
		// refuses keyless media.
		return { url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) }
	}
	await assert.rejects(
		() => buildSoundSticker(uploadPort, vp8lWebP(64, 64), shadowLength(new Uint8Array(0), 5)),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() => buildSoundSticker(uploadPort, vp8lWebP(64, 64), shadowLength(new Uint8Array(16 * 1024 * 1024 + 1), 10)),
		hasCode('service/invalid-request')
	)
	assert.equal(uploads, 0)

	const built = await buildSoundSticker(uploadPort, vp8lWebP(64, 64), oggAudio())
	assert.ok(built.protoBytes.length > 0)
	assert.equal(uploads, 2)
})

// ---- HB-676 addendum 45 ------------------------------------------------------

test('HB-676 add. 45: async ReactionTapWatcher unsubscribe rejections stay isolated', async () => {
	const tracker = trackUnhandled()
	try {
		const watcher = new ReactionTapWatcher(
			{
				onReaction: () =>
					async () => {
						throw new Error('async-unsub')
					}
			},
			() => {},
			{ allow: () => true }
		)
		watcher.stop()
		await settle()
		assert.equal(tracker.count(), 0)

		let lateUnsubCalls = 0
		let resolveSubscribe
		const late = new ReactionTapWatcher(
			{
				onReaction: () =>
					new Promise((resolve) => {
						resolveSubscribe = resolve
					})
			},
			() => {},
			{ allow: () => true }
		)
		late.stop()
		resolveSubscribe(async () => {
			lateUnsubCalls += 1
			throw new Error('late-async-unsub')
		})
		await settle()
		assert.equal(lateUnsubCalls, 1)
		assert.equal(tracker.count(), 0)
	} finally {
		tracker.stop()
	}
})

// ---- HB-982 addendum 26 ------------------------------------------------------

const countedList = (value, counter, total = 60_000) =>
	new Proxy([], {
		get(target, prop, receiver) {
			if (prop === Symbol.iterator) {
				return function* () {
					for (let i = 0; i < total; i += 1) {
						counter.reads += 1
						yield typeof value === 'function' ? value() : value
					}
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})

test('HB-982 add. 26: backend key-list enumeration is capped at every funnel', async () => {
	const counter = { reads: 0 }
	const backend = {
		get: async () => undefined,
		set: async () => {},
		delete: async () => {},
		list: async () => countedList('default:session:6281281@s.whatsapp.net.0', counter)
	}
	const auth = makeAuthStateFromStore(backend)
	// Since HB-1015 addendum 36 the adapter enumeration
	// deduplicates before counting and is bounded by the
	// trim walk, so 60.000 copies of one key enumerate
	// fine; the refusal lands one read past the walk.
	assert.deepEqual(await auth.signalStore.sessionAddresses(), ['6281281@s.whatsapp.net.0'])
	counter.reads = 0
	const flooded = {
		get: async () => undefined,
		set: async () => {},
		delete: async () => {},
		list: async () => countedList('default:session:6281281@s.whatsapp.net.0', counter, 1_000_005)
	}
	await assert.rejects(() => makeAuthStateFromStore(flooded).signalStore.sessionAddresses(), hasCode('auth-state/corrupt-record'))
	assert.ok(counter.reads <= 1_000_001, `element reads ${counter.reads}`)

	const sqlCounter = { reads: 0 }
	// Batch 3.1.1 amendment (fix1799): duplicate rows dedupe
	// before the cap, so the flood must be unique keys.
	let sqlSeq = 0
	const sql = new SqlKeyValueStore(
		{ execute: async () => {}, query: async () => countedList(() => ({ k: `default:session:x${sqlSeq++}`, v: 'y' }), sqlCounter) },
		'sqlite'
	)
	await assert.rejects(() => sql.list('default:session:'), hasCode('auth-state/corrupt-record'))
	assert.ok(sqlCounter.reads <= 50_001, `row reads ${sqlCounter.reads}`)

	const mongoCounter = { reads: 0 }
	let mongoSeq = 0
	const mongo = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => {},
		deleteOne: async () => {},
		find: () => ({ toArray: async () => countedList(() => ({ _id: `session:x${mongoSeq++}`, value: 'y' }), mongoCounter) })
	})
	await assert.rejects(() => mongo.list('session:'), hasCode('auth-state/corrupt-record'))
	assert.ok(mongoCounter.reads <= 50_001, `doc reads ${mongoCounter.reads}`)

	const clearCounter = { reads: 0 }
	const deletedKeys = []
	const clearBackend = {
		...backend,
		delete: async (key) => {
			deletedKeys.push(key)
		},
		list: async () => countedList('default:session:6281281@s.whatsapp.net.0', clearCounter)
	}
	const clearing = makeAuthStateFromStore(clearBackend)
	await assert.rejects(() => clearing.clearAll(), hasCode('auth-state/corrupt-record'))
	assert.ok(clearCounter.reads <= 50_001, `clear reads ${clearCounter.reads}`)
	// HB-1014 addendum 6: clearAll deletes the five bare slots
	// before the enumeration sweep, so the capped sweep strands
	// only collection records — the one deduped session key is
	// still deleted exactly once, and nothing else is.
	assert.deepEqual([...deletedKeys].sort(), [
		'default:creds',
		'default:identity',
		'default:pairing-window',
		'default:pre-key-high-water',
		'default:registration-id',
		'default:session:6281281@s.whatsapp.net.0'
	])

	const small = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	// HB-625 addendum 19: saveSession refuses deep shapes the
	// load guard rejects, so the control saves a genuine
	// serialized session record from a live pair.
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const bundle = await bob.ownPreKeyBundle({ oneTimeCount: 1 })
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle('bob', {
		registrationId: await bob.registrationId(),
		identityKey: (await bob.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const pk = await alice.encryptForPeer('bob', new TextEncoder().encode('hello'))
	await bob.decryptFromPeer('alice', pk.kind, pk.body)
	const genuine = await bobStore.loadSession('alice.0')
	await small.signalStore.saveSession('6281281@s.whatsapp.net.0', genuine)
	assert.deepEqual(await small.signalStore.sessionAddresses(), ['6281281@s.whatsapp.net.0'])
})

// ---- HB-1004 addendum 76 -----------------------------------------------------

const proxyList = (items) =>
	new Proxy([items[0]], {
		get(target, prop, receiver) {
			if (prop === 'length') return 1
			if (prop === Symbol.iterator) {
				return function* () {
					yield* items
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
const bytes32 = () => new Uint8Array(32).fill(7)
const pubKey = () => {
	const b = new Uint8Array(33).fill(7)
	b[0] = 0x05
	return b
}
const senderState = (skipped) => ({
	keyId: 1,
	iteration: 100000,
	chainKey: bytes32(),
	signingPublicKey: pubKey(),
	skippedMessageKeys: skipped
})

test('HB-1004 add. 76: Proxy iterator cannot bypass the skipped/retired caps or poison the slot', async () => {
	const skipped = Array.from({ length: 5000 }, (_, i) => ({ iteration: i, messageKey: bytes32() }))

	const memory = new InMemorySignalStore()
	await memory.saveSenderKeyState('g1', senderState([]))
	await assert.rejects(() => memory.saveSenderKeyState('g1', senderState(proxyList(skipped))), hasCode('signal/invalid-record'))
	assert.equal((await memory.loadSenderKeyState('g1')).skippedMessageKeys.length, 0)
	await assert.rejects(() => memory.saveSenderKeyState('g1', senderState(skipped.slice(0, 201))), hasCode('signal/invalid-record'))

	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await adapter.signalStore.saveSenderKeyState('g1', senderState([]))
	await assert.rejects(
		() => adapter.signalStore.saveSenderKeyState('g1', senderState(proxyList(skipped))),
		hasCode('auth-state/invalid-record')
	)
	assert.equal((await adapter.signalStore.loadSenderKeyState('g1')).skippedMessageKeys.length, 0)

	const ids = Array.from({ length: 5000 }, (_, i) => i)
	await memory.saveRetiredSenderKeyIds('g2', [1, 2])
	await assert.rejects(() => memory.saveRetiredSenderKeyIds('g2', proxyList(ids)), hasCode('signal/invalid-record'))
	assert.deepEqual(await memory.loadRetiredSenderKeyIds('g2'), [1, 2])
})

// ---- HB-982 addendum 27 ------------------------------------------------------

test('HB-982 add. 27: creds me.id/me.name/pairingCode length caps bind normalize and snapshot', async () => {
	// HB-795 add. 43 (3.0.22): normalization proves pair
	// consistency, so the fixture pairs are genuine X25519
	// pairs — and distinct per role (HB-795 addendum 24).
	const genuine = new Map()
	const genuinePair = (fill) => {
		if (!genuine.has(fill)) {
			const { publicKey, privateKey } = generateKeyPairSync('x25519')
			genuine.set(fill, {
				publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
				privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
			})
		}

		const pair = genuine.get(fill)
		return { publicKey: new Uint8Array(pair.publicKey), privateKey: new Uint8Array(pair.privateKey) }
	}
	const genuineRawPair = (fill) => {
		const pair = genuinePair(fill)
		return { public: pair.publicKey, private: pair.privateKey }
	}
	const rawBase = () => ({
		identityKey: genuineRawPair(7),
		noiseKey: genuineRawPair(9),
		registrationId: 1234
	})
	const credsBase = () => ({
		identityKey: genuinePair(7),
		noiseKey: genuinePair(9),
		registrationId: 1234
	})
	const over = [
		{ me: { id: 'a'.repeat(257) } },
		{ me: { id: SELF, name: 'a'.repeat(1025) } },
		{ pairingCode: 'A'.repeat(65) }
	]
	for (const patch of over) {
		assert.throws(() => normalizeCredentials({ ...rawBase(), ...patch }), hasCode('session/bad-credentials'))
		assert.throws(() => snapshotCredentials({ ...credsBase(), ...patch }), hasCode('session/bad-credentials'))
		const store = new MemoryCredsStore()
		await assert.rejects(() => store.save({ ...credsBase(), ...patch }), hasCode('session/bad-credentials'))
	}

	// HB-974 addendum 24: me.id also binds the digit/safe-integer
	// domain, so the at-cap control uses a valid user JID and
	// exercises the name/pairingCode caps at their boundaries.
	const ok = normalizeCredentials({
		...rawBase(),
		me: { id: SELF, name: 'a'.repeat(1024) },
		pairingCode: 'A'.repeat(64),
		// HB-974 addendum 85 (fix1596): a `me` beside markers
		// is the provisional placeholder, so the at-cap code
		// now rides a complete provisional set.
		pairingEphemeralKeyPair: { public: genuinePair(11).publicKey, private: genuinePair(11).privateKey }
	})
	assert.equal(ok.me.id, SELF)
	assert.equal(ok.me.name.length, 1024)
	assert.equal(ok.pairingCode.length, 64)
})

// ---- HB-676 addendum 46 ------------------------------------------------------

const antiDeleteInfo = (content) => ({
	message: { chatId: PEER, id: 'M1', from: PEER, fromMe: false, content: { text: 'hi' } },
	parsed: { content }
})

test('HB-676 add. 46: anti-delete then/catch returns and MessagesService async unsubscribe stay isolated', async () => {
	const tracker = trackUnhandled()
	try {
		const fake = { onContent: () => ({ then: () => Promise.reject(new Error('prev-then-return')) }) }
		const watcher = new AntiDeleteWatcher(fake, () => {})
		fake.onContent(antiDeleteInfo({ text: 'hi' }))
		await settle()
		assert.equal(watcher.size, 1)
		assert.equal(tracker.count(), 0)
		watcher.stop()

		const fake2 = { onContent: undefined }
		const watcher2 = new AntiDeleteWatcher(fake2, () => ({ catch: () => Promise.reject(new Error('handler-catch-return')) }))
		fake2.onContent(antiDeleteInfo({ delete: { key: { chat: PEER, id: 'M1' } } }))
		await settle()
		assert.equal(watcher2.handlerErrorCount, 1)
		assert.equal(tracker.count(), 0)
		watcher2.stop()

		let unsubCalls = 0
		const h = makeService({
			unsub: async () => {
				unsubCalls += 1
				throw new Error('async-unsub')
			}
		})
		h.svc.dispose()
		await settle()
		assert.ok(unsubCalls >= 1)
		assert.equal(tracker.count(), 0)
	} finally {
		tracker.stop()
	}
})

// ---- HB-1004 addendum 77 -----------------------------------------------------

test('HB-1004 add. 77: shadow byteLength cannot evade the receive budget or fake rmrData', async () => {
	const rmrDataOf = async (content) => {
		const h = makeService()
		try {
			h.inject({
				tag: 'receipt',
				attrs: { type: 'mediaretry', id: 'MR1', from: PEER },
				content: [{ tag: 'rmr', attrs: {}, content }]
			})
			await settle()
			const update = h.events.media[0]?.updates?.[0] ?? {}
			return 'rmrData' in update ? update.rmrData.length : undefined
		} finally {
			h.svc.dispose()
		}
	}
	assert.equal(await rmrDataOf(new Uint8Array(5)), 5)
	assert.equal(await rmrDataOf(shadowByteLength(new Uint8Array(5), 0)), 5)
	assert.equal(await rmrDataOf(shadowByteLength(new Uint8Array(0), 5)), undefined)
	assert.equal(await rmrDataOf(new Uint8Array(0)), undefined)

	const h = makeService()
	try {
		h.inject({ tag: 'message', attrs: { from: PEER, id: 'Q1' }, content: shadowByteLength(new Uint8Array(9 * 1024 * 1024), 0) })
		h.inject({ tag: 'message', attrs: { from: PEER, id: 'Q2' }, content: 'x' })
		await settle()
		assert.ok(h.events.overflow.length >= 1, 'shadowed 9MiB stanza must charge the receive budget')
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-1004 addendum 78 -----------------------------------------------------

test('HB-1004 add. 78: shadow length cannot pass encrypt-result or audio gates', async () => {
	const peer = makeService({ signal: { encryptForPeer: async () => ({ kind: 'msg', body: shadowLength(new Uint8Array(0), 5) }) } })
	try {
		await assert.rejects(() => peer.svc.send(PEER, { text: 'hi' }), hasCode('signal/encrypt-failed'))
		assert.deepEqual(encLens(peer.sent), [])
	} finally {
		peer.svc.dispose()
	}

	const group = makeService({ signal: { encryptForGroup: async () => shadowLength(new Uint8Array(0), 5) } })
	try {
		await assert.rejects(
			() => group.svc.send(GROUP, { text: 'hi' }, { groupMembers: [PEER] }),
			hasCode('signal/encrypt-failed')
		)
		assert.ok(encLens(group.sent).every((len) => len > 0))
	} finally {
		group.svc.dispose()
	}

	const dist = makeService({
		signal: { createGroupSession: async () => ({ distributionMessage: shadowLength(new Uint8Array(0), 5), keyId: 1 }) }
	})
	try {
		await assert.rejects(
			() => dist.svc.send(GROUP, { text: 'hi' }, { groupMembers: [PEER] }),
			hasCode('signal/encrypt-failed')
		)
		assert.deepEqual(encLens(dist.sent), [])
	} finally {
		dist.svc.dispose()
	}

	let processorCalls = 0
	const normalizer = new AudioNormalizer(async () => {
		processorCalls += 1
		return new Uint8Array([1])
	})
	await assert.rejects(() => normalizer.normalizeAudio(shadowLength(new Uint8Array(0), 5)), hasCode('service/audio-normalize-invalid-audio'))
	assert.equal(processorCalls, 0)

	const badResult = new AudioNormalizer(async () => shadowLength(new Uint8Array(0), 5))
	await assert.rejects(() => badResult.normalizeAudio(new Uint8Array([1, 2, 3])), hasCode('service/audio-normalize-invalid-response'))

	const ok = await normalizer.normalizeAudio(new Uint8Array([1, 2, 3]))
	assert.deepEqual([...ok.audio], [1])
})

// ---- HB-982 addendum 28 ------------------------------------------------------

test('HB-982 add. 28: caller send/relay strings are length-capped', async () => {
	const h = makeService()
	try {
		await assert.rejects(() => h.svc.send(PEER, { text: 'hi' }, { messageId: 'A'.repeat(300) }), hasCode('messages/invalid-input'))
		await assert.rejects(() => h.svc.send(`${'1'.repeat(300)}@s.whatsapp.net`, { text: 'hi' }), hasCode('messages/invalid-input'))
		await assert.rejects(
			() => h.svc.send(GROUP, { text: 'hi' }, { groupMembers: [`${'1'.repeat(300)}@s.whatsapp.net`] }),
			hasCode('messages/invalid-input')
		)
		assert.equal(h.sent.length, 0)

		const sent = await h.svc.send(PEER, { text: 'hi' }, { messageId: 'M1' })
		assert.equal(sent.id, 'M1')
	} finally {
		h.svc.dispose()
	}

	assert.throws(() => validateBroadcastJidList([`${'9'.repeat(300)}@broadcast`]), hasCode('service/broadcast-invalid-list'))
	assert.deepEqual(validateBroadcastJidList(['123@broadcast']), ['123@broadcast'])
})

// ---- HB-676 addendum 47 ------------------------------------------------------

test('HB-676 add. 47: injected sleep then()-returning-rejected stays isolated in queue and backoff', async () => {
	const tracker = trackUnhandled()
	try {
		const thenReturnReject = () => ({
			then: (resolve) => {
				resolve()
				return Promise.reject(new Error('sleep-then-return'))
			}
		})

		let t = 0
		const queued = []
		const queue = new SendQueue(
			async (jid) => {
				queued.push(jid)
			},
			{
				minDelayMs: 1000,
				now: () => t,
				sleep: (ms) => {
					t += ms
					return thenReturnReject()
				}
			}
		)
		await queue.send(PEER, { text: 'a' })
		await queue.send(SELF, { text: 'b' })
		queue.dispose()
		assert.equal(queued.length, 2)
		await settle()
		assert.equal(tracker.count(), 0)

		let attempts = 0
		const h = makeService({
			sleep: () => thenReturnReject(),
			signal: {
				encryptForPeer: async () => {
					attempts += 1
					if (attempts === 1) {
						throw new SignalError('encrypt-failed', 'transient encrypt failure')
					}

					return { kind: 'msg', body: new Uint8Array([1]) }
				}
			}
		})
		try {
			const sent = await h.svc.send(PEER, { text: 'hi' })
			assert.ok(sent.id.length > 0)
			assert.ok(attempts >= 2)
		} finally {
			h.svc.dispose()
		}
		await settle()
		assert.equal(tracker.count(), 0)
	} finally {
		tracker.stop()
	}
})
