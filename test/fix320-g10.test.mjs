// fix320-g10.test.mjs — batch 3.0.20 group G10 regression tests:
// HB-676 addenda 49-75. A foreign thenable whose then() returns a
// rejected promise used to orphan that rejection at awaited and
// isolation boundaries across the tree (native assimilation
// discards the then() return value); injected pairing timers that
// throw stranded provisional credentials; a throwing sleep
// thenable probe killed the reconnect loop silently; async
// unsubscribes were discarded; and malformed injected-fetch
// shapes masqueraded as outages or burned download resume
// attempts. Every trial below asserts the operation still
// succeeds (or refuses structurally) with an unhandled-rejection
// delta of exactly zero.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import { deflateSync } from 'node:zlib'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'
import { FrameReassembler } from '../dist/esm/kernel/session/noise.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'
import { startFakeServer } from './helpers/fake-server.mjs'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { ReconnectTimer } from '../dist/esm/kernel/transport/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { IqClient } from '../dist/esm/services/iq.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { ChannelStatusService, makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import {
	AudioNormalizer,
	BroadcastRelay,
	KeepInChat,
	sendLocationButtonCard,
	sendStickerReaction,
	sendViewOnceText
} from '../dist/esm/services/relay-extras.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { buildSoundSticker, sendSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'
import { ServiceHost } from '../dist/esm/services/host.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'
import {
	makeAuthStateFromStore,
	MongoKeyValueStore,
	RedisKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so the base64 fixture pairs are genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const CHANNEL = '120363000000000001@newsletter'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const evil = (value) => ({
	then(resolve) {
		resolve(value)
		return Promise.reject(new Error('then-return'))
	}
})
const evilOf = (promise) => ({
	then(resolve, reject) {
		Promise.resolve(promise).then(resolve, reject)
		return Promise.reject(new Error('then-return'))
	}
})
const delta = async (fn) => {
	const before = unhandled
	const result = await fn()
	await settle()
	assert.equal(unhandled - before, 0, 'no orphaned rejection')
	return result
}
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content = []) => node('iq', { type: 'result' }, content)

// ---- messages harness -------------------------------------------------------

const plainProto = buildMessageProto({ text: 'hi' })
const pub = (fill) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 5
	bytes.fill(fill, 1)
	return bytes
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})
const makeMessages = (opts = {}) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plainProto,
		decryptFromGroup: async () => plainProto,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
	const sent = []
	const handlers = new Map()
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (sentNode) => {
			sent.push(sentNode)
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } }),
		...(opts.port ?? {})
	}
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', (event) => upserts.push(event.message))
	const store = {
		upsert: async () => {},
		get: async () => undefined,
		getInbound: async () => undefined,
		...(opts.store ?? {})
	}
	const svc = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.options ?? {})
	})
	svc.start()
	const inject = (injected) => {
		for (const handler of [...(handlers.get(injected.tag) ?? [])]) {
			handler(injected)
		}
	}
	return { svc, port, bus, sent, upserts, inject }
}
const encMessage = (id, from = PEER, type = 'msg') =>
	node('message', { id, from, t: '1700000000' }, [node('enc', { v: '2', type }, new Uint8Array([9, 9, 9]))])

// ---- HB-676 addendum 49 -----------------------------------------------------

test('HB-676 add. 49: a throwing pairing timer rolls the provisional credentials back', async () => {
	const identityPair = genuineB64Pair()
	const noisePair = genuineB64Pair()
	const freshCreds = () =>
		normalizeCredentials({
			identityKey: identityPair,
			noiseKey: noisePair,
			registrationId: 42
		})
	const pairingPort = {
		query: async () =>
			node('iq', { type: 'result' }, [
				node('link_code_companion_reg', { stage: 'companion_hello' }, [node('ref', {}, Buffer.from('ref-test-01'))])
			]),
		sendNode: () => {}
	}

	let current = freshCreds()
	let saves = 0
	let timerCalls = 0
	const manager = new PairingCodeManager({
		port: pairingPort,
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {
				saves += 1
			},
			isRegistered: () => false
		},
		setTimer: (fn, ms) => {
			timerCalls += 1
			if (timerCalls === 3) {
				throw new Error('timer-boom')
			}

			return setTimeout(fn, ms)
		},
		clearTimer: (handle) => clearTimeout(handle)
	})
	try {
		await assert.rejects(
			() => manager.requestPairingCode('628123456789'),
			(err) => err.code === 'session/pairing-timer-failed'
		)
		assert.equal(manager.hasPendingPairing, false)
		assert.equal(current.me, undefined, 'provisional identity rolled back')
		assert.equal(current.pairingCode, undefined, 'provisional code rolled back')
		assert.ok(saves >= 2, `provisional save and rollback save both landed, saves=${saves}`)
	} finally {
		await manager.dispose().catch(() => {})
	}

	// A clearTimer that throws inside the save bound must not
	// mislabel a landed save as a credentials failure.
	let current2 = freshCreds()
	const manager2 = new PairingCodeManager({
		port: pairingPort,
		host: {
			getCreds: () => current2,
			setCreds: (creds) => {
				current2 = creds
			},
			saveCreds: async () => {},
			isRegistered: () => false
		},
		// Fake handles: a throwing clearTimer over a real timer
		// would leave the 60s expiry armed and hang the runner.
		setTimer: () => ({}),
		clearTimer: () => {
			throw new Error('clear-boom')
		}
	})
	try {
		const code = await manager2.requestPairingCode('628123456789')
		assert.equal(code.length, 8)
		assert.equal(await manager2.cancelPairingCode(), true)
		assert.equal(manager2.hasPendingPairing, false)
		assert.equal(current2.me, undefined, 'cancel rolled the provisional identity back')
	} finally {
		await manager2.dispose().catch(() => {})
	}
})

// ---- HB-676 addendum 50 -----------------------------------------------------

test('HB-676 add. 50: a sleep whose then getter throws gives up observably', async () => {
	const giveUps = []
	let attempts = 0
	const throwingSleep = () => {
		const thenable = {}
		Object.defineProperty(thenable, 'then', {
			get() {
				throw new Error('then-getter-boom')
			}
		})
		return thenable
	}
	const manager = createReconnectManager({
		connect: () => {
			attempts += 1
			throw new Error('factory always fails')
		},
		sleep: throwingSleep,
		onGiveUp: (code) => giveUps.push(code)
	})
	try {
		await manager.start()
		await settle(120)
		assert.equal(giveUps.length, 1, 'the broken sleep surfaces as a give-up, not a silent death')
		assert.equal(manager.running, false)
		assert.ok(attempts >= 1)
	} finally {
		await manager.dispose()
	}
})

// ---- HB-676 addendum 51 -----------------------------------------------------

test('HB-676 add. 51: async unsubscribe rejections are settled by detach and teardown', async () => {
	await delta(async () => {
		const client = createClient({
			url: 'ws://rig.invalid',
			reconnect: { enabled: false },
			payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
			transportFactory: () => ({
				state: 'idle',
				connect: async () => {
					throw new Error('connect boom')
				},
				send: () => {},
				sendTracked: async () => {},
				close: async () => {},
				dispose: () => {},
				onData: () => () => Promise.reject(new Error('off-data')),
				onClose: () => () => evil(undefined),
				onError: () => () => Promise.reject(new Error('off-error'))
			})
		})
		await assert.rejects(client.connect())
		await client.end()
	})

	await delta(async () => {
		let closes = 0
		const manager = createReconnectManager({
			connect: () => ({
				events: {
					on: (event, handler) => {
						if (event === 'close') {
							closes += 1
							setTimeout(() => handler({ code: 500 }), 5)
						}

						return () => Promise.reject(new Error('manager-off'))
					}
				},
				connect: async () => {},
				end: async () => {}
			}),
			sleep: async () => {},
			maxAttempts: 1
		})
		await manager.start()
		await settle(120)
		await manager.dispose()
		assert.ok(closes >= 1)
	})
})

// ---- HB-676 addendum 52 -----------------------------------------------------

test('HB-676 add. 52: malformed injected-fetch shapes refuse structurally, not as outages', async () => {
	const plain = new Uint8Array([1, 2, 3])
	const hash = new Uint8Array(createHash('sha256').update(plain).digest())
	const req = { url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: hash, fileEncSha256: hash }
	const resp = (over = {}) => ({
		ok: true,
		status: 200,
		arrayBuffer: async () => plain.buffer.slice(0),
		headers: { get: () => null },
		...over
	})
	const trial = async (fetchFn) => {
		let fetches = 0
		const service = new MediaService({ query: async () => { throw new Error('no iq') } }, undefined, {
			fetch: async (...args) => {
				fetches += 1
				return fetchFn(...args)
			}
		})
		try {
			const result = await service.downloadMedia(req)
			return { ok: true, bytes: [...result], fetches }
		} catch (error) {
			return { ok: false, code: error && error.code, fetches }
		}
	}

	const nullResponse = await trial(async () => null)
	assert.equal(nullResponse.code, 'service/invalid-response')
	assert.equal(nullResponse.fetches, 1, 'a null response is not retried as an outage')

	const nullRead = await trial(async () =>
		resp({ body: { getReader: () => ({ read: async () => null, cancel: async () => {} }) } })
	)
	assert.equal(nullRead.code, 'service/download-failed')
	assert.equal(nullRead.fetches, 1, 'a null stream read does not burn the resume budget')

	const badHeaders = await trial(async () => resp({ headers: { get: 'not-a-function' } }))
	assert.equal(badHeaders.code, 'service/download-failed')

	const stringBuffer = await trial(async () => resp({ body: null, arrayBuffer: async () => 'bytes?' }))
	assert.equal(stringBuffer.code, 'service/download-failed')
	assert.equal(stringBuffer.fetches, 1)

	const healthy = await trial(async () => resp())
	assert.equal(healthy.ok, true)
	assert.deepEqual(healthy.bytes, [1, 2, 3])
})

// ---- HB-676 addendum 53 -----------------------------------------------------

test('HB-676 add. 53: then()-returning-rejected stays isolated at send await sites', async () => {
	await delta(async () => {
		const { svc } = makeMessages({ store: { upsert: () => evil(undefined) } })
		try {
			const sent = await svc.send(PEER, { text: 'hi' })
			assert.ok(sent.id.length > 0)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		const frames = []
		const { svc } = makeMessages({
			port: {
				sendNode: (sentNode) => {
					frames.push(sentNode)
					return evil(undefined)
				}
			}
		})
		try {
			const sent = await svc.send(PEER, { text: 'hi' })
			assert.ok(sent.id.length > 0)
			assert.ok(frames.length >= 1)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		const queue = new SendQueue(() => evil('sent-value'), {})
		try {
			assert.equal(await queue.send(PEER, { text: 'a' }), 'sent-value')
		} finally {
			queue.dispose()
		}
	})

	await delta(async () => {
		const relay = new BroadcastRelay({ send: () => evil({ id: 'B1' }) })
		const result = await relay.relay(['628222@broadcast'], { text: 'hi' })
		assert.deepEqual(result.delivered, ['628222@broadcast'])
		assert.deepEqual(result.failures, [])
	})
})

// ---- HB-676 addendum 54 -----------------------------------------------------

test('HB-676 add. 54: then()-returning-rejected stays isolated at version await sites', async () => {
	await delta(async () => {
		const chunks = [new TextEncoder().encode('"client_revision": 1056665999')]
		let index = 0
		const result = await fetchLatestWaWebVersion({
			timeoutMs: 1000,
			fetchImpl: () =>
				evil({
					ok: true,
					status: 200,
					text: async () => '',
					body: {
						getReader: () => ({
							read: () => evil(index < chunks.length ? { done: false, value: chunks[index++] } : { done: true, value: undefined }),
							cancel: async () => {}
						})
					}
				})
		})
		assert.equal(result.isLatest, true)
		assert.deepEqual(result.version, [2, 3000, 1056665999])
	})

	await delta(async () => {
		let written
		const store = createVersionStore({
			storage: {
				read: () => evil(JSON.stringify({ version: [2, 3000, 1056665813] })),
				write: (text) => {
					written = text
					return evil(undefined)
				}
			},
			fetchLatest: () => evil([2, 3000, 1056665999])
		})
		assert.deepEqual(await store.resolve(), [2, 3000, 1056665999])
		assert.equal(JSON.parse(written).version[2], 1056665999)
		// HB-1000 addendum 4: remembered() floors at the highest
		// version this process committed, so a storage read that
		// still answers the pre-write value cannot regress the
		// remembered version below the landed write.
		assert.deepEqual(await store.remembered(), [2, 3000, 1056665999])
	})
})

// ---- HB-676 addenda 55/62/69 (engine store wrapper) --------------------------

const evilStore = (methods) => {
	class EvilStore extends InMemorySignalStore {}
	for (const method of methods) {
		EvilStore.prototype[method] = function (...args) {
			return evilOf(InMemorySignalStore.prototype[method].call(this, ...args))
		}
	}

	return new EvilStore()
}

test('HB-676 add. 55: then()-returning-rejected stays isolated at SignalStore await sites', async () => {
	await delta(async () => {
		const provider = new EngineSignalProvider(
			evilStore(['loadSession', 'loadSignedPreKey', 'preKeyIds', 'loadSenderKeyState', 'saveSenderKeyState'])
		)
		assert.equal(await provider.peerSessionInfo('628222'), undefined)
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
		assert.ok(bundle.signedPreKey.keyId >= 1)
		await provider.createGroupSession('g55')
		const ciphertext = await provider.encryptForGroup('g55', new Uint8Array([1, 2, 3]))
		assert.ok(ciphertext.length > 0)
	})
})

test('HB-676 add. 56: then()-returning-rejected stays isolated at fokus-4 await sites', async () => {
	await delta(async () => {
		const iq = new IqClient({
			query: (sentNode) => {
				const child = Array.isArray(sentNode.content) ? sentNode.content[0] : undefined
				if (child?.tag === 'query') {
					return evil(iqResult([node('result', {}, JSON.stringify({ data: { probe: { ok: true } } }))]))
				}

				return evil(iqResult([]))
			}
		})
		const result = await iq.queryIq({ to: PEER, type: 'get', xmlns: 'probe' })
		assert.equal(result.tag, 'iq')
		assert.deepEqual(await iq.queryMex({}, 'qid', 'probe'), { ok: true })
	})

	await delta(async () => {
		let patches = 0
		const chats = new ChatsService(
			{ onNode: () => () => {}, query: async () => iqResult([]) },
			undefined,
			{
				applyPatch: () => {
					patches += 1
					return evil(undefined)
				}
			}
		)
		await chats.chatModify(PEER, { archive: true })
		assert.equal(patches, 1)
	})

	await delta(async () => {
		const newsletter = new NewsletterService({
			onNode: () => () => {},
			query: () => evil(iqResult([node('result', {}, JSON.stringify({ data: { xwa2_newsletter_join_v2: { id: '111@newsletter' } } }))]))
		})
		const outcomes = await newsletter.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], {
			sleep: () => evil(undefined),
			delayMs: 1
		})
		assert.equal(outcomes.length, 2)
		assert.equal(outcomes[0].ok, true)

		const forwarded = await newsletter.sendForwardChannel(
			CHANNEL,
			{ extendedText: { text: 'halo' } },
			{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' },
			{ send: () => evil({ id: 'F1' }) }
		)
		assert.deepEqual(forwarded, { id: 'F1' })
	})

	await delta(async () => {
		let callbacks = 0
		let notificationsHandler
		const notifications = new NotificationsService(
			{
				onNode: (tag, handler) => {
					notificationsHandler = handler
					return () => {}
				},
				query: async () => iqResult([])
			},
			new TypedBus(),
			{
				onPreKeyCountLow: () => {
					callbacks += 1
					return evil(undefined)
				}
			}
		)
		notifications.start()
		notificationsHandler(
			node('notification', { id: 'N-ENC-1', from: 's.whatsapp.net', type: 'encrypt' }, [node('count', { value: '3' })])
		)
		await settle()
		notifications.dispose()
		assert.equal(callbacks, 1)
	})
})

// ---- HB-676 addendum 57 -----------------------------------------------------

const webpBytes = () => {
	const bits = 0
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
// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const uploadedDescriptor = (bytes, mediaType = 'sticker') => ({
	url: 'https://mmg.whatsapp.net/v/x',
	directPath: '/v/x',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(3), mediaType, bytes),
	mediaKey: new Uint8Array(32).fill(3)
})

test('HB-676 add. 57: then()-returning-rejected stays isolated at media port await sites', async () => {
	await delta(async () => {
		const built = await buildSticker((bytes) => evil(uploadedDescriptor(bytes)), webpBytes())
		assert.equal(built.content.sticker.url, 'https://mmg.whatsapp.net/v/x')
	})

	await delta(async () => {
		let sends = 0
		const built = await sendSticker(
			{
				send: () => {
					sends += 1
					return evil({ id: 'S1' })
				}
			},
			PEER,
			webpBytes(),
			async (bytes) => uploadedDescriptor(bytes)
		)
		assert.equal(sends, 1)
		assert.ok(built.protoBytes.length > 0)
	})

	await delta(async () => {
		const built = await buildSoundSticker((bytes, mediaType) => evil(uploadedDescriptor(bytes, mediaType)), webpBytes(), oggAudio())
		assert.ok(built.protoBytes.length > 0)
	})

	await delta(async () => {
		let sends = 0
		await sendSoundSticker(
			{
				send: () => {
					sends += 1
					return evil({ id: 'SS1' })
				}
			},
			PEER,
			webpBytes(),
			oggAudio(),
			(bytes, mediaType) => evil(uploadedDescriptor(bytes, mediaType))
		)
		assert.equal(sends, 1)
	})

	await delta(async () => {
		// The stored copy lacks media credentials, so the
		// sufficiency gate re-fetches through getMessage; both
		// that port and the download port return evil thenables.
		const complete = {
			chatId: PEER,
			id: 'V1',
			fromMe: false,
			content: {
				image: {
					url: 'https://mmg.whatsapp.net/v/once',
					mediaKey: new Uint8Array(32).fill(4),
					fileSha256: new Uint8Array(32).fill(5),
					fileEncSha256: new Uint8Array(32).fill(6),
					viewOnce: true
				}
			}
		}
		const insufficient = {
			chatId: PEER,
			id: 'V1',
			fromMe: false,
			content: {
				image: { url: 'https://mmg.whatsapp.net/v/once', viewOnce: true }
			}
		}
		let refetches = 0
		const downloader = new ViewOnceDownloader(() => evil(new Uint8Array([7, 8, 9])), {
			getMessage: () => {
				refetches += 1
				return evil(complete)
			}
		})
		const result = await downloader.downloadViewOnce(insufficient)
		assert.equal(refetches, 1)
		assert.deepEqual([...result.data], [7, 8, 9])
	})

	await delta(async () => {
		const plain = new Uint8Array([1, 2, 3])
		const hash = new Uint8Array(createHash('sha256').update(plain).digest())
		const service = new MediaService({ query: async () => { throw new Error('no iq') } }, undefined, {
			fetch: () =>
				evil({
					ok: true,
					status: 200,
					arrayBuffer: async () => plain.buffer.slice(0),
					headers: { get: () => null }
				})
		})
		const result = await service.downloadMedia({
			url: 'https://mmg.whatsapp.net/x',
			mediaType: 'image',
			fileSha256: hash,
			fileEncSha256: hash
		})
		assert.deepEqual([...result], [1, 2, 3])
	})
})

// ---- HB-676 addendum 58 -----------------------------------------------------

test('HB-676 add. 58: then()-returning-rejected stays isolated at auth backend await sites', async () => {
	await delta(async () => {
		const backing = new Map()
		const auth = makeAuthStateFromStore({
			get: (key) => evil(backing.get(key)),
			set: (key, value) => {
				backing.set(key, value)
				return evil(undefined)
			},
			delete: (key) => {
				backing.delete(key)
				return evil(undefined)
			},
			list: (prefix) => evil([...backing.keys()].filter((key) => key.startsWith(prefix)))
		})
		const provider = new EngineSignalProvider(auth.signalStore)
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
		assert.ok(bundle.signedPreKey.keyId >= 1)
		await auth.clearAll()
		assert.equal(backing.size, 0)
		auth.dispose()
	})

	await delta(async () => {
		const rows = new Map()
		const sql = new SqlKeyValueStore(
			{
				execute: (sqlText, params) => {
					if (sqlText.startsWith('INSERT')) {
						rows.set(params[0], params[1])
					} else if (sqlText.startsWith('DELETE')) {
						rows.delete(params[0])
					}

					return evil(undefined)
				},
				query: (sqlText, params) => {
					// HB-982 addendum 91: the list query filters
					// by an escaped LIKE pattern in SQL — emulate
					// the pattern match like a real engine.
					if (sqlText.includes('LIKE')) {
						const prefix = String(params[0]).replace(/%$/, '').replace(/\\(.)/g, '$1')
						return evil([...rows.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ k })))
					}

					if (sqlText.includes('WHERE')) {
						const value = rows.get(params[0])
						return evil(value === undefined ? [] : [{ k: params[0], v: value }])
					}

					return evil([...rows.keys()].map((k) => ({ k })))
				}
			},
			'sqlite'
		)
		await sql.set('k1', 'v1')
		assert.equal(await sql.get('k1'), 'v1')
		assert.deepEqual(await sql.list('k'), ['k1'])
		await sql.delete('k1')
		assert.equal(await sql.get('k1'), undefined)
	})

	await delta(async () => {
		const docs = new Map()
		const mongo = new MongoKeyValueStore({
			findOne: (filter) => evil(docs.has(filter._id) ? { _id: filter._id, value: docs.get(filter._id) } : null),
			updateOne: (filter, update) => {
				docs.set(filter._id, update.$set.value)
				return evil({ acknowledged: true, matchedCount: 0, upsertedCount: 1 })
			},
			deleteOne: (filter) => {
				docs.delete(filter._id)
				return evil({ acknowledged: true, deletedCount: 1 })
			},
			find: () => ({ toArray: () => evil([...docs.keys()].map((_id) => ({ _id }))) })
		})
		await mongo.set('k1', 'v1')
		assert.equal(await mongo.get('k1'), 'v1')
		assert.deepEqual(await mongo.list('k'), ['k1'])
		await mongo.delete('k1')
		assert.equal(await mongo.get('k1'), undefined)
	})

	await delta(async () => {
		const values = new Map()
		const redis = new RedisKeyValueStore({
			get: (key) => evil(values.has(key) ? values.get(key) : null),
			set: (key, value) => {
				values.set(key, value)
				return evil('OK')
			},
			del: (key) => {
				values.delete(key)
				return evil(1)
			},
			keys: () => evil([...values.keys()])
		})
		await redis.set('k1', 'v1')
		assert.equal(await redis.get('k1'), 'v1')
		assert.deepEqual(await redis.list('k'), ['k1'])
		await redis.delete('k1')
		assert.equal(await redis.get('k1'), undefined)
	})
})

// ---- HB-676 addendum 59 -----------------------------------------------------

test('HB-676 add. 59: then()-returning-rejected stays isolated at receive await sites', async () => {
	await delta(async () => {
		const { svc, inject, upserts } = makeMessages({
			signal: { decryptFromPeer: () => evil(plainProto) },
			store: {
				getInbound: () => evil(undefined),
				upsert: () => evil(undefined)
			}
		})
		try {
			inject(encMessage('R59'))
			await settle(120)
			assert.equal(upserts.length, 1)
			assert.equal(upserts[0].id, 'R59')
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		let distributions = 0
		const distributionProto = buildMessageProto({
			senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([9, 9, 9]) }
		})
		const { svc, inject, upserts } = makeMessages({
			signal: {
				decryptFromPeer: () => evil(distributionProto),
				processGroupDistribution: () => {
					distributions += 1
					return evil(undefined)
				}
			}
		})
		try {
			// A sender-key distribution rides inside a decrypted
			// 1:1 proto; processing it must stay isolated.
			inject(encMessage('D59'))
			await settle(120)
			assert.equal(distributions, 1)
			assert.equal(upserts.length, 1)
			assert.ok('senderKeyDistribution' in upserts[0].content)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		const botSecret = new Uint8Array(32).fill(7)
		const { svc, inject, bus } = makeMessages({
			options: { botMessageSecret: () => evil(botSecret) }
		})
		const announcements = []
		bus.on('messages.meta-ai', (event) => announcements.push(event))
		try {
			inject(node('message', { from: PEER, id: 'BOT59', type: 'text' }, [
				node('msmsg', {}, encryptMsmsgBotMessage({
					plaintext: buildMessageProto({ text: 'bot says hi' }),
					secret: botSecret,
					iv: new Uint8Array(12).fill(3),
					messageId: 'BOT59',
					targetJid: SELF
				}))
			]))
			await settle(120)
			assert.equal(announcements.length, 1)
			assert.equal(announcements[0].payload.text, 'bot says hi')
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		const notification = new ProtoWriter()
			.bytesField(1, new Uint8Array(32).fill(1))
			.varintField(2, 1234)
			.bytesField(3, new Uint8Array(32).fill(2))
			.stringField(5, '/mms/md-app-state/abc')
			.varintField(6, 3)
			.varintField(7, 2)
			.varintField(9, 55)
			.finish()
		const key = new ProtoWriter().stringField(1, SELF).varintField(2, 1).stringField(3, 'P59').finish()
		const protocol = new ProtoWriter().bytesField(1, key).varintField(2, 5).bytesField(6, notification).finish()
		const historyProto = new ProtoWriter().bytesField(12, protocol).finish()
		let handledNotifications = 0
		const { svc, inject, sent } = makeMessages({
			signal: { decryptFromPeer: () => evil(historyProto) },
			options: {
				historySyncProcessor: {
					handleNotification: () => {
						handledNotifications += 1
						return evil(true)
					}
				}
			}
		})
		try {
			inject(encMessage('H59'))
			await settle(120)
			assert.equal(handledNotifications, 1)
			assert.ok(sent.some((frame) => frame.tag === 'receipt'), 'handled notification is receipted')
		} finally {
			svc.dispose()
		}
	})
})

// ---- HB-676 addendum 60 -----------------------------------------------------

test('HB-676 add. 60: then()-returning-rejected stays isolated at send/relay await sites', async () => {
	await delta(async () => {
		const { svc } = makeMessages({
			signal: {
				encryptForPeer: () => evil({ kind: 'msg', body: new Uint8Array([1]) }),
				encryptForGroup: () => evil(new Uint8Array([1])),
				createGroupSession: () => evil({ keyId: 1, distributionMessage: new Uint8Array([1]) })
			},
			store: { get: () => evil(undefined) }
		})
		try {
			const direct = await svc.send(PEER, { text: 'hi' })
			assert.ok(direct.id.length > 0)
			const group = await svc.send(GROUP, { text: 'hi group' }, { groupMembers: [PEER] })
			assert.ok(group.id.length > 0)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		const keep = new KeepInChat({ setKept: () => evil(undefined) })
		const kept = await keep.keepMessage({ chat: PEER, id: 'K1' })
		assert.equal(kept.keep, true)
	})

	await delta(async () => {
		const built = await sendViewOnceText(() => evil(undefined), PEER, 'secret')
		assert.ok(built.protoBytes.length > 0)
	})

	await delta(async () => {
		const normalizer = new AudioNormalizer(() => evil(new Uint8Array([1, 2, 3, 4])))
		const result = await normalizer.normalizeAudio(new Uint8Array([9, 9]))
		assert.deepEqual([...result.audio], [1, 2, 3, 4])
	})
})

// ---- HB-676 addendum 61 -----------------------------------------------------

test('HB-676 add. 61: then()-returning-rejected stays isolated at socket/pairing await sites', async () => {
	await delta(async () => {
		const giveUps = []
		const manager = createReconnectManager({
			versionProvider: () => evil([2, 3000, 1056665999]),
			connect: () => evil({
				events: { on: () => () => {} },
				connect: () => evil(undefined),
				end: () => evil(undefined)
			}),
			onGiveUp: (code) => giveUps.push(code)
		})
		await manager.start()
		await settle(60)
		await manager.dispose()
		assert.deepEqual(giveUps, [])
	})

	await delta(async () => {
		const host = new ServiceHost()
		let starts = 0
		let disposes = 0
		host.register({
			name: 'probe-service',
			start: () => {
				starts += 1
				return evil(undefined)
			},
			dispose: () => {
				disposes += 1
				return evil(undefined)
			}
		})
		assert.deepEqual(await host.startAll(), [])
		assert.deepEqual(await host.disposeAll(), [])
		assert.equal(starts, 1)
		assert.equal(disposes, 1)
	})

	await delta(async () => {
		const identityPair = genuineB64Pair()
		const noisePair = genuineB64Pair()
		let current = normalizeCredentials({
			identityKey: identityPair,
			noiseKey: noisePair,
			registrationId: 42
		})
		const manager = new PairingCodeManager({
			port: {
				query: () =>
					evil(
						node('iq', { type: 'result' }, [
							node('link_code_companion_reg', { stage: 'companion_hello' }, [node('ref', {}, Buffer.from('ref-test-01'))])
						])
					),
				sendNode: () => {}
			},
			host: {
				getCreds: () => current,
				setCreds: (creds) => {
					current = creds
				},
				saveCreds: () => evil(undefined),
				isRegistered: () => false
			}
		})
		try {
			const code = await manager.requestPairingCode('628123456789')
			assert.equal(code.length, 8)
			assert.equal(await manager.cancelPairingCode(), true)
		} finally {
			await manager.dispose().catch(() => {})
		}
	})
})

// ---- HB-676 addendum 62 -----------------------------------------------------

test('HB-676 add. 62: then()-returning-rejected stays isolated at identity/prekey store sites', async () => {
	await delta(async () => {
		const provider = new EngineSignalProvider(
			evilStore(['loadIdentity', 'loadRegistrationId', 'savePreKey', 'saveSignedPreKey', 'saveIdentity'])
		)
		const identity = await provider.identityKeyPair()
		assert.ok(identity.publicKey.length > 0)
		assert.ok((await provider.registrationId()) > 0)
		const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 2 })
		assert.equal(bundle.preKeys.length, 2)
	})
})

// ---- HB-676 addendum 63 -----------------------------------------------------

test('HB-676 add. 63: then()-returning-rejected stays isolated at direct port.query sites', async () => {
	await delta(async () => {
		const newsletter = new NewsletterService({
			onNode: () => () => {},
			query: () => evil(iqResult([]))
		})
		await newsletter.reactToMessage(CHANNEL, 'msg-1', '❤️')
	})

	await delta(async () => {
		// The patcher's applyPatchOnce port.query is the site
		// under test; keys are supplied so the patch computes.
		const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
		const port = {
			onNode: () => () => {},
			query: () => evil(iqResult([]))
		}
		const patcher = new AppStatePatcher(port, {
			keys: () => ({
				keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
				indexKey: seed('index'),
				valueEncryptionKey: seed('enc'),
				valueMacKey: seed('vmac'),
				snapshotMacKey: seed('smac'),
				patchMacKey: seed('pmac')
			})
		})
		const chats = new ChatsService(port, undefined, patcher)
		await chats.chatModify(PEER, { archive: true })
	})
})

// ---- HB-676 addendum 64 -----------------------------------------------------

test('HB-676 add. 64: then()-returning-rejected stays isolated at photo/voice port sites', async () => {
	await delta(async () => {
		const service = new PhotoReactions({
			// HB-1018 addendum 86 fixture amendment: the
			// descriptor carries a mediaKey, as the encoder
			// refuses keyless media.
			upload: (bytes) => evil({ url: 'https://mmg.whatsapp.net/v/x', mimetype: 'image/webp', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) }),
			send: () => evil(undefined),
			convertToSticker: () => evil(webpBytes()),
			sleep: () => evil(undefined)
		})
		try {
			const sent = await service.sendStickerReaction({ chat: PEER, id: 'm1' }, [webpBytes(), new Uint8Array([1, 2, 3])], {
				count: 2,
				delayMs: 1
			})
			assert.equal(sent, 2)
		} finally {
			service.dispose()
		}
	})

	await delta(async () => {
		const voice = new VoiceRecognitionService({
			recognize: () => evil({ text: 'halo dunia', confidence: 0.9 })
		})
		const result = await voice.recognize({ audio: new Uint8Array([1, 2, 3]), sampleRate: 16000 })
		assert.equal(result.text, 'halo dunia')
	})
})

// ---- HB-676 addendum 65 -----------------------------------------------------

test('HB-676 add. 65: then()-returning-rejected stays isolated at backend write/list sites', async () => {
	// The write/list halves of the four backends are exercised
	// end-to-end in the add. 58 trial above; this trial pins the
	// SQL execute path (set/delete) and the mongo cursor list on
	// their own so a regression in either wrapper fails here.
	await delta(async () => {
		const rows = new Map()
		let executes = 0
		const sql = new SqlKeyValueStore(
			{
				execute: (sqlText, params) => {
					executes += 1
					if (sqlText.startsWith('INSERT')) {
						rows.set(params[0], params[1])
					} else if (sqlText.startsWith('DELETE')) {
						rows.delete(params[0])
					}

					return evil(undefined)
				},
				query: () => evil([...rows.keys()].map((k) => ({ k })))
			},
			'postgres'
		)
		await sql.set('a', '1')
		await sql.set('b', '2')
		assert.deepEqual((await sql.list('')).sort(), ['a', 'b'])
		await sql.delete('a')
		assert.deepEqual(await sql.list(''), ['b'])
		assert.ok(executes >= 3)
	})

	await delta(async () => {
		const docs = new Map([['x', '1']])
		const mongo = new MongoKeyValueStore({
			findOne: async () => null,
			updateOne: () => evil({ acknowledged: true, matchedCount: 1, upsertedCount: 0 }),
			deleteOne: () => evil({ acknowledged: true, deletedCount: 1 }),
			find: () => ({ toArray: () => evil([...docs.keys()].map((_id) => ({ _id }))) })
		})
		await mongo.set('x', '2')
		assert.deepEqual(await mongo.list(''), ['x'])
		await mongo.delete('x')
	})
})

// ---- HB-676 addendum 66 -----------------------------------------------------

test('HB-676 add. 66: then()-returning-rejected stays isolated at receive/retry residu sites', async () => {
	await delta(async () => {
		const { svc, inject, upserts } = makeMessages({
			signal: { decryptFromGroup: () => evil(plainProto) }
		})
		try {
			inject(node('message', { id: 'G66', from: GROUP, participant: PEER, t: '1700000000' }, [
				node('enc', { v: '2', type: 'skmsg' }, new Uint8Array([9, 9, 9]))
			]))
			await settle(120)
			assert.equal(upserts.length, 1)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		let resets = 0
		const { svc, inject } = makeMessages({
			signal: {
				decryptFromPeer: async () => {
					throw new SignalError('decrypt-failed', 'decrypt failed')
				},
				resetPeer: () => {
					resets += 1
					return evil(undefined)
				},
				ownPreKeyBundle: () => evil(goodBundle()),
				identityKeyPair: () => evil({ publicKey: pub(12) }),
				registrationId: () => evil(4242)
			}
		})
		try {
			// Three consecutive decrypt failures escalate to a
			// session reset plus a retry receipt built from the
			// own bundle/identity/registration reads.
			for (const id of ['X1', 'X2', 'X3']) {
				inject(encMessage(id))
				await settle(80)
			}

			assert.ok(resets >= 1, `escalation reset ran, resets=${resets}`)
		} finally {
			svc.dispose()
		}
	})
})

// ---- HB-676 addendum 67 -----------------------------------------------------

test('HB-676 add. 67: then()-returning-rejected stays isolated at send/relay residu sites', async () => {
	await delta(async () => {
		let bundles = 0
		let encrypts = 0
		const { svc } = makeMessages({
			signal: {
				// The peer bundle is processed only after a
				// no-session encrypt failure (the send retry
				// path), so fail once that way, then succeed.
				encryptForPeer: async () => {
					encrypts += 1
					// HB-1045: the canonical slot and the legacy bare-name probe both miss before the bundle path.
					if (encrypts <= 2) {
						throw new SignalError('encrypt-failed', 'No session record')
					}

					return { kind: 'msg', body: new Uint8Array([1]) }
				},
				processPeerBundle: () => {
					bundles += 1
					return evil(undefined)
				}
			},
			store: { getInbound: () => evil(undefined) }
		})
		try {
			const sent = await svc.send(PEER, { text: 'hi' }, { peerBundle: goodBundle() })
			assert.ok(sent.id.length > 0)
			assert.equal(bundles, 1)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		let attempts = 0
		const { svc } = makeMessages({
			signal: {
				encryptForPeer: async () => {
					attempts += 1
					if (attempts === 1) {
						throw new SignalError('encrypt-failed', 'transient encrypt failure')
					}

					return { kind: 'msg', body: new Uint8Array([1]) }
				}
			},
			options: { sleep: () => evil(undefined) }
		})
		try {
			const sent = await svc.send(PEER, { text: 'hi' })
			assert.ok(sent.id.length > 0)
			assert.ok(attempts >= 2)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		let calls = 0
		const result = await sendLocationButtonCard(
			{
				send: () => {
					calls += 1
					return evil({ id: `L${calls}` })
				}
			},
			PEER,
			{ latitude: 1, longitude: 2, name: 'x' }
		)
		assert.equal(calls, 2)
		assert.ok(result.location !== undefined)
	})

	await delta(async () => {
		let t = 1000
		const queue = new SendQueue(async () => 'ok', {
			minDelayMs: 100,
			now: () => t,
			sleep: (ms) => {
				t += ms
				return evil(undefined)
			}
		})
		try {
			assert.equal(await queue.send(PEER, { text: 'a' }), 'ok')
			assert.equal(await queue.send(PEER, { text: 'b' }), 'ok')
		} finally {
			queue.dispose()
		}
	})
})

// ---- HB-676 addendum 68 -----------------------------------------------------

test('HB-676 add. 68: then()-returning-rejected stays isolated at isolation-wrapper sites', async () => {
	await delta(async () => {
		let timeouts = 0
		const reassembler = new FrameReassembler({
			partialFrameTimeoutMs: 30,
			onPartialFrameTimeout: () => {
				timeouts += 1
				return evil(undefined)
			}
		})
		try {
			// A 100-byte frame header with only 10 payload bytes:
			// a partial frame under its reassembly deadline.
			const chunk = new Uint8Array(13)
			chunk[2] = 100
			reassembler.push(chunk)
			await settle(120)
			assert.equal(timeouts, 1)
		} finally {
			reassembler.dispose()
		}
	})

	await delta(async () => {
		let calls = 0
		const timer = new ReconnectTimer({ baseMs: 10 }, () => {
			calls += 1
			return evil(undefined)
		})
		try {
			timer.schedule()
			await settle(120)
			assert.equal(calls, 1)
		} finally {
			timer.stop()
		}
	})

	await delta(async () => {
		const bus = new TypedBus(() => evil(undefined))
		let handled = 0
		bus.on('probe.event', () => {
			handled += 1
			return evil(undefined)
		})
		bus.on('probe.event', () => {
			throw new Error('listener boom')
		})
		bus.emit('probe.event', {})
		await settle()
		assert.equal(handled, 1)
		bus.dispose()
	})

	await delta(async () => {
		let sockets = 0
		const manager = createReconnectManager({
			connect: () => ({
				events: { on: () => () => {} },
				connect: async () => {},
				end: async () => {}
			}),
			onSocket: () => {
				sockets += 1
				return evil(undefined)
			},
			sleep: () => evil(undefined)
		})
		await manager.start()
		await settle(60)
		await manager.dispose()
		assert.equal(sockets, 1)
	})

	await delta(async () => {
		let written
		const store = createVersionStore({
			storage: {
				read: async () => undefined,
				write: (text) => {
					written = text
					return evil(undefined)
				}
			},
			fetchLatest: async () => [2, 3000, 1056665999]
		})
		assert.deepEqual(await store.resolve(), [2, 3000, 1056665999])
		assert.equal(JSON.parse(written).version[2], 1056665999)
	})
})

// ---- HB-676 addendum 69 -----------------------------------------------------

test('HB-676 add. 69: then()-returning-rejected stays isolated at signal store residu sites', async () => {
	await delta(async () => {
		const alice = new EngineSignalProvider(new InMemorySignalStore())
		const bob = new EngineSignalProvider(
			evilStore([
				'saveRegistrationId',
				'signedPreKeyIds',
				'savePreKeyHighWater',
				'loadPeerIdentity',
				'savePeerIdentity',
				'loadRetiredSenderKeyIds'
			])
		)
		await bob.identityKeyPair()
		await bob.ownPreKeyBundle({ oneTimeCount: 1 })
		const bundleFor = async (provider) => {
			const identity = await provider.identityKeyPair()
			const registrationId = await provider.registrationId()
			const signed = await provider.generateSignedPreKey(1)
			const preKeys = await provider.generatePreKeys(1, 1)
			const first = preKeys[0]
			return {
				registrationId,
				identityKey: identity.publicKey,
				signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
				oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
			}
		}
		await bob.processPeerBundle('628111', await bundleFor(alice))
		const ciphertext = await bob.encryptForPeer('628111', new Uint8Array([1, 2, 3]))
		assert.ok(ciphertext.body.length > 0)
		await bob.createGroupSession('g69')
		const groupCiphertext = await bob.encryptForGroup('g69', new Uint8Array([4, 5]))
		assert.ok(groupCiphertext.length > 0)
	})
})

// ---- HB-676 addendum 70 -----------------------------------------------------

test('HB-676 add. 70: then()-returning-rejected stays isolated at fokus-4 residu sites', async () => {
	await delta(async () => {
		const sender = makeNewsletterStatusSender({
			sendNode: () => {},
			query: () => evil(node('iq', { type: 'result', id: 'ack-70' }))
		})
		const ack = await sender.reactToStatus({ jid: CHANNEL, serverId: '42', reaction: '❤️' })
		assert.equal(ack.id, 'ack-70')
	})

	await delta(async () => {
		const sentNodes = []
		const service = new ChannelStatusService(
			{
				sendNode: (sentNode) => { sentNodes.push(sentNode) }, // fix2017: void ack; push() number is a refused primitive ack
				query: async () => iqResult([])
			},
			() => evil({ id: CHANNEL, viewerRole: 'OWNER' })
		)
		const result = await service.postStatus({ jid: CHANNEL, content: { text: 'status' } })
		assert.ok(result !== undefined)
		assert.ok(sentNodes.length >= 1)
	})

	await delta(async () => {
		const voter = new NewsletterVotePoll(() => evil({ acknowledged: true }))
		const receipt = await voter.vote(CHANNEL, { serverId: '42', options: ['Yes'] })
		assert.deepEqual(receipt.options, ['Yes'])
	})

	await delta(async () => {
		const bus = new TypedBus()
		const sets = []
		bus.on('messaging-history.set', (payload) => sets.push(payload))
		const doc = new ProtoWriter().varintField(1, 3).varintField(5, 1).varintField(6, 80).finish()
		const service = new HistorySyncService({
			bus,
			downloader: { downloadMedia: () => evil(deflateSync(doc)) }
		})
		try {
			const ok = await service.handleNotification({
				notification: { syncType: 3, directPath: '/mms/md-app-state/xyz' },
				fromMe: true
			})
			assert.equal(ok, true)
			assert.equal(sets.length, 1)
			assert.equal(sets[0].progress, 80)
		} finally {
			service.dispose()
		}
	})
})

// ---- HB-676 addendum 71 -----------------------------------------------------

test('HB-676 add. 71: a reader.read then()-returning-rejected stays isolated in bodyWithTimeout', async () => {
	await delta(async () => {
		const plain = new Uint8Array([1, 2, 3])
		const hash = new Uint8Array(createHash('sha256').update(plain).digest())
		let reads = 0
		const service = new MediaService({ query: async () => { throw new Error('no iq') } }, undefined, {
			fetch: async () => ({
				ok: true,
				status: 200,
				headers: { get: () => null },
				body: {
					getReader: () => ({
						read: () => {
							reads += 1
							return evil(reads === 1 ? { done: false, value: plain } : { done: true, value: undefined })
						},
						cancel: async () => {}
					})
				},
				arrayBuffer: async () => plain.buffer.slice(0)
			})
		})
		const result = await service.downloadMedia({
			url: 'https://mmg.whatsapp.net/x',
			mediaType: 'image',
			fileSha256: hash,
			fileEncSha256: hash
		})
		assert.deepEqual([...result], [1, 2, 3])
		assert.equal(reads, 2)
	})
})

// ---- HB-676 addendum 72 -----------------------------------------------------

test('HB-676 add. 72: then()-returning-rejected stays isolated at onEvict and enforceCap sites', async () => {
	await delta(async () => {
		const evicted = []
		const map = new BoundedMap({
			maxEntries: 2,
			onEvict: (key) => {
				evicted.push(key)
				return evil(undefined)
			}
		})
		map.set('a', 1)
		map.set('b', 2)
		map.set('c', 3)
		assert.deepEqual(evicted, ['a'])
		assert.equal(map.get('c'), 3)
	})

	await delta(async () => {
		const backing = new Map()
		const evictions = []
		const auth = makeAuthStateFromStore(
			{
				get: async (key) => backing.get(key),
				set: async (key, value) => {
					backing.set(key, value)
				},
				delete: (key) => {
					backing.delete(key)
					return evil(undefined)
				},
				list: async (prefix) => [...backing.keys()].filter((key) => key.startsWith(prefix))
			},
			{
				onEvict: (eviction) => {
					evictions.push(eviction)
					return evil(undefined)
				}
			}
		)
		try {
			// Seed the signed-pre-key collection at its 1000 cap
			// directly in the backing store; one more real save
			// crosses the cap, driving an enforceCap deletion
			// (evil) and the adapter eviction hook (evil).
			for (let id = 1; id <= 1000; id += 1) {
				backing.set(`default:signed-pre-key:${id}`, 'seeded')
			}

			const minter = new EngineSignalProvider(new InMemorySignalStore())
			const record = await minter.generateSignedPreKey(1001)
			await auth.signalStore.saveSignedPreKey(record)
			assert.ok(evictions.length > 0, 'adapter evictions were notified')
			assert.equal(backing.has('default:signed-pre-key:1001'), true)
			assert.equal(backing.has('default:signed-pre-key:1'), false, 'oldest signed pre-key evicted')
		} finally {
			auth.dispose()
		}
	})
})

// ---- HB-676 addendum 73 -----------------------------------------------------

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}
const retryReceipt = (id) =>
	node('receipt', { from: PEER, id, type: 'retry' }, [
		node('registration', {}, beBytes(4242, 4)),
		node('keys', {}, [
			node('type', {}, new Uint8Array([5])),
			node('identity', {}, new Uint8Array(32).fill(7)),
			node('skey', {}, [
				node('id', {}, beBytes(1, 3)),
				node('value', {}, new Uint8Array(32).fill(8)),
				node('signature', {}, new Uint8Array(64).fill(9))
			]),
			node('prekey', {}, [node('id', {}, beBytes(2, 3)), node('value', {}, new Uint8Array(32).fill(10))])
		])
	])

test('HB-676 add. 73: then()-returning-rejected stays isolated at receive/retry residu sites', async () => {
	await delta(async () => {
		let bundles = 0
		const { svc, inject } = makeMessages({
			signal: {
				processPeerBundle: () => {
					bundles += 1
					return evil(undefined)
				},
				peerSessionInfo: () => evil({ registrationId: 4242, baseKey: Buffer.from(new Uint8Array(32).fill(7)).toString('base64') })
			}
		})
		try {
			await svc.send(PEER, { text: 'keluar' }, { messageId: 'M73' })
			inject(retryReceipt('M73'))
			await settle(120)
			assert.ok(bundles >= 1, `retry bundle injected, bundles=${bundles}`)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		let resets = 0
		let storedMessage
		const { svc, inject } = makeMessages({
			signal: {
				peerSessionInfo: async () => ({ registrationId: 9999, baseKey: 'stale' }),
				resetPeer: () => {
					resets += 1
					return evil(undefined)
				}
			},
			// The retry handler only reaches the staleness checks
			// when the sent message is found in the store; the
			// not-in-store branch returns after bundle injection.
			store: {
				upsert: async (chatId, message) => {
					storedMessage = message
				},
				get: async () => storedMessage
			}
		})
		try {
			await svc.send(PEER, { text: 'keluar' }, { messageId: 'M73B' })
			// A bundle-less retry receipt: the stale-registration
			// reset only runs when the receipt carries no bundle
			// to inject (a bundled receipt rebuilds by injection).
			inject(node('receipt', { from: PEER, id: 'M73B', type: 'retry' }, [
				node('registration', {}, beBytes(4242, 4))
			]))
			await settle(120)
			assert.ok(resets >= 1, `stale-registration reset ran, resets=${resets}`)
		} finally {
			svc.dispose()
		}
	})

	await delta(async () => {
		const bus = new TypedBus()
		let handled = 0
		bus.on('probe.event', () => {
			handled += 1
			return evil(undefined)
		})
		bus.emit('probe.event', {})
		await settle()
		assert.equal(handled, 1)
		bus.dispose()
	})
})

// ---- HB-676 addendum 74 -----------------------------------------------------

test('HB-676 add. 74: then()-returning-rejected stays isolated at the seven residu send sites', async () => {
	// Tracked sendNode binding in sendStanza.
	await delta(async () => {
		const frames = []
		const { svc } = makeMessages({
			port: {
				sendNode: (sentNode) => {
					frames.push(sentNode)
				},
				sendNodeTracked: (sentNode) => {
					frames.push(sentNode)
					return evil(undefined)
				}
			}
		})
		try {
			const sent = await svc.send(PEER, { text: 'tracked' })
			assert.ok(sent.id.length > 0)
			assert.ok(frames.length >= 1)
		} finally {
			svc.dispose()
		}
	})

	// Fallback sendNode in sendStanza.
	await delta(async () => {
		const { svc } = makeMessages({
			port: { sendNode: () => evil(undefined) }
		})
		try {
			const sent = await svc.send(PEER, { text: 'fallback' })
			assert.ok(sent.id.length > 0)
		} finally {
			svc.dispose()
		}
	})

	// SendQueue pump port.
	await delta(async () => {
		const queue = new SendQueue(() => evil('queued-value'), {})
		try {
			assert.equal(await queue.send(PEER, { text: 'queued' }), 'queued-value')
		} finally {
			queue.dispose()
		}
	})

	// BroadcastRelay loop send.
	await delta(async () => {
		const relay = new BroadcastRelay({ send: () => evil({ id: 'B74' }) })
		const result = await relay.relay(['628222@broadcast'], { text: 'broadcast' })
		assert.deepEqual(result.delivered, ['628222@broadcast'])
		assert.deepEqual(result.failures, [])
	})

	// sendLocationButtonCard: both sends.
	await delta(async () => {
		let sends = 0
		const sender = {
			send: () => {
				sends += 1
				return evil({ id: `L${sends}` })
			}
		}
		const built = await sendLocationButtonCard(sender, PEER, { latitude: -7.1, longitude: 112.7, name: 'Rumah' })
		assert.equal(sends, 2)
		assert.ok(built.locationBytes.length > 0)
		assert.ok(built.cardBytes.length > 0)
	})

	// sendStickerReaction send.
	await delta(async () => {
		const sender = { send: () => evil({ id: 'S74' }) }
		const built = await sendStickerReaction(sender, PEER, { chat: PEER, id: 'M74', fromMe: false }, '👍')
		assert.ok(built.protoBytes.length > 0)
	})
})

// ---- HB-676 addendum 75 -----------------------------------------------------

const registeredCreds75 = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}
const rigScript75 = (node) =>
	node.tag === 'iq' && node.attrs?.id
		? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
		: undefined
const pushNode75 = async (rig, pushed) => {
	const deadline = Date.now() + 6000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(pushed)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await settle(20)
		}
	}
}

test('HB-676 add. 75: then()-returning-rejected stays isolated at routeNode and closeTransportQuietly', async () => {
	// C-T1: a stanza handler returning an evil thenable.
	await delta(async () => {
		const rig = await startFakeServer({ script: rigScript75 })
		const client = createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			initialCreds: registeredCreds75(),
			reconnect: { enabled: false }
		})
		let handled = 0
		client.onNode('message', () => {
			handled += 1
			return evil(undefined)
		})
		try {
			await client.connect()
			await pushNode75(rig, { tag: 'message', attrs: { id: 'm75', from: '628999@s.whatsapp.net', type: 'text' }, content: [] })
			await settle(200)
			assert.equal(handled, 1)
		} finally {
			await client.dispose().catch(() => {})
			await rig.close()
		}
	})

	// C-T2: transport close() returns an evil thenable and never
	// delivers a close event — the close must still be announced
	// (synthetic drive) instead of leaving a zombie session.
	// C-C2 control: close() rejects — same announcement.
	for (const mode of ['evil', 'reject']) {
		await delta(async () => {
			const rig = await startFakeServer({ script: rigScript75 })
			const wrap = (url) => {
				const real = new WsTransport({ url })
				return {
					get state() {
						return real.state
					},
					connect: () => real.connect(),
					send: (data) => real.send(data),
					sendTracked: (data) => real.sendTracked(data),
					close: () => {
						real.dispose()
						return mode === 'evil' ? evil(undefined) : Promise.reject(new Error('close-rejected'))
					},
					dispose: () => real.dispose(),
					onData: (handler) => real.onData(handler),
					onClose: (handler) => real.onClose(handler),
					onError: (handler) => real.onError(handler),
					notePartialFramePending: () => evil(undefined)
				}
			}
			const client = createClient({
				url: rig.url,
				certRootPublicKey: rig.rootPublicKey,
				certRootSerial: 0,
				initialCreds: registeredCreds75(),
				reconnect: { enabled: false },
				transportFactory: wrap
			})
			const closes = []
			client.events.on('close', (payload) => closes.push(payload))
			try {
				await client.connect()
				await pushNode75(rig, { tag: 'stream:error', attrs: { code: '500' }, content: [{ tag: 'internal', attrs: {} }] })
				await settle(500)
				assert.equal(closes.length, 1, `close announced for mode=${mode}`)
				assert.notEqual(client.session.state(), 'awaiting-scan', `session left the zombie state for mode=${mode}`)
			} finally {
				await client.dispose().catch(() => {})
				await rig.close()
			}
		})
	}
})
