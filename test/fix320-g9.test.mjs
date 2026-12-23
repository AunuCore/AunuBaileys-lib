// fix320-g9.test.mjs — batch 3.0.20 group G9 (HB-975 addenda 34-46).
// The array-as-object family: an array carrying the expected fields as
// properties used to pass `typeof === 'object'` guards and function as
// the record it impersonated. Every site below must now refuse the
// array with its structured error (or, on the receive path, treat it
// as absent evidence). Fully offline against stubs and in-memory
// stores, mirroring the adjudication probes of runs 2708-2721.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { createClient } from '../dist/esm/client/client.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { createConnectVersionResolver } from '../dist/esm/client/wa-version.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { FrameReassembler, NoiseInitiator, STREAM_HEADER, TransportCipher, verifyCertChain } from '../dist/esm/kernel/session/noise.js'
import { PairingCodeManager, buildPairingCompanionHelloNode } from '../dist/esm/kernel/session/pairing-code.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { applyMigration } from '../dist/esm/migration/convert.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { assertAddressable, buildOutgoing, MentionReconciler, relayOutgoing } from '../dist/esm/services/content.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'
import { ServiceHost } from '../dist/esm/services/host.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { ChannelStatusReceiver, ChannelStatusService, makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'
import { buildMusicMessage } from '../dist/esm/services/status-stickers.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MongoKeyValueStore, RedisKeyValueStore, SingleFileKeyValueStore, SqlKeyValueStore } from '../dist/esm/store/auth-state.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const CH = '123@newsletter'
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? err.code : String(err))
const throwsCode = (fn, code) => assert.throws(fn, (err) => codeOf(err) === code)
const rejectsCode = async (fn, code) => assert.rejects(fn, (err) => codeOf(err) === code)
const arr = (props) => Object.assign([], props)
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
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

// ---- MessagesService harness (runs 2714/2721 shape) --------------------------

function makeMessages(opts = {}) {
	const plaintext = buildMessageProto({ text: 'hi' })
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
	const port = {
		signal,
		identity: opts.identity ?? new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
			this.handlers.get(tag).add(handler)
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: opts.creds ?? (() => ({ me: { id: SELF } })),
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) handler(node)
		}
	}
	const bus = new TypedBus()
	const ev = { upsert: [], fail: [], receiptUpdate: [], mediaUpdate: [], groupUnavailable: [] }
	bus.on('messages.upsert', (e) => ev.upsert.push(e.message))
	bus.on('messages.decrypt-failure', (e) => ev.fail.push(e))
	bus.on('message-receipt.update', (e) => ev.receiptUpdate.push(e))
	bus.on('messages.media-update', (e) => ev.mediaUpdate.push(e))
	bus.on('messages.group-session-unavailable', (e) => ev.groupUnavailable.push(e))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		...(opts.store ? { store: opts.store } : {})
	})
	service.start()
	return { port, bus, ev, service }
}
const encNode = (attrs, type = 'msg') => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type }, content: new Uint8Array([9, 9, 9]) }]
})
const retryReceiptsOf = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
const corrupt = () => {
	throw new SignalError('corrupt-session', 'corrupt')
}

// ---- HB-975 addendum 34: send-path residuals --------------------------------

test('HB-975 add. 34: array peerBundle/groupPeerBundles, identity, creds me and builder options are refused', async () => {
	const h = makeMessages()
	try {
		await rejectsCode(() => h.service.send(PEER, { text: 'hi' }, { peerBundle: [] }), 'messages/invalid-input')
		await rejectsCode(
			() => h.service.send(GROUP, { text: 'hi' }, { groupMembers: ['628333@s.whatsapp.net'], groupPeerBundles: [] }),
			'messages/invalid-input'
		)
		await rejectsCode(
			() => h.service.send(GROUP, { text: 'hi' }, { groupMembers: ['628333@s.whatsapp.net'], groupPeerBundles: { '628333': [] } }),
			'messages/invalid-input'
		)
	} finally {
		await h.service.dispose()
	}

	const identityArr = arr({ pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false })
	throwsCode(() => makeMessages({ identity: identityArr }), 'messages/invalid-input')

	// An array creds().me names no self: the stored record carries no
	// from claim instead of the array's id property.
	const meArr = arr({ id: SELF })
	const h2 = makeMessages({ creds: () => ({ me: meArr }) })
	try {
		const stored = await h2.service.send(PEER, { text: 'hi' })
		assert.equal(stored.from, '')
	} finally {
		await h2.service.dispose()
	}

	throwsCode(() => buildOutgoing({ text: 'hi' }, arr({ legacyInteractive: true })), 'content/invalid-options')
	throwsCode(() => buildMessageProto({ text: 'hi' }, arr({ viewOnce: 'v2' })), 'content/invalid-options')
})

// ---- HB-975 addendum 35: socket/pairing residuals ----------------------------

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
const baseCreds = () =>
	normalizeCredentials({ identityKey: IDENTITY_PAIR, noiseKey: NOISE_PAIR, registrationId: 42 })
const regCreds = () =>
	normalizeCredentials({
		identityKey: IDENTITY_PAIR,
		noiseKey: NOISE_PAIR,
		registrationId: 42,
		me: { id: SELF, name: 'Rig' }
	})
const helloNode = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-01') }]
		}
	]
})
const pairingHost = () => {
	let current = baseCreds()
	return { getCreds: () => current, setCreds: (creds) => (current = creds), saveCreds: async () => {}, isRegistered: () => false }
}

test('HB-975 add. 35: array payload/reconnect/host/version-store/pairing/frame/watchdog inputs are refused', async () => {
	throwsCode(() => composeClientPayload(arr({ me: { id: SELF } })), 'session/bad-credentials')
	const meArrCreds = regCreds()
	meArrCreds.me = arr({ id: SELF })
	throwsCode(() => composeClientPayload(meArrCreds), 'session/bad-credentials')
	throwsCode(
		() => composeClientPayload(baseCreds(), {}, arr({ signedPreKey: { keyId: 1, publicKey: new Uint8Array(32), signature: new Uint8Array(64) } })),
		'session/bad-credentials'
	)
	throwsCode(
		() =>
			composeClientPayload(baseCreds(), {}, {
				signedPreKey: arr({ keyId: 1, publicKey: new Uint8Array(32), signature: new Uint8Array(64) })
			}),
		'session/bad-credentials'
	)
	const identityArrCreds = baseCreds()
	identityArrCreds.identityKey = arr({ publicKey: new Uint8Array(32) })
	throwsCode(
		() => composeClientPayload(identityArrCreds, {}, { signedPreKey: { keyId: 1, publicKey: new Uint8Array(32), signature: new Uint8Array(64) } }),
		'session/bad-credentials'
	)
	throwsCode(() => composeClientPayload(regCreds(), { appVersion: arr({ primary: 2, secondary: 3000, tertiary: 1 }) }), 'session/bad-client-payload-options')

	throwsCode(
		() => createReconnectManager(arr({ connect: async () => ({}), sleep: async () => {}, antiBan: false })),
		'runtime/reconnect-invalid-options'
	)

	const host = new ServiceHost()
	throwsCode(() => host.register(arr({ name: 'arr', start: () => {}, dispose: () => {} })), 'config/invalid-service')

	throwsCode(
		() => createVersionStore(arr({ storage: { read: async () => undefined, write: async () => {} }, fetchLatest: async () => [2, 3000, 1] })),
		'runtime/version-invalid-options'
	)
	throwsCode(
		() => createVersionStore({ storage: arr({ read: async () => undefined, write: async () => {} }), fetchLatest: async () => [2, 3000, 1] }),
		'runtime/version-invalid-options'
	)

	throwsCode(
		() =>
			new PairingCodeManager(
				arr({
					port: { query: async () => helloNode(), sendNode: () => {} },
					host: pairingHost(),
					setTimer: () => 1,
					clearTimer: () => {}
				})
			),
		'session/bad-pairing-code-options'
	)
	throwsCode(
		() =>
			new PairingCodeManager({
				port: arr({ query: async () => helloNode(), sendNode: () => {} }),
				host: pairingHost(),
				setTimer: () => 1,
				clearTimer: () => {}
			}),
		'session/bad-pairing-code-options'
	)
	throwsCode(
		() =>
			new PairingCodeManager({
				port: { query: async () => helloNode(), sendNode: () => {} },
				host: arr(pairingHost()),
				setTimer: () => 1,
				clearTimer: () => {}
			}),
		'session/bad-pairing-code-options'
	)

	throwsCode(() => new FrameReassembler(arr({ partialFrameTimeoutMs: 0 })), 'session/bad-frame-options')
	throwsCode(() => new SessionWatchdogService({ bus: arr({ emit: () => {} }) }), 'service/invalid-request')
})

// ---- HB-975 addendum 36: memory-store residuals ------------------------------

test('HB-975 add. 36: array identity/pre-key/sender-key records are refused at the store boundary', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	const store = new InMemorySignalStore()

	await rejectsCode(() => store.saveIdentity(arr({ publicKey: identity.publicKey, privateKey: identity.privateKey })), 'signal/invalid-record')
	const preKey = bundle.preKeys[0]
	await rejectsCode(() => store.savePreKey(arr({ keyId: preKey.keyId, keyPair: preKey.keyPair })), 'signal/invalid-record')
	await rejectsCode(
		() => store.savePreKey({ keyId: 4242, keyPair: arr({ publicKey: preKey.keyPair.publicKey, privateKey: preKey.keyPair.privateKey }) }),
		'signal/invalid-record'
	)
	const signed = bundle.signedPreKey
	await rejectsCode(
		() => store.saveSignedPreKey(arr({ keyId: signed.keyId, keyPair: signed.keyPair, signature: signed.signature })),
		'signal/invalid-record'
	)
	const state = { keyId: 7, iteration: 0, chainKey: new Uint8Array(32).fill(3), signingPublicKey: identity.publicKey, skippedMessageKeys: [] }
	await rejectsCode(() => store.saveSenderKeyState('g:alice.1', arr(state)), 'signal/invalid-record')
	await rejectsCode(
		() => store.saveSenderKeyState('g:bob.1', { ...state, iteration: 5, skippedMessageKeys: [arr({ iteration: 0, messageKey: new Uint8Array(32).fill(9) })] }),
		'signal/invalid-record'
	)
	assert.equal(await store.loadIdentity(), undefined)
})

// ---- HB-975 addendum 37: focus-4 constructor/input residuals -----------------

const iqNode = (children = []) => ({ tag: 'iq', attrs: { type: 'result' }, content: children })
const mexNode = (path, payload) => iqNode([{ tag: 'result', attrs: {}, content: JSON.stringify({ data: { [path]: payload } }) }])
const mkServicePort = (responder) => {
	const port = {
		queries: [],
		sent: [],
		handler: null,
		async query(node) {
			port.queries.push(node)
			return responder ? responder(node, port.queries.length) : iqNode()
		},
		sendNode(node) {
			port.sent.push(node)
		},
		onNode(tag, fn) {
			port.handler = fn
			return () => {
				port.handler = null
			}
		},
		creds() {
			return { me: { id: '628222@s.whatsapp.net' } }
		}
	}
	return port
}
const mkServiceBus = () => {
	const bus = {
		events: [],
		listeners: new Map(),
		on(ev, fn) {
			if (!bus.listeners.has(ev)) bus.listeners.set(ev, new Set())
			bus.listeners.get(ev).add(fn)
			return () => { bus.listeners.get(ev).delete(fn) } // fix1992: void ack; delete() boolean is a refused primitive ack
		},
		emit(ev, payload) {
			bus.events.push([ev, payload])
			for (const fn of [...(bus.listeners.get(ev) ?? [])]) fn(payload)
		}
	}
	return bus
}
const appKeys = () => ({
	keys: () => ({
		keyId: new Uint8Array([1]),
		indexKey: new Uint8Array(32).fill(2),
		valueEncryptionKey: new Uint8Array(32).fill(3),
		valueMacKey: new Uint8Array(32).fill(4),
		snapshotMacKey: new Uint8Array(32).fill(5),
		patchMacKey: new Uint8Array(32).fill(6)
	})
})
const patchSpec = { collection: 'regular_low', index: ['archive', '628628@s.whatsapp.net'], apiVersion: 3, operation: 'SET', actionField: 1, actionInner: new Uint8Array([8, 1]) }

test('HB-975 add. 37: array newsletter/appstate ports, forward sender and mex payload are refused or ignored', async () => {
	throwsCode(
		() => new NewsletterService(arr({ query: async () => mexNode('xwa2_newsletter_join_v2', {}), onNode: () => () => {} }), mkServiceBus()),
		'service/invalid-request'
	)
	throwsCode(() => new NewsletterService(mkServicePort(), arr({ emit: () => {}, on: () => () => {} })), 'service/invalid-request')
	throwsCode(() => new AppStatePatcher(arr({ query: async () => iqNode(), onNode: () => () => {} }), appKeys()), 'service/invalid-request')
	throwsCode(() => new AppStatePatcher(mkServicePort(), arr({ keys: appKeys().keys })), 'service/invalid-request')

	const newsletter = new NewsletterService(mkServicePort(), mkServiceBus())
	await rejectsCode(
		() =>
			newsletter.sendForwardChannel('123@newsletter', { text: { text: 'hi' } }, { newsletterJid: '123@newsletter', newsletterName: 'Chan' }, arr({ send: async () => 'sent-id' })),
		'service/send-forward-no-transport'
	)

	// A mex payload whose data/payload slots are arrays emits nothing.
	const port = mkServicePort()
	const bus = mkServiceBus()
	const notifications = new NotificationsService(port, bus)
	notifications.start()
	try {
		port.handler({
			tag: 'notification',
			attrs: { from: 's.whatsapp.net', id: 'n1', type: 'mex' },
			content: [{ tag: 'update', attrs: { op_name: 'MessageCappingInfoNotification' }, content: JSON.stringify({ data: [] }) }]
		})
		port.handler({
			tag: 'notification',
			attrs: { from: 's.whatsapp.net', id: 'n2', type: 'mex' },
			content: [
				{
					tag: 'update',
					attrs: { op_name: 'MessageCappingInfoNotification' },
					content: JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: [] } })
				}
			]
		})
		assert.equal(bus.events.filter(([ev]) => ev === 'message-capping.update').length, 0)
	} finally {
		notifications.dispose()
	}
})

// ---- HB-975 addendum 38: media-adjacent residuals ----------------------------

const webpBytes = () => {
	const bits = 9 | (9 << 14)
	const chunk = new Uint8Array([0x56, 0x50, 0x38, 0x4c, 5, 0, 0, 0, 0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff, 0])
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	out[4] = (out.length - 8) & 0xff
	out[5] = ((out.length - 8) >> 8) & 0xff
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}
const stickerDescriptor = () => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	directPath: '/v/x',
	fileSha256: new Uint8Array(32).fill(1),
	fileEncSha256: new Uint8Array(32).fill(2),
	mediaKey: new Uint8Array(32).fill(3)
})

test('HB-975 add. 38: array voice engine, music options, photo key/options and tap event are refused or ignored', async () => {
	throwsCode(() => new VoiceRecognitionService(arr({ recognize: async () => ({ text: 'halo' }) })), 'voice-recognition/invalid-engine')
	throwsCode(() => buildMusicMessage({ title: 'lagu', url: 'https://example.test/x' }, arr({ allowedHosts: ['example.test'] })), 'content/sticker-invalid-input')

	const photo = new PhotoReactions({ upload: async () => stickerDescriptor(), send: async () => {} })
	await rejectsCode(() => photo.sendStickerReaction(arr({ chat: '628628@s.whatsapp.net', id: 'm1' }), webpBytes()), 'runtime/photo-reaction-invalid-key')
	await rejectsCode(
		() => photo.sendStickerReaction({ chat: '628628@s.whatsapp.net', id: 'm1' }, webpBytes(), arr({ count: 2 })),
		'runtime/photo-reaction-invalid-options'
	)
	photo.dispose()

	let handler
	let seen
	const watcher = new ReactionTapWatcher(
		{
			onReaction: (fn) => {
				handler = fn
				return () => {}
			}
		},
		(event) => {
			seen = event
		},
		{ allow: () => true }
	)
	handler(arr({ key: { chat: '628628@s.whatsapp.net', id: 'm1' }, emoji: '\u{1F600}', reactor: '628628@s.whatsapp.net', timestampMs: Date.now() }))
	watcher.stop()
	assert.equal(seen, undefined)
})

// ---- HB-975 addendum 39: auth-state client/target/entry residuals ------------

test('HB-975 add. 39: array sql/mongo/redis clients, migration targets and status entries are refused', async () => {
	throwsCode(() => new SqlKeyValueStore(arr({ execute: async () => {}, query: async () => [] }), 'sqlite'), 'config/invalid-sql-client')
	throwsCode(
		() =>
			new MongoKeyValueStore(
				arr({
					findOne: async () => null,
					updateOne: async () => ({ acknowledged: true }),
					deleteOne: async () => ({ acknowledged: true }),
					find: () => ({ toArray: async () => [] })
				})
			),
		'config/invalid-mongo-collection'
	)
	throwsCode(
		() => new RedisKeyValueStore(arr({ get: async () => null, set: async () => 'OK', del: async () => 1, keys: async () => [] })),
		'config/invalid-redis-client'
	)

	// HB-795 add. 43 (3.0.22): genuine pairs, so the array-target
	// refusal — not pair consistency — is what applyMigration hits.
	const pair = () => {
		const { publicKey, privateKey } = generateKeyPairSync('x25519')
		return {
			publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
			privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
		}
	}
	const migrationResult = () => ({
		creds: { identityKey: pair(), noiseKey: pair(), registrationId: 7 },
		preKeys: [],
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		lidMappings: []
	})
	const signalStore = () => ({
		saveIdentity: async () => {},
		saveRegistrationId: async () => {},
		savePreKey: async () => {},
		saveSignedPreKey: async () => {},
		saveSession: async () => {},
		savePeerIdentity: async () => {},
		saveSenderKeyState: async () => {}
	})
	await rejectsCode(
		() => applyMigration(migrationResult(), arr({ credsStore: { save: async () => {} }, signalStore: signalStore() })),
		'migration/bad-targets'
	)
	await rejectsCode(
		() => applyMigration(migrationResult(), { credsStore: arr({ save: async () => {} }), signalStore: arr(signalStore()) }),
		'migration/bad-targets'
	)

	const statusStore = makeStatusStore()
	assert.equal(statusStore.saveStatus(arr({ id: 'm1', author: 'a@x', timestamp: 1, content: { text: 'x' } })), undefined)
	assert.equal(statusStore.size, 0)
	assert.equal(
		extractStatusEntry(arr({ chatId: 'status@broadcast', id: 'm1', from: 'a@x', timestamp: 1, content: { text: 'x' } })),
		undefined
	)
})

// ---- HB-975 addendum 40: receive/retry residuals -----------------------------

test('HB-975 add. 40: array stored record, recovery bundle parts, enc child, rmr attrs and participant entry carry no effect', async () => {
	// Stored record array: readMessages sends no receipt for it.
	const recordArr = arr({ id: 'IN1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'x' } })
	const h1 = makeMessages({ store: { upsert: () => {}, get: () => recordArr } })
	try {
		const sent = await h1.service.readMessages(PEER, ['IN1'])
		assert.equal(sent, 0)
		assert.equal(h1.port.sent.filter((node) => node.tag === 'receipt').length, 0)
	} finally {
		await h1.service.dispose()
	}

	// Recovery bundle arrays: the retry receipt carries no keys.
	for (const signalOver of [
		{ ownPreKeyBundle: async () => arr(goodBundle()) },
		{ identityKeyPair: async () => arr({ publicKey: pub(12) }) },
		{
			ownPreKeyBundle: async () => ({
				signedPreKey: arr({ keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) }),
				preKeys: goodBundle().preKeys
			})
		}
	]) {
		const h = makeMessages({ signal: { decryptFromPeer: corrupt, ...signalOver } })
		try {
			h.port.inject(encNode({ from: PEER, id: 'B40' }))
			await settle()
			const receipt = retryReceiptsOf(h.port)[0]
			const hasKeys = Array.isArray(receipt?.content) && receipt.content.some((child) => child.tag === 'keys')
			assert.equal(hasKeys, false)
		} finally {
			await h.service.dispose()
		}
	}

	// Enc child array: no upsert, no receipt.
	const h2 = makeMessages()
	try {
		h2.port.inject({ tag: 'message', attrs: { from: PEER, id: 'B5' }, content: [arr({ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) })] })
		await settle()
		assert.equal(h2.ev.upsert.length, 0)
		assert.equal(h2.port.sent.filter((node) => node.tag === 'receipt').length, 0)
	} finally {
		await h2.service.dispose()
	}

	// Rmr attrs array: the media update carries no copied path.
	const h3 = makeMessages()
	try {
		h3.port.inject({
			tag: 'receipt',
			attrs: { from: PEER, id: 'B6', type: 'mediaretry' },
			content: [{ tag: 'rmr', attrs: arr({ path: '/x', hash: 'abc' }), content: new Uint8Array([1]) }]
		})
		await settle()
		assert.equal(h3.ev.mediaUpdate[0]?.updates[0]?.path ?? null, null)
	} finally {
		await h3.service.dispose()
	}

	// Participant entry array: no per-participant receipt update.
	const h4 = makeMessages()
	try {
		h4.port.inject({
			tag: 'receipt',
			attrs: { from: GROUP, id: 'B7', type: 'delivery' },
			content: [{ tag: 'participants', attrs: {}, content: [arr({ tag: 'participant', attrs: { key: PEER, message_id: 'B7' } })] }]
		})
		await settle()
		// Only the stanza-level receipt remains; the array entry
		// contributes no per-participant receipt.
		const allReceipts = h4.ev.receiptUpdate.flatMap((update) => update.receipts)
		assert.equal(allReceipts.some((receipt) => receipt.participant === PEER), false)
	} finally {
		await h4.service.dispose()
	}
})

// ---- HB-975 addendum 41: content/builder residuals --------------------------

test('HB-975 add. 41: array relay/address/reconciler options, identity and builder sender are refused', async () => {
	const plain = buildOutgoing({ text: 'hello' }).protoBytes
	throwsCode(() => relayOutgoing(plain, arr({ legacyInteractive: true })), 'content/invalid-options')
	throwsCode(() => assertAddressable('text', PEER, arr({})), 'content/invalid-options')
	throwsCode(
		() => assertAddressable('text', PEER, { identity: arr({ pnFor: () => undefined, lidFor: () => undefined }) }),
		'content/invalid-identity'
	)
	throwsCode(() => new MentionReconciler(arr({ identity: { pnFor: () => undefined, lidFor: () => undefined } })), 'config/invalid-mention-reconciler')
	throwsCode(
		() => new MentionReconciler({ identity: arr({ pnFor: () => undefined, lidFor: () => undefined }) }),
		'content/invalid-identity'
	)

	let calls = 0
	const builder = new ButtonBuilder(arr({ send: async () => (calls += 1) }))
	builder.setBody('hi')
	builder.addReply('x', 'a')
	await rejectsCode(() => builder.send(PEER), 'content/builder-invalid-sender')
	assert.equal(calls, 0)
})

// ---- HB-975 addendum 42: socket/pairing residuals (second sweep) -------------

test('HB-975 add. 42: array noise counters/options/identity/cert chain, pairing snapshot, companion input, client stores and resolver options are refused', async () => {
	const key = new Uint8Array(32).fill(3)
	throwsCode(() => new TransportCipher(key, key, arr({ send: 5, receive: 7 })), 'session/bad-counter')
	throwsCode(() => new NoiseInitiator(arr({ identity: generateX25519KeyPair(), prologue: STREAM_HEADER, clientPayload: {} })), 'session/bad-noise-options')
	const pair = generateX25519KeyPair()
	throwsCode(
		() => new NoiseInitiator({ identity: arr({ publicKey: pair.publicKey, privateKey: pair.privateKey }), prologue: STREAM_HEADER, clientPayload: {} }),
		'session/bad-noise-options'
	)
	throwsCode(
		() =>
			verifyCertChain(
				arr({
					leaf: arr({ details: new Uint8Array([1, 2, 3]), signature: new Uint8Array(64) }),
					intermediate: arr({ details: new Uint8Array([4, 5, 6]), signature: new Uint8Array(64) })
				}),
				new Uint8Array(32),
				1,
				1000
			),
		'session/bad-certificate'
	)

	const machine = new PairingMachine()
	throwsCode(() => machine.restoreAttemptWindow(arr({ attempts: 2, windowStartedAt: Date.now() })), 'session/bad-pairing-window')
	assert.equal(machine.attempts, 0)

	throwsCode(
		() => buildPairingCompanionHelloNode(arr({ phone: '628123456789', code: 'ABCD1234', ephemeralPublicKey: new Uint8Array(32).fill(1) })),
		'session/bad-pairing-phone'
	)

	throwsCode(
		() =>
			createClient({
				url: 'wss://example.com/ws',
				credsStore: arr({ load: async () => undefined, save: async () => {} }),
				reconnect: arr({ enabled: false, backoff: arr({ baseMs: 10 }) })
			}),
		'config/invalid-creds-store'
	)
	throwsCode(() => createClient({ url: 'wss://example.com/ws', reconnect: arr({ enabled: false }) }), 'config/bad-client-options')
	throwsCode(
		() => createClient({ url: 'wss://example.com/ws', reconnect: { enabled: false, backoff: arr({ baseMs: 10 }) } }),
		'config/bad-client-options'
	)

	const client = createClient({ url: 'wss://example.com/ws' })
	try {
		throwsCode(() => client.supplyChallenge(arr({ kind: 'qr', value: 'ref-x' })), 'session/bad-challenge')
	} finally {
		await client.dispose()
	}

	throwsCode(() => createConnectVersionResolver(arr({ fetchLatest: async () => [2, 3000, 1999999999] })), 'session/bad-version-options')
})

// ---- HB-975 addendum 43: seed container --------------------------------------

test('HB-975 add. 43: an array seed container seeds and reseeds nothing', async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const registrationId = await donor.registrationId()
	const seedArr = arr({ identity, registrationId })

	const p1 = new EngineSignalProvider(new InMemorySignalStore())
	await rejectsCode(() => p1.seedIdentity(seedArr), 'signal/corrupt-identity')

	const p2 = new EngineSignalProvider(new InMemorySignalStore())
	const before = await p2.identityKeyPair()
	await rejectsCode(() => p2.reseedIdentity(seedArr), 'signal/corrupt-identity')
	const after = await p2.identityKeyPair()
	assert.deepEqual([...after.publicKey], [...before.publicKey])
})

// ---- HB-975 addendum 44: focus-4 constructor/input residuals (second sweep) --

test('HB-975 add. 44: array vote input, contact, appstate spec/material/state and service ports/buses are refused', async () => {
	let seen
	const poll = new NewsletterVotePoll(async (vote) => {
		seen = vote.options
		return { acknowledged: true }
	})
	await rejectsCode(() => poll.vote(CH, arr({ serverId: 'm1', options: ['Yes'] })), 'runtime/newsletter-vote-invalid-input')
	assert.equal(seen, undefined)

	const patches = []
	const contactsBus = mkServiceBus()
	const contacts = new ContactsService(mkServicePort(), contactsBus, {
		applyPatch: async (spec) => {
			patches.push(spec)
		}
	})
	await rejectsCode(() => contacts.addOrEditContact('628111@s.whatsapp.net', arr({ fullName: 'Name' })), 'service/invalid-request')
	assert.equal(patches.length, 0)

	const patcher = new AppStatePatcher(mkServicePort(), appKeys())
	throwsCode(() => patcher.buildPatchNode(arr(patchSpec)), 'service/invalid-request')
	const materialArrPatcher = new AppStatePatcher(mkServicePort(), { keys: () => arr(appKeys().keys()) })
	throwsCode(() => materialArrPatcher.buildPatchNode(patchSpec), 'service/app-state-provider-failed') // fix2021: void ack contract; an array keys() answer is a provider refusal, not absent material
	throwsCode(
		() => patcher.resyncCollection('regular_low', arr({ version: 3, hash: new Uint8Array(128), indexValueMap: new Map() })),
		'service/invalid-request'
	)

	throwsCode(
		() => makeNewsletterStatusSender(arr({ sendNode: () => {}, query: async () => ({ tag: 'ack', attrs: { id: 'm1' } }) })),
		'newsletter-status/invalid-port'
	)
	throwsCode(() => new ChannelStatusReceiver(arr({ onNode: () => () => {} }), mkServiceBus()), 'newsletter-status/invalid-port')
	throwsCode(
		() => new ChannelStatusService(arr({ sendNode: () => {} }), async () => ({})),
		'newsletter-status/invalid-port'
	)
	throwsCode(() => makeUserStatusInteractor(arr({ sendNode: () => {} })), 'status-interactions/invalid-port')
	throwsCode(() => new PresenceService(arr({ onNode: () => () => {}, creds: () => ({ me: { id: SELF } }), sendNode: () => {} }), mkServiceBus()), 'service/invalid-request')
	throwsCode(
		() =>
			new ClientEventBridge(
				arr({ on: () => () => {} }),
				arr({ emit: () => {} })
			),
		'service/invalid-request'
	)
})

// ---- HB-975 addendum 45: null options default silently -----------------------

test('HB-975 add. 45: a present null pairing option or single-file store options is refused, undefined still defaults', () => {
	throwsCode(() => new PairingMachine({ maxAttempts: null }), 'session/bad-pairing-config')
	throwsCode(() => new PairingMachine({ attemptWindowMs: null }), 'session/bad-pairing-config')
	assert.equal(new PairingMachine({ maxAttempts: undefined }).state, 'idle')

	const dir = mkdtempSync(join(tmpdir(), 'fix320-g9-'))
	try {
		throwsCode(() => new SingleFileKeyValueStore(join(dir, 'auth.json'), null), 'config/invalid-options')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---- HB-975 addendum 46: retry/bundle-path residuals -------------------------

const retryBundleChildren = () => [
	{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
				]
			},
			{
				tag: 'prekey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
				]
			}
		]
	}
]
const bareRetryReceipt = (id) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) }]
})

test('HB-975 add. 46: array session info, group session, recovery sub-objects and keys node carry no effect', async () => {
	// Array peerSessionInfo is no evidence: no reset, no bundle use.
	let resets = 0
	let bundles = 0
	const h1 = makeMessages({
		signal: {
			peerSessionInfo: async () => arr({ registrationId: 111, baseKey: 'x' }),
			resetPeer: async () => {
				resets += 1
			},
			processPeerBundle: async () => {
				bundles += 1
			}
		}
	})
	try {
		await h1.service.send(PEER, { text: 'keluar' }, { messageId: 'M1' })
		h1.port.inject(bareRetryReceipt('M1'))
		await settle()
		assert.equal(resets, 0)
		assert.equal(bundles, 0)
	} finally {
		await h1.service.dispose()
	}

	// Array group session at retry time: no distribution resend.
	let sessionCalls = 0
	const h2 = makeMessages({
		signal: {
			peerSessionInfo: async () => ({ registrationId: 4242, baseKey: Buffer.from(new Uint8Array(32).fill(7)).toString('base64') }),
			createGroupSession: async () => {
				sessionCalls += 1
				return sessionCalls === 1 ? { keyId: 1, distributionMessage: new Uint8Array([1]) } : arr({ distributionMessage: new Uint8Array([1]), keyId: 1 })
			}
		}
	})
	try {
		await h2.service.send(GROUP, { text: 'g' }, { groupMembers: [PEER], messageId: 'G1' })
		const sentBefore = h2.port.sent.length
		h2.port.inject({
			tag: 'receipt',
			attrs: { from: PEER, to: GROUP, participant: PEER, id: 'G1', type: 'retry' },
			content: retryBundleChildren()
		})
		await settle()
		assert.equal(h2.port.sent.length - sentBefore, 0)
	} finally {
		await h2.service.dispose()
	}

	// Array recovery sub-objects: the retry receipt carries no keys.
	const h3 = makeMessages({
		signal: {
			decryptFromPeer: () => {
				throw new SignalError('no-session', 'no session')
			},
			ownPreKeyBundle: async () => ({
				signedPreKey: { keyId: 1, keyPair: arr({ publicKey: pub(7) }), signature: new Uint8Array(64).fill(9) },
				preKeys: [arr({ keyId: 2, keyPair: { publicKey: pub(10) } })]
			}),
			identityKeyPair: async () => arr({ publicKey: pub(12) })
		}
	})
	try {
		h3.port.inject(encNode({ from: PEER, id: 'C3' }))
		await settle()
		const receipt = retryReceiptsOf(h3.port)[0]
		const hasKeys = Array.isArray(receipt?.content) && receipt.content.some((child) => child.tag === 'keys')
		assert.equal(hasKeys, false)
	} finally {
		await h3.service.dispose()
	}

	// Array keys node: the bundle is not injected.
	let injected = 0
	const h4 = makeMessages({
		signal: {
			processPeerBundle: async () => {
				injected += 1
			}
		}
	})
	try {
		await h4.service.send(PEER, { text: 'keluar' }, { messageId: 'M1' })
		h4.port.inject({
			tag: 'receipt',
			attrs: { from: PEER, id: 'M1', type: 'retry' },
			content: [retryBundleChildren()[0], arr({ tag: 'keys', attrs: {}, content: retryBundleChildren()[1].content })]
		})
		await settle()
		assert.equal(injected, 0)
	} finally {
		await h4.service.dispose()
	}
})
