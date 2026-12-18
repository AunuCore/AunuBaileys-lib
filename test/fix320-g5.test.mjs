// fix320-g5.test.mjs — 3.0.20 batch, group G5 regression tests:
// HB-1018 addenda 56-77 (lone-surrogate residue family).
//
// Lone surrogates (unpaired \uD800-\uDFFF halves) used to pass the
// identifier/display predicates that only refused whitespace and
// C0/DEL controls, then reached stores, encoders, error echoes and
// event payloads verbatim — where UTF-8 encoding silently rewrote
// them to U+FFFD, colliding distinct values and framing text no
// peer can decode. Outbound caller text is now refused, inbound
// display text is omitted like a blank, identifiers use the shared
// lone-surrogate-aware predicates, and error echoes are sanitized
// to well-formed text at the KernelError boundary.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { normalizeCredentials, snapshotCredentials, normalizeKeyMaterial, MemoryCredsStore } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

// HB-795 add. 43 / HB-625 add. 22: fixture pairs are genuine key pairs (the creds boundary proves them).
const b64pair = () => { const g = generateX25519KeyPair(); return { public: g.publicKey.toString('base64'), private: g.privateKey.toString('base64') } }
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import {
	normalizePairingPhone,
	validatePairingCustomCode,
	pairingRefsEqual,
	classifyNodeError,
	PairingRateLimitError
} from '../dist/esm/kernel/session/pairing-code.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'
import { convertLegacyAuthState } from '../dist/esm/migration/convert.js'
import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { ServiceHost } from '../dist/esm/services/host.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { MediaService, isValidMediaDirectPath, isValidMediaDownloadUrl } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterService, parseNewsletterMetadata, normalizeForwardedNewsletterInfo } from '../dist/esm/services/newsletter.js'
import {
	buildNewsletterStatusReactionNode,
	parseChannelStatusNode,
	parseNewsletterStatusAck,
	ChannelStatusService
} from '../dist/esm/services/newsletter-status.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { buildViewOnceText, buildStickerReaction, buildLocationButtonCard, validateBroadcastJidList } from '../dist/esm/services/relay-extras.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'
import { makeStatusStore, extractStatusEntry } from '../dist/esm/services/status-store.js'
import { buildStatusViewReceiptNode, buildStatusReactionPlan } from '../dist/esm/services/status-interactions.js'
import { buildMusicMessage } from '../dist/esm/services/status-stickers.js'
import { buildSticker, sendSticker } from '../dist/esm/services/sticker.js'
import { buildStickerExifPayload, writeStickerExifToWebP, readStickerExifFromWebP } from '../dist/esm/services/sticker-exif.js'
import { ViewOnceDownloader, RecentMessageStore } from '../dist/esm/services/view-once-download.js'
import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore, RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const LONE = '\uD800'
const EMOJI = '\u{1F600}'
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_LONE = `628222${LONE}@s.whatsapp.net`
const GROUP = '120363000000000002@g.us'
const CH = '123@newsletter'

// HB-625 addendum 19: saveSession refuses deep-shape garbage
// at save, so identifier tests seed a genuine record from a
// live pair instead of a stub JSON envelope.
const genuineSessionText = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundleB = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundleB.signedPreKey.keyId, publicKey: bundleB.signedPreKey.keyPair.publicKey, signature: bundleB.signedPreKey.signature },
		oneTimePreKey: { keyId: bundleB.preKeys[0].keyId, publicKey: bundleB.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('222', new TextEncoder().encode('hello'))
	return storeA.loadSession('222.0')
}

const hasCode = (code) => (error) => error && error.code === code
const wf = (value) => typeof value === 'string' && value.isWellFormed()
const tick = () => new Promise((resolve) => setTimeout(resolve, 15))
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iq = (children = []) => node('iq', { type: 'result' }, children)

// Generic service port (fix320-c pattern).
const makePort = (responder) => {
	const port = {
		queries: [],
		sent: [],
		handlers: new Map(),
		async query(queryNode) {
			port.queries.push(queryNode)
			return responder ? responder(queryNode, port.queries.length) : iq()
		},
		sendNode(sentNode) {
			port.sent.push(sentNode)
		},
		onNode(tag, handler) {
			if (!port.handlers.has(tag)) {
				port.handlers.set(tag, new Set())
			}

			port.handlers.get(tag).add(handler)
			return () => port.handlers.get(tag).delete(handler)
		},
		creds() {
			return { me: { id: SELF } }
		},
		inject(injected) {
			for (const handler of [...(port.handlers.get(injected.tag) ?? [])]) {
				handler(injected)
			}
		}
	}
	return port
}

const makeBus = () => {
	const bus = {
		events: [],
		listeners: new Map(),
		on(event, fn) {
			if (!bus.listeners.has(event)) {
				bus.listeners.set(event, new Set())
			}

			bus.listeners.get(event).add(fn)
			return () => bus.listeners.get(event).delete(fn)
		},
		emit(event, payload) {
			bus.events.push([event, payload])
			for (const fn of [...(bus.listeners.get(event) ?? [])]) {
				fn(payload)
			}
		}
	}
	return bus
}

// MessagesService harness (run-2722 probe pattern).
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})
const makeMessages = (signalPatch = {}) => {
	const port = {
		signal: {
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
			peerSessionInfo: async () => undefined,
			...signalPatch
		},
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(sentNode) {
			this.sent.push(sentNode)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(injected) {
			for (const handler of [...(this.handlers.get(injected.tag) ?? [])]) {
				handler(injected)
			}
		}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	return { port, bus, service }
}

// Media upload harness (fix319-e pattern).
class MediaFakePort {
	constructor(hosts = ['up.example.test'], auth = 'auth-token') {
		this.hosts = hosts
		this.auth = auth
		this.me = { id: SELF, name: 'Tester' }
		this.queries = []
	}

	sendNode() {}

	async query(queryNode) {
		this.queries.push(queryNode)
		return node('iq', { type: 'result' }, [
			node('media_conn', { auth: this.auth, ttl: '3600' }, this.hosts.map((hostname) => node('host', { hostname })))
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

const uploadService = (payload, port = new MediaFakePort()) => {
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
	return { media: new MediaService(port, undefined, { fetch }), fetches: () => fetches }
}
const upload = (media) => media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: new Uint8Array(32).fill(9) })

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

// ---- HB-1018 addendum 56: media locators / mimetype / media-conn auth ----

test('HB-1018 add. 56: lone-surrogate media locators, mimetype and media-conn auth refused', async () => {
	assert.equal(isValidMediaDirectPath(`/v/${LONE}`), false)
	assert.equal(isValidMediaDownloadUrl(`https://mmg.whatsapp.net/dl/${LONE}`), false)
	// HB-1021 addendum 1 fixture amendment: a well-formed
	// pair stands in its percent-encoded canonical form;
	// the raw form does not survive URL normalisation
	// unchanged and is refused like every other
	// normalisation equivalent.
	assert.equal(isValidMediaDirectPath(`/v/ok${encodeURIComponent(EMOJI)}`), true)
	assert.equal(isValidMediaDirectPath(`/v/ok${EMOJI}`), false)

	// HB-982 add. 107 (3.0.22): inspector completeness includes the
	// 32-byte fileSha256, so the fixture carries one.
	const image = (mimetype) => ({ imageMessage: { mediaKey: new Uint8Array(32).fill(7), fileSha256: new Uint8Array(32).fill(9), directPath: '/mms/image/xyz', mimetype } })
	const loneMime = inspectMediaDownload(image(`image/jpeg${LONE}`))
	assert.equal(loneMime.status, 'ready')
	// HB-974 add. 54: a broken mimetype substitutes the media
	// type's plain default instead of leaving the verdict bare.
	assert.equal(loneMime.media.mimetype, 'image/jpeg')
	assert.equal(inspectMediaDownload(image('image/jpeg')).media.mimetype, 'image/jpeg')

	// A lone-surrogate media-conn auth used to reach encodeURIComponent
	// and throw a raw URIError; now the upload refuses structurally
	// before any fetch.
	const badAuth = uploadService({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' }, new MediaFakePort(['up.example.test'], `tok${LONE}`))
	await assert.rejects(
		() => upload(badAuth.media),
		(error) => error && typeof error.code === 'string' && error.code.startsWith('service/')
	)
	assert.equal(badAuth.fetches(), 0)
	const control = uploadService({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' })
	assert.equal((await upload(control.media)).directPath, '/dl/ok')
})

// ---- HB-1018 addendum 57: auth-state keys, values, sessions, creds ----

test('HB-1018 add. 57: lone-surrogate auth keys, values, sessions and creds fields refused', async () => {
	const store = new MemoryAuthKeyValueStore()
	await assert.rejects(() => store.set(`k${LONE}`, 'v'), hasCode('auth-state/invalid-key'))
	await assert.rejects(() => store.set('k', `v${LONE}`), hasCode('auth-state/invalid-value'))
	await store.set('k', `v${EMOJI}`)
	assert.equal(await store.get('k'), `v${EMOJI}`)

	const state = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const genuine = await genuineSessionText()
	await assert.rejects(() => state.signalStore.saveSession(`addr${LONE}`, genuine), hasCode('auth-state/invalid-record'))
	await assert.rejects(
		() => state.signalStore.saveSession('628111@s.whatsapp.net', `{"_sessions":{"a":{"x":"${LONE}"}}}`),
		hasCode('auth-state/invalid-record')
	)
	await state.signalStore.saveSession('628111@s.whatsapp.net', genuine)

	assert.throws(
		() => new RedisKeyValueStore({ get: async () => null, set: async () => {}, del: async () => {}, keys: async () => [] }, `auth:${LONE}`),
		hasCode('config/invalid-redis-prefix')
	)

	const creds = { identityKey: b64pair(), noiseKey: b64pair(), registrationId: 1, me: { id: SELF, name: 'Aunu' } }
	assert.throws(() => normalizeCredentials({ ...creds, me: { id: PEER_LONE } }), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials({ ...creds, me: { id: SELF, name: `A${LONE}` } }), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials({ ...creds, pairingCode: `AB${LONE}` }), hasCode('session/bad-credentials'))
	assert.equal(normalizeCredentials({ ...creds, me: { id: SELF, name: `A${EMOJI}` } }).me.name, `A${EMOJI}`)
})

// ---- HB-1018 addendum 58: send identifiers and message-proto mentions/keys ----

test('HB-1018 add. 58: lone-surrogate send identifiers, mentions and message keys refused', async () => {
	const { service, port } = makeMessages()
	await assert.rejects(() => service.send(PEER_LONE, { text: 'hi' }), hasCode('messages/invalid-target'))
	await assert.rejects(() => service.send(PEER, { text: 'hi' }, { messageId: `AB${LONE}` }), hasCode('messages/invalid-input'))
	await assert.rejects(
		() => service.send(GROUP, { text: 'hi' }, { messageId: 'M1', groupMembers: [PEER_LONE] }),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.sent.filter((n) => n.tag === 'message').length, 0)
	service.dispose()

	assert.throws(() => buildMessageProto({ extendedText: { text: 'hi', mentions: [PEER_LONE] } }), hasCode('content/invalid-mentions'))
	assert.throws(
		() => buildMessageProto({ extendedText: { text: 'hi', quoted: { id: `Q${LONE}`, chat: PEER, sender: PEER, stub: { text: 'x' } } } }),
		hasCode('content/invalid-quote-key')
	)
	assert.throws(
		() => buildMessageProto({ reaction: { key: { chat: PEER_LONE, id: 'R1' }, text: EMOJI } }),
		hasCode('content/invalid-message-key')
	)
	const bytes = buildMessageProto({ extendedText: { text: `hi ${EMOJI}`, mentions: [PEER] } })
	assert.ok(bytes.length > 0)
})

// ---- HB-1018 addendum 59: socket URL/headers, payload name, pairing refs ----

test('HB-1018 add. 59: lone-surrogate transport URL/headers, payload push name and pairing refs refused', () => {
	assert.throws(() => new WsTransport({ url: `wss://example.test/${LONE}` }), hasCode('transport/bad-options'))
	assert.throws(
		() => new WsTransport({ url: 'wss://example.test/', headers: { 'x-test': `v${LONE}` } }),
		hasCode('transport/bad-options')
	)
	const okTransport = new WsTransport({ url: 'wss://example.test/' })
	okTransport.dispose()

	const creds = { identityKey: b64pair(), noiseKey: b64pair(), registrationId: 1, me: { id: SELF, name: `A${LONE}` } }
	assert.throws(() => composeClientPayload(creds), hasCode('session/bad-credentials'))
	assert.throws(() => composeClientPayload({ identityKey: b64pair(), noiseKey: b64pair(), registrationId: 1, me: { id: PEER_LONE } }), hasCode('session/bad-credentials'))

	assert.throws(() => normalizePairingPhone(`62812${LONE}`), (error) => error && typeof error.code === 'string')
	assert.throws(() => validatePairingCustomCode(`ABCD${LONE}`), (error) => error && typeof error.code === 'string')
	// A lone surrogate and U+FFFD encode to the same UTF-8 bytes; the
	// refs must not compare equal.
	assert.equal(pairingRefsEqual(`a${LONE}b`, 'a\uFFFDb'), false)
	assert.equal(pairingRefsEqual('ref-1', 'ref-1'), true)
})

// ---- HB-1018 addendum 60: signal store records and error echoes ----

test('HB-1018 add. 60: lone-surrogate session records refused and signal error echoes well-formed', async () => {
	const store = new InMemorySignalStore()
	const genuine = await genuineSessionText()
	await store.saveSession('peer', genuine)
	await assert.rejects(
		() => store.saveSession('peer', `{"x":"${LONE}"}`),
		(error) => error && typeof error.code === 'string' && wf(error.message)
	)
	assert.equal(await store.loadSession('peer'), genuine)

	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(
		() => provider.createGroupSession(`grp${LONE} x`),
		(error) => error && wf(error.message) && wf(JSON.stringify(error.context ?? {}))
	)
})

// ---- HB-1018 addendum 61: group/newsletter display text ----

test('HB-1018 add. 61: lone-surrogate group and newsletter display text refused or omitted', async () => {
	const groupPort = makePort()
	const groups = new GroupsService(groupPort, makeBus())
	await assert.rejects(() => groups.createGroup(`S${LONE}`, [PEER]), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.updateSubject(GROUP, `S${LONE}`), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.updateDescription(GROUP, `D${LONE}`), hasCode('service/invalid-request'))
	assert.equal(groupPort.queries.length, 0)

	const meta = parseGroupNode(
		node('group', { id: '120363000000000002', subject: `S${LONE}` }, [node('description', {}, [node('body', {}, `D${LONE}`)])])
	)
	assert.equal(meta.subject, '')
	assert.equal(meta.description, undefined)
	assert.equal(parseGroupNode(node('group', { id: '120363000000000002', subject: `S${EMOJI}` }, [])).subject, `S${EMOJI}`)

	const newsPort = makePort()
	const newsletters = new NewsletterService(newsPort, makeBus())
	await assert.rejects(() => newsletters.createNewsletter(`N${LONE}`), (error) => error && typeof error.code === 'string')
	await assert.rejects(() => newsletters.createNewsletter('N', `D${LONE}`), (error) => error && typeof error.code === 'string')
	assert.equal(newsPort.queries.length, 0)

	const parsed = parseNewsletterMetadata({
		id: CH,
		thread_metadata: {
			name: { text: `N${LONE}` },
			description: { text: `D${LONE}` },
			invite: `I${LONE}`
		}
	})
	// Item 115: a nameless payload omits name — the refused
	// display text surfaces as absent (undefined), not ''.
	assert.equal(parsed.name, undefined)
	assert.equal(parsed.description, undefined)
	assert.equal(parsed.invite, undefined)
	assert.equal(parseNewsletterMetadata({ id: CH, name: `N ${EMOJI}` }).name, `N ${EMOJI}`)
})

// ---- HB-1018 addendum 62: sticker EXIF, sticker targets, view-once caption ----

test('HB-1018 add. 62: lone-surrogate sticker EXIF fields, targets and view-once caption refused or omitted', async () => {
	assert.throws(() => buildStickerExifPayload({ packName: `P${LONE}` }), (error) => error && typeof error.code === 'string')
	assert.throws(() => buildStickerExifPayload({ emojis: [`${EMOJI}${LONE}`] }), (error) => error && typeof error.code === 'string')
	const stamped = writeStickerExifToWebP(vp8lWebP(64, 64), { packName: `P${EMOJI}`, publisher: 'Aunu' })
	assert.equal(readStickerExifFromWebP(stamped).packName, `P${EMOJI}`)

	let uploads = 0
	const uploadPort = async () => {
		uploads += 1
		return { url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(32).fill(1), directPath: '/x' }
	}
	await assert.rejects(
		() => buildSticker(uploadPort, vp8lWebP(64, 64), { mentions: [PEER_LONE] }),
		(error) => error && typeof error.code === 'string'
	)
	await assert.rejects(
		() => sendSticker({ send: async () => {} }, PEER_LONE, vp8lWebP(64, 64), uploadPort),
		(error) => error && typeof error.code === 'string'
	)
	assert.equal(uploads, 0)

	const store = new RecentMessageStore()
	assert.throws(
		() => store.remember({ id: `M${LONE}`, chatId: PEER, fromMe: false, content: { text: 'x' } }),
		(error) => error && typeof error.code === 'string'
	)
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	const voMessage = (caption) => ({
		chatId: PEER,
		id: 'M1',
		viewOnce: 'v2',
		content: { image: { mediaKey: new Uint8Array(32).fill(3), url: 'https://mmg.whatsapp.net/x', caption } }
	})
	assert.equal((await downloader.downloadViewOnce(voMessage(`cap${LONE}`))).caption, undefined)
	assert.equal((await downloader.downloadViewOnce(voMessage(`cap ${EMOJI}`))).caption, `cap ${EMOJI}`)
})

// ---- HB-1018 addendum 63: inbound recv/retry/receipt identifiers ----

test('HB-1018 add. 63: lone-surrogate inbound identifiers are not committed or receipted verbatim', async () => {
	const { service, port, bus } = makeMessages()
	const events = []
	bus.on('messages.upsert', (payload) => events.push(payload))
	const enc = node('message', { from: PEER, id: `E${LONE}`, type: 'text' }, [node('enc', { type: 'msg' }, new Uint8Array([1]))])
	port.inject(enc)
	await tick()
	assert.equal(events.length, 0)
	assert.equal(port.sent.filter((n) => n.tag === 'receipt').length, 0)

	await assert.rejects(async () => service.readMessages(PEER, [`M${LONE}`]), hasCode('messages/invalid-input'))
	await assert.rejects(async () => service.readMessages(PEER_LONE, ['M1']), hasCode('messages/invalid-input'))
	service.dispose()
})

// ---- HB-1018 addendum 64: message text and relay text builders ----

test('HB-1018 add. 64: lone-surrogate message text, poll text and relay text refused', () => {
	assert.throws(() => buildMessageProto({ text: `hi${LONE}` }), (error) => error && typeof error.code === 'string')
	assert.throws(
		() => buildMessageProto({ pollCreation: { name: 'P', options: [`A${LONE}`], encKey: new Uint8Array(32).fill(3) } }),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => buildMessageProto({ reaction: { key: { chat: PEER, id: `R${LONE}` }, text: EMOJI } }),
		(error) => error && typeof error.code === 'string'
	)
	assert.ok(buildMessageProto({ text: `hi ${EMOJI}` }).length > 0)

	assert.throws(() => buildViewOnceText(`t${LONE}`), (error) => error && typeof error.code === 'string')
	assert.throws(
		() => buildStickerReaction({ remoteJid: PEER, id: 'M1' }, `r${LONE}`),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => buildLocationButtonCard({ latitude: 1, longitude: 2, name: `n${LONE}`, bodyText: 'b', buttonId: 'b1' }),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => buildLocationButtonCard({ latitude: 1, longitude: 2, bodyText: `b${LONE}`, buttonId: 'b1', footerText: `f${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)
})

// ---- HB-1018 addendum 65: payload identity, pairing error text, host names ----

test('HB-1018 add. 65: lone-surrogate payload identity, pairing error text and service names handled', () => {
	// HB-1035 add. 15 (3.0.22): pushName comes from configuration
	// alone, never from the stored identity name.
	const payload = composeClientPayload({ registrationId: 1, me: { id: SELF, name: `A${EMOJI}` } }, { pushName: `A${EMOJI}` })
	assert.equal(payload.pushName, `A${EMOJI}`)
	assert.equal(composeClientPayload({ registrationId: 1, me: { id: SELF, name: `A${EMOJI}` } }).pushName, undefined)

	const classified = classifyNodeError(node('error', { code: `4${LONE}01`, text: `bad${LONE}` }))
	assert.ok(classified)
	assert.ok(wf(classified.message))
	assert.ok(wf(JSON.stringify(classified.context ?? {})))
	const longText = classifyNodeError(node('error', { code: '401', text: `${'x'.repeat(255)}${EMOJI}${'y'.repeat(50)}` }))
	assert.ok(longText)
	assert.ok(wf(longText.message))
	assert.ok(wf(JSON.stringify(longText.context ?? {})))

	const host = new ServiceHost()
	assert.throws(
		() => host.register({ name: `svc${LONE}`, start() {}, dispose() {} }),
		(error) => error && typeof error.code === 'string'
	)
	host.register({ name: 'svc', start() {}, dispose() {} })

	// The pairing dispatch echo names the rejected event; a lone
	// surrogate in it must not ride into the error verbatim.
	const machine = new PairingMachine()
	assert.throws(
		() => machine.dispatch(`ev${LONE}`),
		(error) => error && wf(error.message) && wf(JSON.stringify(error.context ?? {}))
	)
})

// ---- HB-1018 addendum 66: group-session error echoes ----

test('HB-1018 add. 66: group-session and sender-key error echoes are well-formed', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(
		() => provider.createGroupSession(`grp${LONE} x`),
		(error) => error && wf(error.message) && wf(JSON.stringify(error.context ?? {}))
	)
	// A ghost-domain group id rejects with a well-formed echo
	// (a bare opaque host id is accepted by design, HB-1018
	// addendum 33).
	await assert.rejects(
		() => provider.createGroupSession(CH),
		(error) => error && wf(error.message)
	)
})

// ---- HB-1018 addendum 67: communities, newsletter updates, notifications ----

test('HB-1018 add. 67: lone-surrogate community, newsletter-update and notification text refused or omitted', async () => {
	const communityPort = makePort()
	const communities = new CommunitiesService(communityPort, makeBus())
	await assert.rejects(() => communities.communityCreate(`S${LONE}`), (error) => error && typeof error.code === 'string')
	await assert.rejects(() => communities.communityCreate('S', `B${LONE}`), (error) => error && typeof error.code === 'string')
	await assert.rejects(() => communities.communityUpdateSubject(GROUP, `S${LONE}`), (error) => error && typeof error.code === 'string')
	assert.equal(communityPort.queries.length, 0)

	const parsed = parseCommunityNode(
		node('community', { id: GROUP, subject: `S${LONE}` }, [node('description', {}, [node('body', {}, `D${LONE}`)])])
	)
	assert.equal(parsed.subject, '')
	assert.equal(parsed.description, undefined)

	const newsPort = makePort()
	const newsletters = new NewsletterService(newsPort, makeBus())
	await assert.rejects(() => newsletters.updateNewsletterName(CH, `N${LONE}`), (error) => error && typeof error.code === 'string')
	await assert.rejects(() => newsletters.updateNewsletterDescription(CH, `D${LONE}`), (error) => error && typeof error.code === 'string')
	await assert.rejects(() => newsletters.reactToMessage(CH, 'm1', `r${LONE}`), (error) => error && typeof error.code === 'string')
	assert.equal(newsPort.queries.length, 0)

	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: CH, newsletterName: `N${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: CH, accessibilityText: `A${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)

	const bus = makeBus()
	const notifPort = makePort()
	const notifications = new NotificationsService(notifPort, bus)
	notifications.start()
	notifPort.inject(
		node('notification', { from: GROUP, id: 'N1', type: 'w:gp2' }, [
			node('subject', { subject: `S${LONE}` }),
			node('description', {}, `D${LONE}`)
		])
	)
	await tick()
	assert.equal(bus.events.filter(([event]) => event === 'groups.update').length, 0)
	notifPort.inject(
		node('notification', { from: GROUP, id: 'N2', type: 'w:gp2' }, [node('subject', { subject: `S ${EMOJI}` })])
	)
	await tick()
	const updates = bus.events.filter(([event]) => event === 'groups.update')
	assert.equal(updates.length, 1)
	assert.equal(updates[0][1].groups[0].subject, `S ${EMOJI}`)

	notifications.dispose()
})

// ---- HB-1018 addendum 68: link preview, external ad, voice, photo, music ----

test('HB-1018 add. 68: lone-surrogate preview, ad, voice, photo-key and music text refused', async () => {
	assert.throws(
		() => buildSocialPreview({ text: `halo${LONE}`, url: 'https://example.test/x', title: `j${LONE}`, description: `d${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => buildExternalAdReplyContext({ title: `ad${LONE}`, body: `b${LONE}`, thumbnailUrl: `https://example.test/${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)

	const voice = new VoiceRecognitionService({ recognize: async () => ({ text: `halo${LONE}`, language: `id${LONE}` }) })
	await assert.rejects(
		() => voice.recognize({ audio: new Uint8Array([1]), sampleRate: 16000 }),
		hasCode('voice-recognition/invalid-engine-result')
	)

	let sentTo
	const reactions = new PhotoReactions({
		upload: async () => ({ url: 'https://mmg.whatsapp.net/x', fileSha256: new Uint8Array(32).fill(1), directPath: '/x' }),
		send: async (chat) => {
			sentTo = chat
		}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: PEER_LONE, id: `m${LONE}` }, vp8lWebP(64, 64)),
		(error) => error && typeof error.code === 'string'
	)
	assert.equal(sentTo, undefined)
	reactions.dispose()

	// Lone-surrogate music text fails validation before the deferred
	// verdict; valid text reaches the deferred refusal.
	assert.throws(
		() => buildMusicMessage({ title: `lagu${LONE}`, artist: 'artis', url: 'https://example.test/x' }),
		hasCode('content/sticker-invalid-input')
	)
	assert.throws(
		() => buildMusicMessage({ title: 'lagu', artist: 'artis', url: 'https://example.test/x' }),
		hasCode('content/sticker-constructor-deferred')
	)
})

// ---- HB-1018 addendum 69: status store content and migration echoes ----

test('HB-1018 add. 69: lone-surrogate status content refused and migration error echoes well-formed', async () => {
	const store = makeStatusStore()
	assert.throws(
		() => store.saveStatus({ id: 'S1', author: PEER, timestamp: 1, content: { text: `t${LONE}` } }),
		hasCode('runtime/status-invalid-entry')
	)
	assert.throws(
		() => store.saveStatus({ id: 'S1', author: PEER, timestamp: 1, content: { [`k${LONE}`]: 'v' } }),
		hasCode('runtime/status-invalid-entry')
	)
	// HB-818 addendum 1: the extractor is never-throws — a
	// lone-surrogate content extracts to undefined (the entry
	// never surfaces), while the direct saveStatus refusals
	// above keep the structured verdict.
	assert.equal(
		extractStatusEntry({ id: 'S1', chatId: 'status@broadcast', from: PEER, timestamp: 1, content: { text: `t${LONE}` } }),
		undefined
	)
	assert.equal(store.size, 0)
	store.saveStatus({ id: 'S2', author: PEER, timestamp: 1, content: { text: `ok ${EMOJI}` } })
	assert.equal(store.size, 1)

	await assert.rejects(
		() => convertLegacyAuthState(`/tmp/nope${LONE}`),
		(error) => error && wf(error.message) && wf(JSON.stringify(error.context ?? {}))
	)
})

// ---- HB-1018 addendum 70: receipt and media-retry identifiers ----

test('HB-1018 add. 70: lone-surrogate receipt and media-retry identifiers are not emitted verbatim', async () => {
	const { service, port, bus } = makeMessages()
	const receiptEvents = []
	const mediaEvents = []
	bus.on('message-receipt.update', (payload) => receiptEvents.push(payload))
	bus.on('messages.media-update', (payload) => mediaEvents.push(payload))

	// A lone-surrogate participant names nobody: the receipt is
	// announced without it, and an unrecorded lone type is dropped.
	port.inject(node('receipt', { from: GROUP, id: 'R1', type: 'read', participant: PEER_LONE }))
	port.inject(node('receipt', { from: PEER, id: 'R2', type: `read${LONE}` }))
	// A lone-surrogate participants entry is dropped; the valid
	// entry beside it is still announced.
	port.inject(
		node('receipt', { from: GROUP, id: 'R3', type: 'read' }, [
			node('participants', {}, [
				node('participant', { key: PEER_LONE, message_id: 'R3' }),
				node('participant', { key: PEER, message_id: 'R3' })
			])
		])
	)
	// Media-retry: lone id drops the update; lone rmr key/value are
	// not copied into it.
	port.inject(node('receipt', { from: PEER, id: `R${LONE}`, type: 'mediaretry' }))
	port.inject(
		node('receipt', { from: PEER, id: 'R4', type: 'mediaretry', participant: PEER_LONE }, [
			node('rmr', { [`k${LONE}`]: 'v', note: `n${LONE}`, ok: 'yes' })
		])
	)
	await tick()

	// R2's stated type is unrecorded once the lone surrogate
	// is read (HB-723 add. 8): it earns no emit at all.
	assert.equal(receiptEvents.length, 2)
	assert.equal(receiptEvents[0].receipts[0].participant, undefined)
	assert.equal(receiptEvents[0].receipts[0].type, 'read')
	assert.deepEqual(receiptEvents[1].receipts, [{ chatId: GROUP, messageId: 'R3', participant: PEER, type: 'read' }])
	assert.equal(mediaEvents.length, 1)
	assert.equal(mediaEvents[0].updates[0].id, 'R4')
	assert.equal(mediaEvents[0].updates[0].participant, undefined)
	assert.equal(mediaEvents[0].updates[0].ok, 'yes')
	assert.equal(mediaEvents[0].updates[0].note, undefined)
	for (const payload of [...receiptEvents, ...mediaEvents]) {
		assert.ok(wf(JSON.stringify(payload)))
	}

	service.dispose()
})

// ---- HB-1018 addendum 71: encoder display text and media fields ----

test('HB-1018 add. 71: lone-surrogate encoder display text, captions and direct paths refused', () => {
	const bad = (content) =>
		assert.throws(() => buildMessageProto(content), (error) => error && typeof error.code === 'string')
	bad({ extendedText: { text: `t${LONE}` } })
	bad({ extendedText: { text: 't', description: `d${LONE}` } })
	bad({ list: { title: `t${LONE}`, buttonText: 'b', sections: [{ rows: [{ rowId: 'r1', title: 'R' }] }] } })
	bad({ buttons: { contentText: `c${LONE}`, footerText: 'f', buttons: [{ buttonId: 'b1', displayText: 'B' }] } })
	bad({ buttons: { contentText: 'c', footerText: `f${LONE}`, buttons: [{ buttonId: 'b1', displayText: 'B' }] } })
	bad({ location: { latitude: 1, longitude: 2, address: `a${LONE}` } })
	bad({ interactive: { bodyText: `b${LONE}`, buttons: [{ name: 'cta', paramsJson: '{"id":"p1"}' }] } })
	bad({ interactive: { bodyText: 'b', footerText: `f${LONE}`, buttons: [{ name: 'cta', paramsJson: '{"id":"p1"}' }] } })
	bad({ interactive: { headerTitle: `h${LONE}`, bodyText: 'b', buttons: [{ name: 'cta', paramsJson: '{"id":"p1"}' }] } })
	bad({ stickerPack: { stickerPackId: 'pack1', name: `n${LONE}`, publisher: 'p', stickers: [{ fileName: '01.webp' }] } })
	bad({ stickerPack: { stickerPackId: 'pack1', name: 'n', publisher: `p${LONE}`, stickers: [{ fileName: '01.webp' }] } })
	bad({ image: { mediaKey: new Uint8Array(32).fill(1), directPath: '/x', caption: `c${LONE}` } })
	bad({ image: { mediaKey: new Uint8Array(32).fill(1), directPath: `/x${LONE}` } })
	bad({ image: { mediaKey: new Uint8Array(32).fill(1), directPath: 42 } })
	assert.ok(buildMessageProto({ extendedText: { text: `ok ${EMOJI}` } }).length > 0)
})

// ---- HB-1018 addendum 72: creds echoes and pairing/client mode echoes ----

test('HB-1018 add. 72: lone-surrogate creds fields refused and label/mode echoes well-formed', async () => {
	const creds = normalizeCredentials({ identityKey: b64pair(), noiseKey: b64pair(), registrationId: 1, me: { id: SELF, name: 'Aunu' } })
	assert.throws(() => snapshotCredentials({ ...creds, me: { id: SELF, name: `A${LONE}` } }), hasCode('session/bad-credentials'))

	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		() => credsStore.save({ ...creds, me: { id: SELF, name: `A${LONE}` } }),
		(error) => error && typeof error.code === 'string'
	)

	assert.throws(
		() => normalizeKeyMaterial('!!not-base64', 32, `label${LONE}`),
		(error) => error && wf(error.message) && wf(JSON.stringify(error.context ?? {}))
	)

	const rateLimit = new PairingRateLimitError(1000, `slow down${LONE}`)
	assert.ok(wf(rateLimit.message))
})

// ---- HB-1018 addendum 73: signal store-returned echoes and truncation ----

test('HB-1018 add. 73: lone-surrogate store-returned signal values echo well-formed', async () => {
	const backing = new InMemorySignalStore()
	backing.loadPreKey = async () => ({ keyId: `k${LONE}`, keyPair: { publicKey: pub(3), privateKey: new Uint8Array(32) } })
	backing.preKeyIds = async () => [1]
	backing.loadRegistrationId = async () => `r${LONE}`
	const provider = new EngineSignalProvider(backing)
	// HB-967 add. 5/6 + HB-609 add. 82 (batch 3.0.24): malformed
	// store-returned identity material now heals (fresh mint / domain
	// re-mint) instead of rejecting; the healed values are numeric
	// and well-formed, so no lone surrogate is ever echoed.
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628222' })
	assert.ok(Number.isSafeInteger(bundle.signedPreKey.keyId) && wf(JSON.stringify(bundle)))
	const healedRegId = await provider.registrationId()
	assert.ok(Number.isSafeInteger(healedRegId) && healedRegId >= 1 && healedRegId <= 16383)

	// A valid emoji pair straddling the 128-char identifier cap must
	// truncate pair-safely in the echoed context. HB-609 add. 82
	// (batch 3.0.24): the poisoned store above now heals, so the
	// refusal is driven by the id itself (lone surrogate tail).
	const longId = `${'g'.repeat(127)}${EMOJI}${'x'.repeat(20)}\uD800`
	await assert.rejects(
		() => provider.createGroupSession(longId),
		(error) => error && wf(error.message) && wf(JSON.stringify(error.context ?? {}))
	)
})

// ---- HB-1018 addendum 74: status, vote, contacts, history, appstate ----

test('HB-1018 add. 74: lone-surrogate status/vote/contact/history/appstate text refused or omitted', async () => {
	assert.throws(
		() => buildNewsletterStatusReactionNode({ jid: CH, serverId: `m${LONE}`, reaction: EMOJI }),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => buildNewsletterStatusReactionNode({ jid: CH, serverId: 'm1', reaction: `r${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => parseChannelStatusNode(node('status', { from: CH, id: `m${LONE}`, type: `t${LONE}` })),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => parseNewsletterStatusAck(node('ack', { id: `a${LONE}` })),
		(error) => error && typeof error.code === 'string'
	)

	const channelStatus = new ChannelStatusService(makePort(), async () => ({ id: CH, name: 'C', viewerRole: 'OWNER' }))
	await assert.rejects(() => channelStatus.postTextStatus(CH, `t${LONE}`), (error) => error && typeof error.code === 'string')

	assert.throws(
		() => buildStatusViewReceiptNode({ id: `m${LONE}`, author: PEER }),
		(error) => error && typeof error.code === 'string'
	)
	assert.throws(
		() => buildStatusReactionPlan({ id: 'm1', author: PEER, own: SELF, reaction: `r${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)

	const poll = new NewsletterVotePoll(async () => ({ acknowledged: true }))
	await assert.rejects(() => poll.vote(CH, { serverId: `m${LONE}`, options: ['Yes'] }), (error) => error && typeof error.code === 'string')
	await assert.rejects(() => poll.vote(CH, { serverId: 'm1', options: [`Y${LONE}`] }), (error) => error && typeof error.code === 'string')

	const patches = []
	const contacts = new ContactsService(makePort(), makeBus(), { applyPatch: async (spec) => patches.push(spec) })
	await assert.rejects(() => contacts.addOrEditContact(PEER, { fullName: `N${LONE}` }), (error) => error && typeof error.code === 'string')
	await assert.rejects(
		() => contacts.addOrEditContact(PEER, { fullName: 'N', firstName: `F${LONE}` }),
		(error) => error && typeof error.code === 'string'
	)
	assert.equal(patches.length, 0)

	const statusContacts = new ContactsService(
		makePort(() =>
			iq([node('usync', {}, [node('list', {}, [node('user', { jid: PEER }, [node('status', {}, `s${LONE}`)])])])])
		)
	)
	assert.equal((await statusContacts.fetchStatus(PEER)).status, null)

	const processed = processHistoryDocument({
		syncType: 0,
		conversations: [
			{
				id: PEER,
				name: `N${LONE}`,
				displayName: `D${LONE}`,
				username: `U${LONE}`,
				messages: [
					{
						message: {
							key: { id: 'M1', remoteJid: PEER },
							messageTimestamp: 1,
							pushName: `P${LONE}`,
							message: { conversation: 'hi' }
						}
					}
				]
			},
			{ id: '628333@s.whatsapp.net', name: `Ok ${EMOJI}`, messages: [] }
		]
	})
	assert.equal(processed.chats[0].name, undefined)
	assert.equal(processed.chats[0].displayName, undefined)
	assert.equal(processed.chats[0].username, undefined)
	assert.equal(processed.contacts[0].name, undefined)
	assert.equal(processed.messages[0].pushName, undefined)
	assert.equal(processed.chats[1].name, `Ok ${EMOJI}`)

	const keys = () => ({
		keys: () => ({
			keyId: new Uint8Array([1]),
			indexKey: new Uint8Array(32).fill(2),
			valueEncryptionKey: new Uint8Array(32).fill(3),
			valueMacKey: new Uint8Array(32).fill(4),
			snapshotMacKey: new Uint8Array(32).fill(5),
			patchMacKey: new Uint8Array(32).fill(6)
		})
	})
	const patcher = new AppStatePatcher(makePort(), keys())
	const spec = { collection: 'regular_low', index: ['archive', PEER], apiVersion: 3, operation: 'SET', actionField: 1, actionInner: new Uint8Array([8, 1]) }
	assert.throws(() => patcher.buildPatchNode({ ...spec, collection: `c${LONE}` }), (error) => error && typeof error.code === 'string')
	assert.throws(() => patcher.buildPatchNode({ ...spec, index: [`i${LONE}`] }), (error) => error && typeof error.code === 'string')
	assert.throws(
		() => patcher.resyncCollection(`c${LONE}`, { version: 1, hash: new Uint8Array(128), indexValueMap: new Map() }),
		(error) => error && typeof error.code === 'string'
	)
})

// ---- HB-1018 addendum 75: upload response URL ----

test('HB-1018 add. 75: lone-surrogate upload response URL never embedded verbatim', async () => {
	// Batch 3.0.27 (HB-878 add.27): the lone-surrogate url is dropped
	// and rebuilt clean from host + directPath.
	const bad = uploadService({ direct_path: '/dl/ok', url: `https://mmg.whatsapp.net/dl/${LONE}` })
	const out = await upload(bad.media)
	assert.equal(out.url, 'https://up.example.test/dl/ok')
	assert.equal(out.directPath, '/dl/ok')
	assert.equal(isValidMediaDownloadUrl(`https://mmg.whatsapp.net/dl/ok${EMOJI}`), true)
})

// ---- HB-1018 addendum 76: recv predicates (usernames, recipient, server_id) ----

test('HB-1018 add. 76: lone-surrogate recv identifiers are not stored or emitted verbatim', async () => {
	const { service, port, bus } = makeMessages()
	const upserts = []
	bus.on('messages.upsert', (payload) => upserts.push(payload))
	// Own-device echo: a lone-surrogate recipient must not become
	// the commit chat, and a lone-surrogate username is not stored.
	const own = node(
		'message',
		{ from: SELF, id: 'M1', type: 'text', recipient: PEER_LONE, peer_recipient_username: `u${LONE}` },
		[node('enc', { type: 'msg' }, new Uint8Array([1]))]
	)
	port.inject(own)
	// Inbound peer stanza with a lone-surrogate username.
	port.inject(node('message', { from: PEER, id: 'M2', type: 'text', username: `u${LONE}` }, [node('enc', { type: 'msg' }, new Uint8Array([1]))]))
	await tick()
	assert.equal(upserts.length, 2)
	for (const payload of upserts) {
		assert.ok(wf(JSON.stringify(payload)))
		assert.notEqual(payload.message.chatId, PEER_LONE)
		assert.equal(payload.message.remoteJidUsername, undefined)
	}

	assert.equal(port.sent.filter((n) => JSON.stringify(n).includes(LONE)).length, 0)
	service.dispose()

	// A lone-surrogate newsletter server_id names no message.
	const newsletters = new NewsletterService(
		makePort(() =>
			iq([
				node('message_updates', {}, [
					node('message', { server_id: `s${LONE}`, id: 'm1' }),
					node('message', { server_id: 's2', id: 'm2' })
				])
			])
		),
		makeBus()
	)
	const refs = await newsletters.fetchMessages(CH, 2)
	assert.equal(refs[0].serverId, undefined)
	assert.equal(refs[1].serverId, 's2')
})

// ---- HB-1018 addendum 77: send-path residue identifiers (run-2722 C1-C6) ----

test('HB-1018 add. 77: lone-surrogate send-path residue identifiers refused', async () => {
	const { service, port } = makeMessages()
	// C1: opts.messageId
	await assert.rejects(() => service.send(PEER, { text: 'hi' }, { messageId: `AB${LONE}` }), hasCode('messages/invalid-input'))
	// C2: groupMembers entry
	await assert.rejects(
		() => service.send(GROUP, { text: 'hi' }, { messageId: 'C2', groupMembers: [PEER_LONE] }),
		hasCode('messages/invalid-input')
	)
	// C5: chatJid target (echo sanitized at the error boundary)
	await assert.rejects(
		() => service.send(PEER_LONE, { text: 'hi' }),
		(error) => hasCode('messages/invalid-target')(error) && wf(error.message) && wf(JSON.stringify(error.context ?? {}))
	)
	assert.equal(port.sent.filter((n) => n.tag === 'message').length, 0)
	// C-C2 control: a valid emoji messageId is accepted.
	const stored = await service.send(PEER, { text: 'hi' }, { messageId: `AB${EMOJI}` })
	assert.equal(stored.id, `AB${EMOJI}`)
	service.dispose()

	// C3: SendQueue chatId
	let queuedTo
	const queue = createSendQueue(async (chatId) => {
		queuedTo = chatId
		return 'ok'
	})
	await assert.rejects(() => queue.send(PEER_LONE, { text: 'hi' }), hasCode('runtime/send-queue-invalid-entry'))
	assert.equal(queuedTo, undefined)
	assert.equal(await queue.send(PEER, { text: 'hi' }), 'ok')
	queue.dispose()

	// C4: mentions in the encoder
	assert.throws(() => buildMessageProto({ extendedText: { text: 'hi', mentions: [PEER_LONE] } }), hasCode('content/invalid-mentions'))

	// C6: broadcast JID list entries
	assert.throws(() => validateBroadcastJidList([`123${LONE}@broadcast`]), hasCode('service/broadcast-invalid-list'))
	assert.deepEqual(validateBroadcastJidList(['123@broadcast']), ['123@broadcast'])
})
