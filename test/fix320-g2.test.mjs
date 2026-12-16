// fix320-g2.test.mjs — batch 3.0.20 group G2 regression tests:
// HB-1004 add. 110-131. Hostile getters and hostile string
// conversions at service/store/client boundaries used to escape
// raw (TypeError, foreign Error) instead of the structured
// verdict each surface documents; shadowed typed-array lengths
// are judged by intrinsic length; poll records handed out are
// defensive copies; identity-map answers are validated before
// they become mentions.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { composeClientPayload, createClient } from '../dist/esm/client/index.js'
import { fetchLatestWaVersion } from '../dist/esm/client/wa-version.js'
import { safeErrorMessage, safeStringify } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { classifyNodeError } from '../dist/esm/kernel/session/pairing-code.js'
import { backoffDelay } from '../dist/esm/kernel/transport/transport.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { reconcileMentions } from '../dist/esm/services/content.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MediaService, isAllowedMediaHost } from '../dist/esm/services/media.js'
import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import {
	NewsletterService,
	normalizeForwardedNewsletterInfo,
	parseNewsletterMetadata
} from '../dist/esm/services/newsletter.js'
import { buildNewsletterStatusNode } from '../dist/esm/services/newsletter-status.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PollManager } from '../dist/esm/services/poll.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { makeStatusStore } from '../dist/esm/services/status-store.js'
import { buildLinkSticker } from '../dist/esm/services/status-stickers.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	makeAuthStateFromStore,
	MongoKeyValueStore,
	RedisKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const PEER = '628222@s.whatsapp.net'
const SELF = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const CHANNEL = '120363000000000000@newsletter'
const hasCode = (code) => (err) => err && err.code === code
const getterObj = (key, base = {}) =>
	Object.defineProperty(base, key, {
		enumerable: true,
		get() {
			throw new Error('getter boom')
		}
	})
const evil = {
	toString() {
		throw new Error('toString boom')
	}
}
const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'length', { value: claimed })
	return bytes
}
const pub = () => {
	const b = new Uint8Array(33).fill(7)
	b[0] = 5
	return b
}
const priv = (fill = 9) => new Uint8Array(32).fill(fill)
// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so creds fixtures carry genuine X25519 pairs (one per fill).
const genuinePairs = new Map()
const genuinePair = (fill = 9) => {
	if (!genuinePairs.has(fill)) {
		const { publicKey, privateKey } = generateKeyPairSync('x25519')
		genuinePairs.set(fill, {
			public: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
			private: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
		})
	}
	return genuinePairs.get(fill)
}
const rawCreds = () => ({
	identityKey: genuinePair(),
	// HB-795 add. 24: identity and noise roles must not share a
	// key pair, so the fixture's noise pair differs.
	noiseKey: genuinePair(7),
	registrationId: 42,
	me: { id: '628628@s.whatsapp.net' }
})
const kv = () => {
	const m = new Map()
	return {
		async get(k) {
			return m.get(k)
		},
		async set(k, v) {
			m.set(k, v)
		},
		async delete(k) {
			m.delete(k)
		},
		async list(p) {
			return [...m.keys()].filter((k) => k.startsWith(p))
		}
	}
}
const iq = (children) => ({ tag: 'iq', attrs: { type: 'result' }, content: children })
const mkPort = (responder) => {
	const port = {
		queries: [],
		handler: null,
		async query(node) {
			port.queries.push(node)
			return responder ? responder(node, port.queries.length) : iq([])
		},
		onNode(tag, fn) {
			port.handler = fn
			return () => {
				port.handler = null
			}
		},
		sendNode() {},
		creds: () => ({ me: { id: SELF } })
	}
	return port
}
const mkBus = () => {
	const bus = {
		events: [],
		listeners: new Map(),
		on(ev, fn) {
			if (!bus.listeners.has(ev)) bus.listeners.set(ev, new Set())
			bus.listeners.get(ev).add(fn)
			return () => bus.listeners.get(ev).delete(fn)
		},
		emit(ev, payload) {
			bus.events.push([ev, payload])
			for (const fn of [...(bus.listeners.get(ev) ?? [])]) fn(payload)
		}
	}
	return bus
}
const mkPatcher = () => {
	const p = {
		patches: [],
		async applyPatch(spec) {
			p.patches.push(spec)
		}
	}
	return p
}

// ---- media harness (fix320-b pattern) ---------------------------------------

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

// ---- messages harness (fix320-b pattern) ------------------------------------

const makeService = (options = {}) => {
	const bus = new TypedBus()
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
			return undefined
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, {
		sleep: async () => {},
		now: () => 1700000000000
	})
	svc.start()
	return { svc, sent }
}

const encLens = (frames) =>
	frames
		.flatMap((f) => (Array.isArray(f.content) ? f.content : []))
		.filter((c) => c.tag === 'enc')
		.map((c) => (c.content instanceof Uint8Array ? c.content.length : -1))

// ---- HB-1004 addendum 110 ----------------------------------------------------

test('HB-1004 add. 110: interactive bodyText is pinned once; a throwing header getter is structured', () => {
	let reads = 0
	const flipping = {}
	Object.defineProperty(flipping, 'bodyText', {
		enumerable: true,
		get() {
			reads += 1
			if (reads > 1) throw new Error('second read boom')
			return 'hello'
		}
	})
	const bytes = buildMessageProto({ interactive: flipping })
	assert.ok(bytes instanceof Uint8Array && bytes.length > 0)

	assert.throws(() => buildMessageProto({ interactive: getterObj('headerTitle', { bodyText: 'hi' }) }), hasCode('content/invalid-interactive'))
})

// ---- HB-1004 addendum 111 ----------------------------------------------------

test('HB-1004 add. 111: hostile string conversion degrades instead of replacing the structured error', () => {
	assert.equal(safeStringify(evil), '<object>')
	assert.equal(safeStringify(Symbol('x')), 'Symbol(x)')
	const err = new Error('x')
	Object.defineProperty(err, 'message', {
		get() {
			throw new Error('message boom')
		}
	})
	assert.equal(safeErrorMessage(err), 'unknown error')

	const creds = normalizeCredentials(rawCreds())
	assert.throws(() => composeClientPayload(creds, { appVersion: { primary: evil } }), hasCode('session/bad-client-payload-options'))
})

// ---- HB-1004 addendum 112 ----------------------------------------------------

test('HB-1004 add. 112: node-error attrs are snapshotted once under a guard', () => {
	let reads = 0
	const attrs = {}
	Object.defineProperty(attrs, 'code', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1 ? '429' : '500'
		}
	})
	const classified = classifyNodeError({ tag: 'error', attrs })
	assert.equal(classified?.code, 'session/rate-limited')

	const retryAttrs = { code: '429' }
	Object.defineProperty(retryAttrs, 'retry_after_ms', {
		enumerable: true,
		get() {
			throw new Error('retry boom')
		}
	})
	assert.equal(classifyNodeError({ tag: 'error', attrs: retryAttrs })?.code, 'session/rate-limited')

	const codeAttrs = {}
	Object.defineProperty(codeAttrs, 'code', {
		enumerable: true,
		get() {
			throw new Error('code boom')
		}
	})
	assert.equal(classifyNodeError({ tag: 'error', attrs: codeAttrs }), undefined)
})

// ---- HB-1004 addendum 113 ----------------------------------------------------

test('HB-1004 add. 113: presence and newsletter action echoes survive hostile values', async () => {
	const presence = new PresenceService(mkPort())
	await assert.rejects(() => presence.sendPresenceUpdate(evil), hasCode('service/invalid-request'))

	const newsletter = new NewsletterService(mkPort(), mkBus())
	await assert.rejects(() => newsletter.newsletterBatchAction(evil, [CHANNEL]), hasCode('service/invalid-request'))
})

// ---- HB-1004 addendum 114 ----------------------------------------------------

test('HB-1004 add. 114: forward-channel send and status content are pinned once', async () => {
	const newsletter = new NewsletterService(mkPort(), mkBus())
	await assert.rejects(
		() =>
			newsletter.sendForwardChannel(CHANNEL, { text: 'hi' }, { newsletterJid: CHANNEL, newsletterName: 'Chan' }, getterObj('send')),
		hasCode('service/send-forward-no-transport')
	)

	const input = { jid: CHANNEL }
	Object.defineProperty(input, 'content', {
		enumerable: true,
		get() {
			throw new Error('content boom')
		}
	})
	assert.throws(() => buildNewsletterStatusNode(input), hasCode('newsletter-status/invalid-input'))
})

// ---- HB-1004 addendum 115 ----------------------------------------------------

test('HB-1004 add. 115: a hostile mediaType is refused structurally before any fetch', async () => {
	const { media, fetches } = uploadService()
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: evil }), hasCode('service/unsupported'))
	assert.equal(fetches(), 0)
})

// ---- HB-1004 addendum 116 ----------------------------------------------------

test('HB-1004 add. 116: link-sticker url is pinned once', () => {
	let reads = 0
	const input = { stickerRef: 's1' }
	Object.defineProperty(input, 'url', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1 ? 'https://example.com/track' : 'not a url'
		}
	})
	assert.throws(() => buildLinkSticker(input), hasCode('content/sticker-constructor-deferred'))
})

// ---- HB-1004 addendum 117 ----------------------------------------------------

test('HB-1004 add. 117: a failed bounded-map delete keeps the entry; a throwing status iterator ends the batch', () => {
	let broken = false
	let tick = 1000
	const map = new BoundedMap({
		maxEntries: 4,
		ttlMs: 60_000,
		now: () => {
			if (broken) throw new Error('clock boom')
			return tick
		}
	})
	map.set('k', 'v')
	broken = true
	assert.throws(() => map.delete('k'), hasCode('config/invalid-clock'))
	broken = false
	tick += 1
	assert.equal(map.get('k'), 'v')

	const store = makeStatusStore()
	const statusMsg = { id: 's1', chatId: 'status@broadcast', from: PEER, content: { text: 'hi' }, timestamp: 5 }
	const iterable = {
		[Symbol.iterator]() {
			let i = 0
			return {
				next() {
					i += 1
					if (i === 1) return { value: statusMsg, done: false }
					throw new Error('iterator boom')
				}
			}
		}
	}
	const saved = store.fetchStatuses(iterable)
	assert.equal(saved.length, 1)
	assert.equal(saved[0].id, 's1')
})

// ---- HB-1004 addendum 118 ----------------------------------------------------

test('HB-1004 add. 118: ciphertext gates judge intrinsic length, not the claimed one', async () => {
	const peer = makeService({
		signal: { encryptForPeer: async () => ({ kind: 'msg', body: shadowLength(new Uint8Array([1, 2, 3]), 0) }) }
	})
	try {
		await peer.svc.send(PEER, { text: 'hi' })
		assert.deepEqual(encLens(peer.sent), [3])
	} finally {
		peer.svc.dispose()
	}

	const group = makeService({
		signal: { encryptForGroup: async () => shadowLength(new Uint8Array([1, 2, 3]), 0) }
	})
	try {
		await group.svc.send(GROUP, { text: 'hi' }, { groupMembers: [PEER] })
		assert.ok(encLens(group.sent).includes(3))
		assert.ok(encLens(group.sent).every((len) => len > 0))
	} finally {
		group.svc.dispose()
	}
})

// ---- HB-1004 addendum 119 ----------------------------------------------------

test('HB-1004 add. 119: identity-map answers are validated before they become mentions', () => {
	const content = { text: 'hi @123', mentions: ['628123@lid'] }

	const garbage = reconcileMentions(content, { pnFor: () => 42, lidFor: () => undefined }, 'pn')
	assert.deepEqual(garbage.mentions, ['628123@lid'])

	const throwing = reconcileMentions(
		content,
		{
			pnFor: () => {
				throw new Error('map boom')
			},
			lidFor: () => undefined
		},
		'pn'
	)
	assert.deepEqual(throwing.mentions, ['628123@lid'])

	const wrongForm = reconcileMentions(content, { pnFor: () => '999@g.us', lidFor: () => undefined }, 'pn')
	assert.deepEqual(wrongForm.mentions, ['628123@lid'])

	const good = reconcileMentions(content, { pnFor: () => '628628@s.whatsapp.net', lidFor: () => undefined }, 'pn')
	assert.deepEqual(good.mentions, ['628628@s.whatsapp.net'])
})

// ---- HB-1004 addendum 120 ----------------------------------------------------

test('HB-1004 add. 120: polls handed out are defensive copies', () => {
	const manager = new PollManager({})
	const secret = new Uint8Array(32).fill(3)
	const returned = manager.registerPoll({ id: 'p1', chatId: GROUP, name: 'Q?', options: ['a', 'b'], secret })
	returned.options.push('c')
	returned.optionHashes.push('f'.repeat(64))
	returned.secret[0] = 99
	returned.voters.push(PEER)

	const stored = manager.getPoll('p1')
	assert.deepEqual(stored.options, ['a', 'b'])
	assert.equal(stored.optionHashes.length, 2)
	assert.equal(stored.secret[0], 3)
	assert.deepEqual(stored.voters, [])

	stored.options.push('z')
	assert.deepEqual(manager.getPoll('p1').options, ['a', 'b'])
})

// ---- HB-1004 addendum 121 ----------------------------------------------------

test('HB-1004 add. 121: unreadable transports and hostile connect rejections stay structured', async () => {
	const baseOptions = {
		url: 'ws://rig.invalid',
		certRootPublicKey: generateX25519KeyPair().publicKey,
		certRootSerial: 0
	}
	const shapeTransport = { send() {}, close() {}, dispose() {}, onData() {}, onClose() {}, onError() {} }
	Object.defineProperty(shapeTransport, 'connect', {
		get() {
			throw new Error('connect getter boom')
		}
	})
	const badShape = createClient({ ...baseOptions, transportFactory: () => shapeTransport })
	try {
		await assert.rejects(() => badShape.connect(), hasCode('session/invalid-transport'))
	} finally {
		await badShape.close?.()
	}

	const rejecting = {
		async connect() {
			throw evil
		},
		send() {},
		close() {},
		dispose() {},
		onData() {},
		onClose() {},
		onError() {}
	}
	const badConnect = createClient({ ...baseOptions, transportFactory: () => rejecting })
	try {
		await assert.rejects(() => badConnect.connect(), hasCode('session/connect-failed'))
	} finally {
		await badConnect.close?.()
	}
})

// ---- HB-1004 addendum 122 ----------------------------------------------------

test('HB-1004 add. 122: signal provider and store boundaries guard hostile reads', async () => {
	assert.throws(() => new EngineSignalProvider(undefined, getterObj('operationTimeoutMs')), hasCode('signal/invalid-argument'))

	const provider = new EngineSignalProvider()
	await assert.rejects(() => provider.processPeerBundle('628', getterObj('identityKey')), hasCode('signal/invalid-bundle'))

	const store = new InMemorySignalStore()
	await assert.rejects(
		() => store.saveIdentity(getterObj('privateKey', { publicKey: pub() })),
		hasCode('signal/invalid-record')
	)
})

// ---- HB-1004 addendum 123 ----------------------------------------------------

test('HB-1004 add. 123: focus-4 service getters are structured invalid-request verdicts', async () => {
	assert.throws(() => new GroupsService(mkPort(), mkBus(), getterObj('metadataCacheSize')), hasCode('service/invalid-request'))

	const groups = new GroupsService(mkPort(), mkBus())
	await assert.rejects(() => groups.getGroupMetadata('111@g.us', getterObj('fresh')), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.settingUpdate('111@g.us', getterObj('announce')), hasCode('service/invalid-request'))

	assert.throws(
		() => new NotificationsService(mkPort(), mkBus(), getterObj('onAppStateDirty')),
		hasCode('service/invalid-request')
	)

	const chats = new ChatsService(mkPort(), mkBus(), mkPatcher())
	await assert.rejects(() => chats.chatModify(PEER, getterObj('archive')), hasCode('service/invalid-request'))
	assert.throws(() => chats.buildDirectChatThemeContent(getterObj('clearTheme')), hasCode('service/invalid-request'))

	const communities = new CommunitiesService(mkPort(), mkBus())
	await assert.rejects(
		() => communities.communityAcceptInviteV4(getterObj('chat'), { groupJid: '111@g.us', inviteCode: 'CODE' }),
		hasCode('service/invalid-request')
	)
})

// ---- HB-1004 addendum 124 ----------------------------------------------------

test('HB-1004 add. 124: media boundaries guard hostile reads; inspection never throws', async () => {
	assert.throws(
		() => new MediaService(new MediaFakePort(), undefined, getterObj('fetch')),
		hasCode('service/invalid-request')
	)

	const { media } = uploadService()
	await assert.rejects(() => media.downloadMedia(getterObj('url')), hasCode('service/invalid-request'))
	await assert.rejects(() => media.uploadMedia(new Uint8Array([1]), getterObj('mediaType')), hasCode('service/invalid-request'))

	const stubbed = { imageMessage: {} }
	Object.defineProperty(stubbed, 'messageStubParameters', {
		enumerable: true,
		get() {
			throw new Error('stub boom')
		}
	})
	assert.equal(inspectMediaDownload(stubbed).status, 'unavailable')
	assert.equal(inspectMediaDownload({ imageMessage: {} }).status, 'unavailable')

	const hostile = {}
	Object.defineProperty(hostile, 'imageMessage', {
		enumerable: true,
		get() {
			throw new Error('media boom')
		}
	})
	assert.equal(getMediaType(hostile), undefined)
	assert.equal(getMediaType({ imageMessage: {} }), 'image')
})

// ---- HB-1004 addendum 125 ----------------------------------------------------

test('HB-1004 add. 125: store config getters are structured config verdicts', async () => {
	assert.throws(() => new BoundedMap(getterObj('ttlMs', { maxEntries: 2 })), hasCode('config/invalid-options'))

	const credsStore = new MemoryCredsStore()
	await assert.rejects(() => credsStore.savePairingWindow(getterObj('attempts')), hasCode('session/bad-pairing-window'))

	assert.throws(() => makeAuthStateFromStore(kv(), getterObj('namespace')), hasCode('config/invalid-namespace'))
})

// ---- HB-1004 addendum 126 ----------------------------------------------------

test('HB-1004 add. 126: send-path option getters are structured verdicts', async () => {
	const { svc } = makeService()
	try {
		const throwingProxy = new Proxy(
			{},
			{
				get() {
					throw new Error('opts boom')
				}
			}
		)
		await assert.rejects(() => svc.send(PEER, { text: 'hi' }, throwingProxy), hasCode('messages/invalid-input'))
	} finally {
		svc.dispose()
	}

	assert.throws(() => new SendQueue(async () => {}, getterObj('minDelayMs')), hasCode('runtime/send-queue-invalid-options'))

	const relay = new BroadcastRelay()
	await assert.rejects(() => relay.relay(['123@broadcast'], { text: 'hi' }, getterObj('legacyInteractive')), hasCode('service/invalid-request'))
})

// ---- HB-1004 addendum 127 ----------------------------------------------------

test('HB-1004 add. 127: session/transport config getters are structured; backoff degrades', async () => {
	assert.throws(() => new PairingMachine(getterObj('maxAttempts')), hasCode('session/bad-pairing-config'))
	assert.throws(() => new WsTransport(getterObj('url')), hasCode('transport/bad-options'))

	const creds = normalizeCredentials(rawCreds())
	assert.throws(() => composeClientPayload(creds, getterObj('appVersion')), hasCode('session/bad-client-payload-options'))

	await assert.rejects(() => fetchLatestWaVersion(getterObj('fetchImpl')), hasCode('session/bad-version-options'))

	assert.equal(backoffDelay(1, getterObj('baseMs')), backoffDelay(1, {}))
	assert.ok(Number.isFinite(backoffDelay(3, getterObj('factor'))))
})

// ---- HB-1004 addendum 128 ----------------------------------------------------

test('HB-1004 add. 128: eviction-hook and store-capability getters are structured', async () => {
	assert.throws(() => new InMemorySignalStore(getterObj('onEvict')), hasCode('config/invalid-eviction-hook'))

	const ctorStore = new InMemorySignalStore()
	Object.defineProperty(ctorStore, 'loadPreKeyHighWater', {
		get() {
			throw new Error('capability boom')
		}
	})
	assert.throws(() => new EngineSignalProvider(ctorStore), hasCode('signal/invalid-argument'))

	const store = new InMemorySignalStore()
	store.loadPreKeyHighWater = async () => 0
	const provider = new EngineSignalProvider(store)
	Object.defineProperty(store, 'loadPreKeyHighWater', {
		get() {
			throw new Error('capability boom')
		}
	})
	// HB-975 addendum 53: capability slots are pinned at
	// construction, so a getter flipped afterwards cannot
	// reach the call path — generation succeeds on the pin.
	const generated = await provider.generatePreKeys(1, 1)
	assert.equal(generated.length, 1)
})

// ---- HB-1004 addendum 129 ----------------------------------------------------

test('HB-1004 add. 129: newsletter payload and batch-option getters are structured', async () => {
	assert.throws(() => parseNewsletterMetadata(getterObj('id')), hasCode('service/invalid-response'))
	assert.throws(() => normalizeForwardedNewsletterInfo(getterObj('newsletterJid')), hasCode('service/invalid-request'))

	const newsletter = new NewsletterService(mkPort(), mkBus())
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', [CHANNEL], getterObj('sleep')),
		hasCode('service/invalid-request')
	)
})

// ---- HB-1004 addendum 130 ----------------------------------------------------

test('HB-1004 add. 130: sticker, recent-store and view-once getters are structured', async () => {
	const okUpload = async () => ({
		url: 'https://mmg.whatsapp.net/x',
		fileSha256: new Uint8Array(32),
		fileEncSha256: new Uint8Array(32),
		mediaKey: new Uint8Array(32),
		directPath: '/x',
		mediaKeyTimestamp: 1
	})
	await assert.rejects(() => buildSticker(okUpload, vp8lWebP(10, 10), getterObj('pack')), hasCode('service/invalid-request'))

	const badDescriptorUpload = async () => getterObj('url', { fileSha256: new Uint8Array(32) })
	await assert.rejects(() => buildSticker(badDescriptorUpload, vp8lWebP(10, 10)), hasCode('service/invalid-request'))

	await assert.rejects(
		() => sendSticker(getterObj('send'), PEER, vp8lWebP(10, 10), okUpload),
		hasCode('service/sticker-no-sender')
	)

	assert.throws(() => new RecentMessageStore(getterObj('capacity')), hasCode('runtime/recent-store-invalid-options'))

	const msg = { id: 'm1', chatId: PEER, from: PEER, fromMe: false, timestamp: 1 }
	Object.defineProperty(msg, 'content', {
		enumerable: true,
		get() {
			throw new Error('content boom')
		}
	})
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([9]))
	await assert.rejects(() => downloader.downloadViewOnce(msg), hasCode('runtime/view-once-invalid-input'))

	assert.equal(isAllowedMediaHost(42), false)
	assert.equal(isAllowedMediaHost('mmg.whatsapp.net'), true)
	assert.equal(isAllowedMediaHost('evilwhatsapp.net'), false)
})

// ---- HB-1004 addendum 131 ----------------------------------------------------

test('HB-1004 add. 131: auth-store capability and entry getters are structured', async () => {
	assert.throws(() => new BoundedMap(getterObj('now', { maxEntries: 2 })), hasCode('config/invalid-options'))

	assert.throws(
		() => new SqlKeyValueStore(getterObj('execute', { query: async () => [] }), 'sqlite'),
		hasCode('config/invalid-sql-client')
	)
	assert.throws(
		() =>
			new MongoKeyValueStore(
				getterObj('findOne', { updateOne: async () => {}, deleteOne: async () => {}, find: () => ({}) })
			),
		hasCode('config/invalid-mongo-collection')
	)
	assert.throws(
		() => new RedisKeyValueStore(getterObj('get', { set: async () => {}, del: async () => {}, keys: async () => [] })),
		hasCode('config/invalid-redis-client')
	)

	assert.throws(() => makeStatusStore(getterObj('maxEntries')), hasCode('runtime/status-invalid-options'))

	const entry = { messageKey: priv() }
	Object.defineProperty(entry, 'iteration', {
		enumerable: true,
		get() {
			throw new Error('iteration boom')
		}
	})
	const state = { keyId: 1, iteration: 0, chainKey: priv(), signingPublicKey: pub(), skippedMessageKeys: [entry] }
	const auth = makeAuthStateFromStore(kv())
	await assert.rejects(() => auth.signalStore.saveSenderKeyState('g:628', state), hasCode('auth-state/invalid-record'))

	assert.throws(
		() => normalizeCredentials({ ...rawCreds(), me: getterObj('id') }),
		hasCode('session/bad-credentials')
	)
})
