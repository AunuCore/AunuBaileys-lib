// fix320-g3.test.mjs — batch 3.0.20 group G3 regressions:
// HB-1004 add. 132-148 (host/wire getters throwing raw code=NONE,
// Proxy typed arrays, length-shadow gates). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { snapshotClientPayloadOptions } from '../dist/esm/client/payload.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { normalizeCredentials, normalizeKeyMaterial } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { NoiseInitiator, verifyCertChain } from '../dist/esm/kernel/session/noise.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { buildPairingCompanionHelloNode, PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { assertAddressable, buildOutgoing, MentionReconciler, snapshotPlainValue } from '../dist/esm/services/content.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { ServiceHost } from '../dist/esm/services/host.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { parseNewsletterInsights } from '../dist/esm/services/newsletter.js'
import { buildNewsletterStatusReactionNode } from '../dist/esm/services/newsletter-status.js'
import { parseOggOpusPackets } from '../dist/esm/services/ogg-opus.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { BroadcastRelay, buildLocationButtonCard, buildViewOnceText } from '../dist/esm/services/relay-extras.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { makeStatusStore } from '../dist/esm/services/status-store.js'
import { buildMusicMessage } from '../dist/esm/services/status-stickers.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import {
	extractViewOnceFromRawMessage,
	hasUsableMediaCredentials,
	isSufficientStoredMessage,
	RecentMessageStore,
	ViewOnceDownloader
} from '../dist/esm/services/view-once-download.js'
import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore, MongoKeyValueStore, RedisKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const getter = (obj, prop) =>
	Object.defineProperty(obj, prop, {
		enumerable: true,
		configurable: true,
		get() {
			throw new Error('getter boom')
		}
	})
const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const codeOfAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const pub = (fill) => {
	const o = new Uint8Array(33)
	o[0] = 5
	o.fill(fill, 1)
	return o
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})
const baseSignal = () => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => goodBundle(),
	identityKeyPair: async () => ({ publicKey: pub(12) }),
	registrationId: async () => 4242,
	peerSessionInfo: async () => undefined
})
const basePort = (extra = {}) => ({
	signal: baseSignal(),
	identity: new IdentityMap(),
	sent: [],
	handlers: new Map(),
	sendNode(node) {
		this.sent.push(node)
	},
	onNode(tag, h) {
		if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
		this.handlers.get(tag).add(h)
		return () => this.handlers.get(tag).delete(h)
	},
	creds: () => ({ me: { id: SELF } }),
	...extra
})
const makeService = (port = basePort(), options = {}) => {
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, ...options })
	service.start()
	return { port, bus, service }
}

// ---- 132: messages ctor + readMessages getter residue ----

test('HB-1004 add. 132: messages ctor port.signal/options getters take the structured invalid-input refusal', async () => {
	const port = basePort()
	getter(port, 'signal')
	assert.equal(codeOf(() => new MessagesService(port, new TypedBus())), 'messages/invalid-input')
	const opts = {}
	getter(opts, 'sleep')
	assert.equal(codeOf(() => new MessagesService(basePort(), new TypedBus(), opts)), 'messages/invalid-input')
	// readMessages: a throwing batch element getter is structured, not raw
	const { service } = makeService()
	try {
		const ids = ['MSG1']
		Object.defineProperty(ids, '0', {
			enumerable: true,
			get() {
				throw new Error('getter boom')
			}
		})
		assert.equal(await codeOfAsync(() => service.readMessages(PEER, ids)), 'messages/invalid-input')
	} finally {
		service.dispose()
	}
})

// ---- 133: relay-extras builders + messages identity ----

test('HB-1004 add. 133: relay builder field getters and messages identity getter are structured', () => {
	const spec = { latitude: -6.2, longitude: 106.8, name: 'X', bodyText: 'b', buttonId: 'b1' }
	getter(spec, 'latitude')
	assert.equal(codeOf(() => buildLocationButtonCard(spec)), 'content/location-card-invalid-spec')
	// a version whose toString throws must not escape raw from String()
	const evilVersion = {
		toString() {
			throw new Error('getter boom')
		}
	}
	assert.equal(codeOf(() => buildViewOnceText('hi', evilVersion)), 'content/view-once-text-invalid-version')
	const port = basePort()
	getter(port, 'identity')
	assert.equal(codeOf(() => new MessagesService(port, new TypedBus())), 'messages/invalid-input')
})

// ---- 134: payload/reconnect/host/version/pairing/watchdog ----

test('HB-1004 add. 134: payload, reconnect, host, version-store and watchdog option getters are structured', () => {
	const payloadOpts = {}
	getter(payloadOpts, 'appVersion')
	assert.equal(codeOf(() => snapshotClientPayloadOptions(payloadOpts)), 'session/bad-client-payload-options')
	const reconnectOpts = { connect: async () => {}, disconnect: async () => {} }
	getter(reconnectOpts, 'connect')
	assert.match(codeOf(() => createReconnectManager(reconnectOpts)) ?? '', /reconnect-invalid-options/)
	const host = new ServiceHost()
	const svc = { start() {} }
	getter(svc, 'name')
	assert.equal(codeOf(() => host.register(svc)), 'config/invalid-service')
	const versionOpts = {}
	getter(versionOpts, 'storage')
	assert.match(codeOf(() => createVersionStore(versionOpts)) ?? '', /version-invalid-options/)
	const watchdogOpts = {}
	getter(watchdogOpts, 'bus')
	assert.equal(codeOf(() => new SessionWatchdogService(watchdogOpts)), 'service/invalid-request')
	const pairingOpts = {}
	getter(pairingOpts, 'port')
	assert.equal(codeOf(() => new PairingCodeManager(pairingOpts)), 'session/bad-pairing-code-options')
})

// ---- 135: memory-store / engine-provider record getters ----

test('HB-1004 add. 135: sender-key skipped entry and signed pre-key keyId getters are structured', async () => {
	const store = new InMemorySignalStore()
	const state = {
		keyId: 1,
		iteration: 0,
		chainKey: new Uint8Array(32).fill(1),
		signingPublicKey: pub(3),
		skippedMessageKeys: [{ iteration: 0, messageKey: new Uint8Array(32).fill(2) }]
	}
	getter(state.skippedMessageKeys[0], 'messageKey')
	assert.equal(await codeOfAsync(() => store.saveSenderKeyState(GROUP, SELF, state)), 'signal/invalid-record')
	const inner = new InMemorySignalStore()
	const evilRecord = { keyId: 5, keyPair: { publicKey: pub(4), privateKey: new Uint8Array(32).fill(5) }, signature: new Uint8Array(64).fill(6) }
	getter(evilRecord, 'keyId')
	const wrapper = new Proxy(inner, {
		get(target, prop) {
			if (prop === 'loadSignedPreKey') return async () => evilRecord
			const value = Reflect.get(target, prop)
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const provider = new EngineSignalProvider(wrapper)
	assert.equal(await codeOfAsync(() => provider.ownPreKeyBundle({ oneTimeCount: 1 })), 'signal/corrupt-signed-pre-key')
})

// ---- 136: newsletter/groups parser getters ----

test('HB-1004 add. 136: newsletter insight entry getter and group update getter are structured/isolated', async () => {
	const entry = { metric: 'views', value: 3 }
	getter(entry, 'metric')
	assert.equal(codeOf(() => parseNewsletterInsights({ insights: [entry] })), 'service/invalid-response')
	// one getter-throwing group update must not drop the next merge
	const groupNode = { tag: 'group', attrs: { id: '120363001', subject: 'Old' }, content: [] }
	const port = basePort({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [groupNode] }) })
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)
	groups.start()
	try {
		const seeded = await groups.getGroupMetadata(GROUP)
		assert.equal(seeded.subject, 'Old')
		const bad = {}
		getter(bad, 'id')
		bus.emit('groups.update', { groups: [bad, { id: GROUP, subject: 'Merged' }] })
		const merged = await groups.getGroupMetadata(GROUP)
		assert.equal(merged.subject, 'Merged')
	} finally {
		groups.dispose()
	}
})

// ---- 137: content builders + never-throws inspect ----

test('HB-1004 add. 137: preview/ad/voice/photo/music field getters are structured; inspect degrades to a verdict', async () => {
	const preview = { text: 'hi', url: 'https://example.test/x' }
	getter(preview, 'text')
	assert.equal(codeOf(() => buildSocialPreview(preview)), 'content/social-preview-invalid-input')
	const ad = {}
	getter(ad, 'title')
	assert.equal(codeOf(() => buildExternalAdReplyContext(ad)), 'content/invalid-external-ad-reply')
	const voice = new VoiceRecognitionService({
		recognize: async () => {
			const r = {}
			getter(r, 'text')
			return r
		}
	})
	assert.equal(
		await codeOfAsync(() => voice.recognize({ audio: new Uint8Array([1]), sampleRate: 16000 })),
		'voice-recognition/invalid-engine-result'
	)
	const reactions = new PhotoReactions({ upload: async () => ({ url: 'https://mmg.whatsapp.net/x' }), send: async () => {} })
	const key = { chat: PEER, id: 'M1' }
	getter(key, 'chat')
	assert.equal(await codeOfAsync(() => reactions.sendStickerReaction(key, new Uint8Array([1]))), 'runtime/photo-reaction-invalid-key')
	const track = { title: 'T', url: 'https://example.test/t' }
	getter(track, 'title')
	assert.equal(codeOf(() => buildMusicMessage(track)), 'content/sticker-invalid-input')
	// The ready verdict requires the media hashes beside the
	// key and locator (fix321 media-inspect envelope rules).
	const img = {
		mediaKey: new Uint8Array(32).fill(1),
		directPath: '/mms/image/x',
		fileSha256: new Uint8Array(32).fill(2),
		fileEncSha256: new Uint8Array(32).fill(3)
	}
	getter(img, 'url')
	const verdict = inspectMediaDownload({ imageMessage: img })
	// HB-1004 add. 182 (3.0.21): per-field guards keep the ready
	// verdict a valid directPath earns when the url read throws.
	assert.equal(verdict.status, 'ready')
})

// ---- 138: auth-state backend ctor method getters ----

test('HB-1004 add. 138: SQL/Mongo/Redis backend method getters take the structured config refusal', () => {
	const sql = { execute: async () => {}, query: async () => [] }
	getter(sql, 'query')
	assert.equal(codeOf(() => new SqlKeyValueStore(sql, 'sqlite')), 'config/invalid-sql-client')
	const mongo = { findOne: async () => null, updateOne: async () => ({}), deleteOne: async () => ({}), find: () => ({ toArray: async () => [] }) }
	getter(mongo, 'updateOne')
	assert.equal(codeOf(() => new MongoKeyValueStore(mongo)), 'config/invalid-mongo-collection')
	const redis = { get: async () => null, set: async () => 'OK', del: async () => 1, keys: async () => [] }
	getter(redis, 'set')
	assert.equal(codeOf(() => new RedisKeyValueStore(redis)), 'config/invalid-redis-client')
})

// ---- 139: messages ctor port/signal/options residue ----

test('HB-1004 add. 139: messages ctor onNode, signal method and store getters are structured', () => {
	const port = basePort()
	getter(port, 'onNode')
	assert.equal(codeOf(() => new MessagesService(port, new TypedBus())), 'messages/invalid-input')
	const signal = baseSignal()
	getter(signal, 'decryptFromGroup')
	assert.equal(codeOf(() => new MessagesService(basePort({ signal }), new TypedBus())), 'messages/invalid-input')
	const opts = {}
	getter(opts, 'store')
	assert.equal(codeOf(() => new MessagesService(basePort(), new TypedBus(), opts)), 'messages/invalid-input')
})

// ---- 140: content builder getters ----

test('HB-1004 add. 140: buildOutgoing secret, assertAddressable identity and reconciler option getters are structured', () => {
	const opts = {}
	getter(opts, 'messageSecret')
	assert.equal(codeOf(() => buildOutgoing({ text: 'hi' }, opts)), 'content/invalid-options')
	const addrOpts = {}
	getter(addrOpts, 'alternateAddress')
	assert.equal(codeOf(() => assertAddressable('text', PEER, addrOpts)), 'content/invalid-options')
	const recOpts = {}
	getter(recOpts, 'identity')
	assert.equal(codeOf(() => new MentionReconciler(recOpts)), 'config/invalid-mention-reconciler')
	// snapshotPlainValue getter residue (shared with add. 148)
	const content = {}
	getter(content, 'text')
	assert.equal(codeOf(() => snapshotPlainValue(content)), 'content/invalid-shape')
})

// ---- 141: pairing/noise/watchdog getters ----

test('HB-1004 add. 141: pairing phone, noise identity, cert leaf and watchdog emit getters are structured', () => {
	const hello = { code: 'ABCD1234', ephemeralPublicKey: new Uint8Array(32).fill(8) }
	getter(hello, 'phone')
	assert.equal(codeOf(() => buildPairingCompanionHelloNode(hello)), 'session/bad-pairing-phone')
	// HB-795 add. 43 (3.0.22): a genuine pair behind the
	// throwing identity getter.
	const noiseIdentity = generateX25519KeyPair()
	const noiseOpts = {
		identity: { publicKey: noiseIdentity.publicKey, privateKey: noiseIdentity.privateKey },
		prologue: new Uint8Array([1]),
		clientPayload: {}
	}
	getter(noiseOpts, 'identity')
	assert.match(codeOf(() => new NoiseInitiator(noiseOpts)) ?? '', /bad-noise-options/)
	const chain = { intermediate: { details: new Uint8Array([1]), signature: new Uint8Array(64) } }
	getter(chain, 'leaf')
	assert.match(codeOf(() => verifyCertChain(chain, new Uint8Array(32).fill(9), 0)) ?? '', /bad-certificate/)
	const bus = new TypedBus()
	getter(bus, 'emit')
	assert.equal(codeOf(() => new SessionWatchdogService({ bus })), 'service/invalid-request')
})

// ---- 142: sender-key state field getters + String() coercion ----

test('HB-1004 add. 142: sender-key signing key getter and hostile peer id coercion are structured', async () => {
	const store = new InMemorySignalStore()
	const state = {
		keyId: 1,
		iteration: 0,
		chainKey: new Uint8Array(32).fill(1),
		signingPublicKey: pub(3),
		skippedMessageKeys: []
	}
	getter(state, 'signingPublicKey')
	assert.equal(await codeOfAsync(() => store.saveSenderKeyState(GROUP, SELF, state)), 'signal/invalid-record')
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const evilPeer = {
		toString() {
			throw new Error('getter boom')
		}
	}
	const code = await codeOfAsync(() => provider.peerSessionInfo(evilPeer))
	assert.ok(typeof code === 'string' && code.startsWith('signal/'), `expected structured signal code, got ${code}`)
})

// ---- 143: status/history/contacts getter residue ----

test('HB-1004 add. 143: status reaction, history document and contact field getters are structured', async () => {
	const reaction = { jid: '120363001@newsletter', serverId: 'S1', reaction: 'x' }
	getter(reaction, 'reaction')
	assert.equal(codeOf(() => buildNewsletterStatusReactionNode(reaction)), 'newsletter-status/invalid-input')
	const doc = { syncType: 0, conversations: [] }
	getter(doc, 'conversations')
	assert.equal(codeOf(() => processHistoryDocument(doc)), 'service/invalid-history-sync')
	const contacts = new ContactsService(basePort({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }), new TypedBus())
	const contact = { fullName: 'Name' }
	getter(contact, 'fullName')
	assert.equal(await codeOfAsync(() => contacts.addOrEditContact(PEER, contact)), 'service/invalid-request')
})

// ---- 144: Proxy typed arrays + never-throws predicates ----

test('HB-1004 add. 144: Proxy byte fields degrade to verdicts/refusals, never raw TypeErrors', async () => {
	const proxyKey = new Proxy(new Uint8Array(32).fill(1), {})
	const verdict = inspectMediaDownload({ imageMessage: { mediaKey: proxyKey, directPath: '/mms/image/x' } })
	assert.equal(verdict.status, 'unavailable')
	assert.equal(verdict.reason, 'missing-media-key')
	const msg = { content: { image: { mediaKey: proxyKey, directPath: '/mms/image/x' } } }
	assert.equal(hasUsableMediaCredentials(msg), false)
	const evil = {}
	getter(evil, 'content')
	assert.equal(isSufficientStoredMessage(evil), false)
	const store = new RecentMessageStore()
	assert.equal(
		codeOf(() => store.remember({ id: 'M1', chatId: PEER, from: PEER, fromMe: false, timestamp: 0, content: { image: { mediaKey: proxyKey } } })),
		'runtime/recent-store-invalid-message'
	)
	const dlOpts = {}
	getter(dlOpts, 'recentMessages')
	assert.equal(codeOf(() => new ViewOnceDownloader(async () => new Uint8Array([1]), dlOpts)), 'runtime/view-once-invalid-options')
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	const batch = [{ id: 'M1', chatId: PEER, from: PEER, fromMe: false, timestamp: 0, content: { text: 'x' } }]
	Object.defineProperty(batch, '0', {
		enumerable: true,
		get() {
			throw new Error('getter boom')
		}
	})
	assert.equal(codeOf(() => downloader.onPlaceholderResend(batch)), 'runtime/view-once-invalid-input')
	const page = new Uint8Array(64)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[26] = 1
	page[27] = 3
	assert.equal(codeOf(() => parseOggOpusPackets(new Proxy(page, {}))), 'media/invalid-input')
})

// ---- 145: length-shadow gates ----

test('HB-1004 add. 145: length-shadowed bytes are judged by their true length', async () => {
	const shadowLen = (arr, len) => Object.defineProperty(arr, 'length', { value: len, configurable: true })
	const connNode = { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'media_conn', attrs: { auth: 'AUTH', ttl: '3600' }, content: [{ tag: 'host', attrs: { hostname: 'mmg.whatsapp.net' }, content: [] }] }] }
	const port = { async query() { return connNode } }
	const jsonResponse = (obj) => {
		const bytes = new TextEncoder().encode(JSON.stringify(obj))
		return { ok: true, status: 200, json: async () => obj, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), body: null, headers: { get: () => null } }
	}
	const svc = new MediaService(port, undefined, { fetch: async () => jsonResponse({ direct_path: '/mms/image/ok' }) })
	// real 3 bytes claiming length 0 upload fine; real 0 claiming 5 is refused
	const uploaded = await svc.uploadMedia(shadowLen(new Uint8Array([1, 2, 3]), 0), { mediaType: 'image' })
	assert.ok(uploaded.url.includes('/mms/image/ok'))
	assert.match((await codeOfAsync(() => svc.uploadMedia(shadowLen(new Uint8Array(0), 5), { mediaType: 'image' }))) ?? '', /invalid/)
	// raw view-once recovery judges the true length too
	const raw = shadowLen(new Uint8Array([0x08, 0x01]), 0)
	const recovered = extractViewOnceFromRawMessage(raw, { id: 'A', chatId: PEER, from: '', fromMe: false, timestamp: 0 })
	assert.equal(recovered, undefined) // decodes to no view-once media, but the gate no longer short-circuits on the shadow
	const proto = buildMessageProto({ image: { url: 'https://mmg.whatsapp.net/x', mediaKey: new Uint8Array(32).fill(1), fileSha256: new Uint8Array(32).fill(2), fileEncSha256: new Uint8Array(32).fill(3), mimetype: 'image/jpeg' } }, { viewOnce: 'v2' })
	const recovered2 = extractViewOnceFromRawMessage(shadowLen(new Uint8Array(proto), 0), { id: 'B', chatId: PEER, from: PEER, fromMe: false, timestamp: 0 })
	assert.ok(recovered2 !== undefined, 'shadow length 0 must not hide real view-once bytes')
})

// ---- 146: Proxy/iterator + auth/store getters ----

test('HB-1004 add. 146: Proxy key material, store shape, row getters and clearAll sweep are structured', async () => {
	assert.equal(codeOf(() => normalizeKeyMaterial(new Proxy(new Uint8Array(32).fill(1), {}), 32, 'k')), 'session/bad-key-material')
	// HB-795 add. 43 (3.0.22): genuine pairs, so the throwing
	// me getter — not pair consistency — is the refusal cause.
	const identityPair = generateX25519KeyPair()
	const noisePair = generateX25519KeyPair()
	const creds = {
		me: { id: SELF },
		registrationId: 1,
		identityKey: { public: identityPair.publicKey, private: identityPair.privateKey },
		noiseKey: { public: noisePair.publicKey, private: noisePair.privateKey }
	}
	getter(creds, 'me')
	assert.equal(codeOf(() => normalizeCredentials(creds)), 'session/bad-credentials')
	const backend = new MemoryAuthKeyValueStore()
	getter(backend, 'set')
	assert.equal(codeOf(() => makeAuthStateFromStore(backend)), 'config/invalid-auth-store')
	// SQL row v getter
	const sql = new SqlKeyValueStore(
		{
			execute: async () => {},
			query: async () => {
				const row = { k: 'a' }
				getter(row, 'v')
				return [row]
			}
		},
		'sqlite'
	)
	assert.equal(await codeOfAsync(() => sql.get('a')), 'auth-state/corrupt-record')
	// clearAll: a throwing listed element is reported after the sweep, earlier keys still deleted
	const mem = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(mem)
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	await auth.credsStore.save({
		identityKey: { publicKey: identity.publicKey, privateKey: identity.privateKey },
		noiseKey: { publicKey: noise.publicKey, privateKey: noise.privateKey },
		registrationId: 4242,
		me: { id: SELF }
	})
	const realKeys = await mem.list('')
	assert.ok(realKeys.length > 0)
	const listed = [...realKeys]
	Object.defineProperty(listed, String(realKeys.length), {
		enumerable: true,
		get() {
			throw new Error('getter boom')
		}
	})
	listed.length = realKeys.length + 1
	const evilBackend = {
		get: (k) => mem.get(k),
		set: (k, v) => mem.set(k, v),
		delete: (k) => mem.delete(k),
		list: async () => listed
	}
	const auth2 = makeAuthStateFromStore(evilBackend)
	assert.equal(await codeOfAsync(() => auth2.clearAll()), 'auth-state/corrupt-record')
	assert.equal(await mem.get(realKeys[0]), undefined, 'keys before the throwing element were still deleted')
	// status store copy of a Proxy byte field
	const statusStore = makeStatusStore()
	assert.equal(
		codeOf(() => statusStore.saveStatus({ id: 'S1', author: PEER, timestamp: 1, content: { image: { mediaKey: new Proxy(new Uint8Array(32), {}) } } })),
		'runtime/status-invalid-entry'
	)
	// pairing dispatch with a Symbol event stays structured
	assert.match(codeOf(() => new PairingMachine().dispatch(Symbol('x'))) ?? '', /illegal-transition|bad-pairing/)
})

// ---- 147: messages ctor sendNodeTracked/signal/options residue ----

test('HB-1004 add. 147: sendNodeTracked, signal method and lockTimeoutMs getters are structured', () => {
	const port = basePort()
	getter(port, 'sendNodeTracked')
	assert.equal(codeOf(() => new MessagesService(port, new TypedBus())), 'messages/invalid-input')
	const signal = baseSignal()
	getter(signal, 'encryptForPeer')
	assert.equal(codeOf(() => new MessagesService(basePort({ signal }), new TypedBus())), 'messages/invalid-input')
	const opts = {}
	getter(opts, 'lockTimeoutMs')
	assert.equal(codeOf(() => new MessagesService(basePort(), new TypedBus(), opts)), 'messages/invalid-input')
})

// ---- 148: send-path snapshot getters ----

test('HB-1004 add. 148: send content/peerBundle getters and broadcast/queue getters are structured', async () => {
	const { service } = makeService()
	try {
		const content = {}
		getter(content, 'text')
		assert.equal(await codeOfAsync(() => service.send(PEER, content)), 'content/invalid-shape')
		const bundle = {}
		getter(bundle, 'signedPreKey')
		assert.equal(await codeOfAsync(() => service.send(PEER, { text: 'hi' }, { peerBundle: bundle })), 'content/invalid-shape')
	} finally {
		service.dispose()
	}
	const relay = new BroadcastRelay({ send: async () => {} })
	const relayContent = {}
	getter(relayContent, 'text')
	assert.equal(await codeOfAsync(() => relay.relay(['111@broadcast'], relayContent)), 'content/invalid-shape')
	const queueOpts = {}
	getter(queueOpts, 'minDelayMs')
	assert.equal(codeOf(() => createSendQueue(async () => 'ok', queueOpts)), 'runtime/send-queue-invalid-options')
})
