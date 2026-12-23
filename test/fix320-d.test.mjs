// fix320-d.test.mjs — batch 3.0.20 group D regression tests
// (items 41-60):
// - HB-1004 add. 82: throwing error stringification aborted
//   relay/port failure capture; absent broadcast sender resolved
//   as per-recipient failures.
// - HB-982 add. 33: readMessages identifiers had no length cap
//   (send-path caps landed with add. 28).
// - HB-1031 add. 1: scheduled decode accepted targets the
//   encoder refuses, unknown fields, uncapped ids.
// - HB-729 add. 7: truthy non-boolean reconnect/probe/partial
//   values behaved as true.
// - HB-1004 add. 83: shadow length/byteLength in noise/pairing.
// - HB-982 add. 34: companion-hello/payload/url string caps.
// - HB-636 add. 17: inconsistent ephemeral ratchet pair loaded.
// - HB-967 add. 4: seed into an empty identity slot kept
//   foreign sessions/pins/signed pre-keys.
// - HB-1015 add. 5: pre-key id enumeration accepted
//   0/>MAX/leading-zero suffixes.
// - HB-1007 add. 6: community accept-invite results unbound.
// - HB-914 add. 2: roster identity fields domain-unbound.
// - HB-657 add. 3: devices/blocklist payload identities unbound.
// - HB-899 add. 5: voice-wake binding leaked on invalid port
//   returns and unretryable dispose.
// - HB-1004 add. 84: html-app shadow byteLength + visibility
//   getter flip.
// - HB-982 add. 35: unified-response breadth/text/URL caps.
// - HB-1008 add. 1: single-file aggregate caps load-only.
// - HB-1015 add. 6: load-side semantic mirrors missing.
// - HB-982 add. 36: SQL/Mongo list materialised all values.
// - HB-609 add. 46: first same-tag child shadowed valid second
//   (plaintext/msmsg/keys/participants/rmr).
// - HB-614 add. 14: recovery bundle violated its parser domain.
// Fully offline; fake ports and in-memory stores only.

import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/client.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter, readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { buildPairingCompanionHelloNode, pairingRefsEqual } from '../dist/esm/kernel/session/pairing-code.js'
import { TransportCipher, buildStreamIntro, frameMessage } from '../dist/esm/kernel/session/noise.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage, parseUnifiedResponseData } from '../dist/esm/services/meta-ai.js'
import { AudioNormalizer, BroadcastRelay, KeepInChat } from '../dist/esm/services/relay-extras.js'
import { decodeScheduledMessage, encodeScheduledMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'
import { validateHtmlApp } from '../dist/esm/services/html-app.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { VoiceWakePhraseStore, bindVoiceRecognition } from '../dist/esm/services/voice-wake.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	SingleFileKeyValueStore,
	SqlKeyValueStore,
	makeAuthStateFromStore
} from '../dist/esm/store/auth-state.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const hasCode = (code) => (err) => err && err.code === code
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iq = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const CHANNEL = '120363000@newsletter'

// An error whose message getter throws: String(error) and
// error.message both explode (HB-1004 add. 82 probe shape).
const evilError = () => {
	const err = new Error('boom')
	Object.defineProperty(err, 'message', {
		get() {
			throw new Error('message getter exploded')
		}
	})
	return err
}

// A byte array whose own length/byteLength claims shadow the
// intrinsic ones (HB-1004 shadow probes).
const shadowBytes = (realLength, claim) => {
	const bytes = new Uint8Array(realLength).fill(7)
	Object.defineProperty(bytes, 'length', { value: claim })
	Object.defineProperty(bytes, 'byteLength', { value: claim })
	return bytes
}

// ---- HB-1004 add. 82: throwing error stringification -------------------------

test('HB-1004 add. 82: a throwing error message no longer aborts relay/port failure capture', async () => {
	const deliveredTo = []
	const relay = new BroadcastRelay({
		send: async (jid) => {
			if (jid === '111@broadcast') throw evilError()
			deliveredTo.push(jid)
			return { id: 'X1' }
		}
	})
	const result = await relay.relay(['111@broadcast', '222@broadcast'], { text: 'halo' })
	assert.deepEqual(deliveredTo, ['222@broadcast'], 'the second recipient is still attempted')
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].message, 'unknown error')

	// Absent sender: structured refusal, not N recorded failures.
	const senderless = new BroadcastRelay({})
	await assert.rejects(() => senderless.relay(['111@broadcast'], { text: 'halo' }), hasCode('service/broadcast-no-sender'))

	const normalizer = new AudioNormalizer(async () => {
		throw evilError()
	})
	await assert.rejects(
		() => normalizer.normalizeAudio(new Uint8Array([1, 2, 3])),
		(err) => err.code === 'service/audio-normalize-processor-failed' && err.context?.reason === 'unknown error'
	)

	const keep = new KeepInChat({
		setKept: async () => {
			throw evilError()
		}
	})
	await assert.rejects(
		() => keep.keepMessage({ chat: PEER, id: 'M1', fromMe: false }),
		(err) => err.code === 'service/keep-in-chat-port-failed' && err.context?.reason === 'unknown error'
	)

	// SendQueue pacing-wait capture: a throwing sleep rejects the
	// entry structurally instead of escaping the pump.
	const queue = createSendQueue(async () => ({}), {
		minDelayMs: 10,
		sleep: async () => {
			throw evilError()
		}
	})
	await queue.send(PEER, { text: 'first' })
	await assert.rejects(
		() => queue.send(PEER, { text: 'halo' }),
		(err) => err.code === 'runtime/send-queue-wait-failed' && err.context?.cause === 'unknown error'
	)
	queue.dispose()
})

// ---- messages harness (items 41/42/59/60) -------------------------------------

const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeMessages = (options = {}) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [], receipts: [], media: [], metaAi: [], resetFailed: [], retryNotFound: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p.message))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('message-receipt.update', (p) => events.receipts.push(p))
	bus.on('messages.media-update', (p) => events.media.push(p))
	bus.on('messages.meta-ai', (p) => events.metaAi.push(p))
	bus.on('messages.session-reset-failed', (p) => events.resetFailed.push(p))
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	const handlers = new Map()
	const sent = []
	const bundles = []
	const signal = {
		encryptForPeer: async () => {
			if (options.encryptError) throw options.encryptError
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (peer, bundle) => bundles.push(bundle),
		decryptFromPeer: async () => {
			if (options.decryptError) throw options.decryptError
			return buildMessageProto({ text: 'halo' })
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () =>
			options.ownBundle ?? {
				signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7) }, signature: new Uint8Array(64).fill(9) },
				preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10) } }]
			},
		identityKeyPair: async () => ({ publicKey: pub33(3), privateKey: new Uint8Array(32).fill(4) }),
		registrationId: async () => options.registrationId ?? 1234,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (sentNode) => {
			sent.push(sentNode)
			return options.sendNodeResult
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF }, ...(options.accountDetails ? { accountDetails: options.accountDetails } : {}) })
	}
	const svc = new MessagesService(port, bus, {
		sleep: options.sleep ?? (async () => {}),
		now: () => 1700000000000,
		...(options.store ? { store: options.store } : {}),
		...(options.botSecret ? { botMessageSecret: () => options.botSecret } : {})
	})
	svc.start()
	const inject = (stanza) => {
		for (const handler of [...(handlers.get(stanza.tag) ?? [])]) handler(stanza)
	}
	return { svc, events, inject, sent, bundles }
}

test('HB-1004 add. 82: a throwing backoff sleep error still surfaces as the structured backoff failure', async () => {
	const h = makeMessages({
		encryptError: new SignalError('encrypt-failed', 'stub encrypt failure'),
		sleep: async () => {
			throw evilError()
		}
	})
	try {
		// The first send attempt fails, the retry backoff sleep
		// throws the evil error: the caller must see the
		// structured messages/backoff-failed (with the safe
		// cause), not the raw getter throw.
		await assert.rejects(
			() => h.svc.send(PEER, { text: 'halo' }, { messageId: 'BK-1' }),
			(err) => err.code === 'messages/backoff-failed' && err.context?.cause === 'unknown error'
		)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 add. 33: readMessages identifier caps ------------------------------

test('HB-982 add. 33: readMessages refuses overlong chat and message ids', async () => {
	const h = makeMessages()
	try {
		assert.throws(() => h.svc.readMessages(PEER, ['x'.repeat(100_000)]), hasCode('messages/invalid-input'))
		assert.throws(() => h.svc.readMessages('9'.repeat(100_000) + '@s.whatsapp.net', ['M1']), hasCode('messages/invalid-input'))
		// Control: a committed inbound message still receipts
		// (readMessages receipts committed messages only).
		h.inject(node('message', { from: PEER, id: 'M1', type: 'text' }, [node('enc', { v: '2', type: 'msg' }, new Uint8Array([1, 2, 3]))]))
		await waitFor(() => h.events.upserts.some((m) => m.id === 'M1'), 'control message commits')
		const count = h.svc.readMessages(PEER, ['M1'])
		assert.equal(typeof count === 'number' || count instanceof Promise, true)
		await settle(30)
		assert.ok(h.sent.some((n) => n.tag === 'receipt'), 'control receipt still sent')
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-1031 add. 1: scheduled decode mirrors the encoder ----------------------

test('HB-1031 add. 1: scheduled decode refuses encoder-rejected targets, unknown fields and overlong ids', () => {
	const key = generateRevealKey()
	const now = 1700000000
	const valid = encodeScheduledMessage({ chatId: PEER, sendAtSeconds: now + 3600, nowSeconds: now, content: { text: 'nanti' }, id: 'S1' }, key)
	const decoded = decodeScheduledMessage(valid.bytes, key)
	assert.equal(decoded.chatId, PEER)
	assert.equal(decoded.id, 'S1')

	const fields = readProtoFields(valid.bytes)
	const payload = fields.find((f) => f.field === 3).bytes
	const forge = (chatId, id, extraField) => {
		const writer = new ProtoWriter().stringField(1, chatId).varintField(2, BigInt(now + 3600)).bytesField(3, payload)
		if (id !== undefined) writer.stringField(4, id)
		if (extraField) writer.varintField(99, 1n)
		return writer.finish()
	}
	assert.throws(() => decodeScheduledMessage(forge('123@broadcast', 'S1'), key), hasCode('scheduled/invalid-envelope'))
	assert.throws(() => decodeScheduledMessage(forge(PEER, 'S1', true), key), hasCode('scheduled/invalid-envelope'))
	assert.throws(() => decodeScheduledMessage(forge(PEER, 'x'.repeat(100_000)), key), hasCode('scheduled/invalid-envelope'))
	assert.throws(() => decodeScheduledMessage(forge('9'.repeat(100_000) + '@s.whatsapp.net', 'S1'), key), hasCode('scheduled/invalid-envelope'))
})

// ---- HB-729 add. 7: truthy non-booleans ---------------------------------------

test('HB-729 add. 7: reconnect/probe/partial-frame truthy non-booleans no longer read as true', async () => {
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:1', reconnect: 'false' }), (err) => err.code === 'transport/bad-options')
	const noReconnect = new WsTransport({ url: 'ws://127.0.0.1:1', reconnect: false })
	noReconnect.dispose()

	assert.throws(
		() => createClient({ url: 'wss://example.invalid/ws', reconnect: 'false' }),
		(err) => err.code === 'config/bad-client-options'
	)

	const emitted = []
	let clock = 1_700_000_000_000
	const watchdog = new SessionWatchdogService({
		bus: { emit: (name, payload) => emitted.push([name, payload]) },
		quietAfterMs: 1000,
		checkIntervalMs: 60_000,
		isConnected: () => 'false',
		isHealthy: () => true,
		now: () => clock
	})
	clock += 60_000
	assert.equal(watchdog.checkNow(), false, "a 'false' probe result is not a connected session")
	assert.equal(emitted.length, 0)
	watchdog.dispose()

	clock = 1_700_000_000_000
	const control = new SessionWatchdogService({
		bus: { emit: (name, payload) => emitted.push([name, payload]) },
		quietAfterMs: 1000,
		checkIntervalMs: 60_000,
		isConnected: () => true,
		isHealthy: () => true,
		now: () => clock
	})
	clock += 60_000
	assert.equal(control.checkNow(), true)
	assert.equal(emitted.length, 1)
	control.dispose()

	const rig = await startFakeServer()
	try {
		const errors = []
		const transport = new WsTransport({ url: rig.url, partialFrameTimeoutMs: 40 })
		transport.onError((err) => errors.push(err.code))
		await transport.connect()
		transport.notePartialFramePending('false')
		await settle(150)
		assert.deepEqual(errors, [], "'false' must not arm the partial-frame stall timer")
		transport.notePartialFramePending(true)
		await waitFor(() => errors.includes('transport/partial-frame-timeout'), 'real partial frame still times out')
		transport.dispose()
	} finally {
		await rig.close()
	}
})

// ---- HB-1004 add. 83: shadow lengths in noise/pairing ---------------------------

test('HB-1004 add. 83: shadow length/byteLength cannot pass noise or pairing gates', () => {
	const key32 = new Uint8Array(32).fill(1)
	assert.throws(() => new TransportCipher(shadowBytes(5, 32), key32), hasCode('session/bad-counter'))
	assert.throws(() => new TransportCipher(key32, shadowBytes(5, 32)), hasCode('session/bad-counter'))
	// Batch 3.1.1 amendment (fix1782): equal direction keys refuse.
	const cipher = new TransportCipher(key32, new Uint8Array(32).fill(2))
	assert.ok(cipher.encrypt(new Uint8Array([1])).length > 0)

	const framed = frameMessage(shadowBytes(4, 0))
	assert.equal(framed.length, 7, 'framing uses the intrinsic payload length')
	assert.deepEqual([...framed.slice(0, 3)], [0, 0, 4])

	const intro = buildStreamIntro(shadowBytes(4, 0))
	assert.equal(intro.length, 2 + 1 + 1 + 3 + 4 + 4, 'routing info is not silently dropped')
	assert.equal(intro[6], 4)

	const ref = shadowBytes(4, 999999)
	assert.equal(pairingRefsEqual(ref, new Uint8Array([7, 7, 7, 7])), true, 'a legitimate ref is not rejected by its shadow claim')
	assert.equal(pairingRefsEqual(ref, new Uint8Array([1, 2, 3, 4])), false)
})

// ---- HB-982 add. 34: companion-hello / payload / url caps ------------------------

test('HB-982 add. 34: companion hello, payload fields and client url are capped and domain-bound', () => {
	const eph = new Uint8Array(32).fill(2)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '9'.repeat(100_000), code: 'ABCD2345', ephemeralPublicKey: eph }),
		hasCode('session/bad-pairing-phone')
	)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: 'abc', code: 'ABCD2345', ephemeralPublicKey: eph }),
		hasCode('session/bad-pairing-phone')
	)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '628123456789', code: '!!!', ephemeralPublicKey: eph }),
		hasCode('session/bad-pairing-code')
	)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '628123456789', code: 'A'.repeat(100_000), ephemeralPublicKey: eph }),
		hasCode('session/bad-pairing-code')
	)
	const hello = buildPairingCompanionHelloNode({ phone: '+62 812-3456-789', code: 'ABCD2345', ephemeralPublicKey: eph })
	assert.equal(hello.content[0].content[1].content, '628123456789', 'the stanza carries the normalized phone')

	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const creds = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	})
	assert.throws(() => composeClientPayload(creds, { mcc: '9'.repeat(100_000) }), hasCode('session/bad-client-payload-options'))
	assert.throws(() => composeClientPayload(creds, { device: 'd'.repeat(100_000) }), hasCode('session/bad-client-payload-options'))
	assert.throws(() => composeClientPayload(creds, { pushName: 'p'.repeat(100_000) }), hasCode('session/bad-client-payload-options'))
	assert.ok(composeClientPayload(creds, { mcc: '510', pushName: 'Aunu' }))

	assert.throws(
		() => createClient({ url: 'wss://example.invalid/' + 'a'.repeat(100_000) }),
		(err) => err.code === 'config/bad-client-options'
	)
})

// ---- HB-636 add. 17: ephemeral ratchet pair consistency --------------------------

test('HB-636 add. 17: an inconsistent ephemeral ratchet pair is refused as corrupt-session at load', async () => {
	const enc = new TextEncoder()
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
	const first = await a.encryptForPeer('222', enc.encode('hello'))
	await b.decryptFromPeer('111', first.kind, first.body)

	const record = JSON.parse(await storeB.loadSession('111.0'))
	const entry = Object.values(record._sessions)[0]
	entry.currentRatchet.ephemeralKeyPair.privKey = Buffer.from(new Uint8Array(32).fill(0x5a)).toString('base64')
	// HB-625 addendum 19: the save guard refuses this record
	// at save, so the load guard is exercised through a
	// store answering the mutated text directly.
	const b2 = new EngineSignalProvider(Object.assign(Object.create(storeB), { loadSession: async () => JSON.stringify(record) }))

	await assert.rejects(() => b2.encryptForPeer('111', enc.encode('reply')), hasCode('signal/corrupt-session'))
})

// ---- HB-967 add. 4: seed into an empty identity slot sweeps foreign state --------

test('HB-967 add. 4: seeding an empty identity slot sweeps foreign sessions, pins and signed pre-keys', async () => {
	const store = new InMemorySignalStore()
	const old = new EngineSignalProvider(store)
	const oldBundle = await old.ownPreKeyBundle({ oneTimeCount: 1 })
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	const peerBundle = await peer.ownPreKeyBundle({ oneTimeCount: 1 })
	await old.processPeerBundle('222', {
		registrationId: await peer.registrationId(),
		identityKey: (await peer.identityKeyPair()).publicKey,
		signedPreKey: { keyId: peerBundle.signedPreKey.keyId, publicKey: peerBundle.signedPreKey.keyPair.publicKey, signature: peerBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: peerBundle.preKeys[0].keyId, publicKey: peerBundle.preKeys[0].keyPair.publicKey }
	})
	await old.encryptForPeer('222', new TextEncoder().encode('hi'))
	assert.equal((await store.sessionAddresses()).length, 1)
	assert.equal((await store.peerIdentityIds()).length, 1)

	// Partial restore: the identity record is gone, its bound
	// state survives. Simulate by seeding a fresh provider over
	// a store whose identity slot was cleared.
	const restored = new InMemorySignalStore()
	for (const address of await store.sessionAddresses()) await restored.saveSession(address, await store.loadSession(address))
	for (const id of await store.peerIdentityIds()) await restored.savePeerIdentity(id, await store.loadPeerIdentity(id))
	const oldSpk = await store.loadSignedPreKey()
	await restored.saveSignedPreKey(oldSpk)
	await restored.saveRegistrationId(await store.loadRegistrationId())

	const fresh = new EngineSignalProvider(restored)
	const seedIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	await fresh.seedIdentity({ identity: seedIdentity, registrationId: 777 })

	assert.deepEqual(await restored.sessionAddresses(), [], 'foreign sessions swept')
	assert.deepEqual(await restored.peerIdentityIds(), [], 'foreign pins swept')
	const bundle = await fresh.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.ok(bundle.signedPreKey.keyId >= 1)
	const reminted = await fresh.generateSignedPreKey(oldSpk.keyId)
	assert.equal(reminted.keyId, oldSpk.keyId, 'the old signed pre-key id is mintable again, not wedged')

	// Control: an empty store seeds cleanly with nothing to sweep.
	const empty = new EngineSignalProvider(new InMemorySignalStore())
	await empty.seedIdentity({ identity: seedIdentity, registrationId: 778 })
	assert.ok((await empty.ownPreKeyBundle({ oneTimeCount: 1 })).signedPreKey)
})

// ---- HB-1015 add. 5: canonical pre-key id enumeration ------------------------------

test('HB-1015 add. 5: foreign pre-key suffixes (0, >MAX, leading-zero) do not enumerate or wedge the bundle', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const provider = new EngineSignalProvider(auth.signalStore)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 2 })
	assert.ok(bundle.preKeys.length > 0)

	// Plant foreign keys beside the legitimate ones.
	await backend.set('default:pre-key:2147483648', 'x')
	await backend.set('default:pre-key:0', 'x')
	await backend.set('default:pre-key:007', 'x')
	await backend.set('default:signed-pre-key:2147483648', 'x')
	await backend.set('default:signed-pre-key:0', 'x')

	const preIds = await auth.signalStore.preKeyIds()
	assert.ok(!preIds.includes(2147483648) && !preIds.includes(0), `foreign ids excluded: ${preIds}`)
	assert.equal(preIds.filter((id) => id === 7).length <= 1, true)
	const signedIds = await auth.signalStore.signedPreKeyIds()
	assert.deepEqual(signedIds, [1])
	const newest = await auth.signalStore.loadSignedPreKey()
	assert.equal(newest.keyId, 1, 'the foreign oversized id does not win newest')
	const again = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.ok(again.signedPreKey, 'bundle path stays usable')
})

// ---- HB-1007 add. 6: community accept-invite binding ------------------------------

const makePort = (responder = () => iq([])) => {
	const port = {
		sent: [],
		queries: [],
		handlers: new Map(),
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(sent) {
			port.queries.push(sent)
			return responder(sent)
		},
		onNode(tag, fn) {
			port.handlers.set(tag, fn)
			return () => port.handlers.delete(tag)
		},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: SELF, name: 'Tester' } }
		}
	}
	return port
}

test('HB-1007 add. 6: community accept-invite results are bound to a community identity', async () => {
	const accept = (jid) =>
		new CommunitiesService(
			makePort(() => iq([node('community', jid === undefined ? {} : { jid })])),
			new TypedBus()
		).communityAcceptInvite('CODE123')
	await assert.rejects(() => accept('120363000@newsletter'), hasCode('communities/invalid-response'))
	await assert.rejects(() => accept(PEER), hasCode('communities/invalid-response'))
	await assert.rejects(() => accept('@g.us'), hasCode('communities/invalid-response'))
	assert.equal(await accept('120363001'), '120363001@g.us', 'a bare id keys as its community jid')
	assert.equal(await accept(GROUP), GROUP)

	const v4 = (from) =>
		new CommunitiesService(makePort(() => iq([], { from })), new TypedBus()).communityAcceptInviteV4(
			{ chat: PEER },
			{ groupJid: GROUP, inviteCode: 'CODE123' }
		)
	await assert.rejects(() => v4('120363999@g.us'), hasCode('communities/invalid-response'))
	await assert.rejects(() => v4('120363000@newsletter'), hasCode('communities/invalid-response'))
	assert.equal(await v4(GROUP), GROUP)
	assert.equal(await v4('120363001'), GROUP)
})

// ---- HB-914 add. 2: roster identity domains ----------------------------------------

test('HB-914 add. 2: group/community roster fields outside their domains are omitted', () => {
	const groupMeta = parseGroupNode(
		node('group', { id: GROUP, creator: '120363000@newsletter', subject: 'G' }, [
			node('participant', { jid: '120363000@newsletter', type: 'owner-forever' }),
			node('participant', { jid: PEER, type: 'admin', phone_number: '9988776655@lid', lid: PEER }),
			node('participant', { jid: '628333@s.whatsapp.net', type: 'superadmin', phone_number: '628333@s.whatsapp.net', lid: '9988776655@lid' }),
			node('linked_parent', { jid: PEER })
		])
	)
	assert.equal(groupMeta.owner, undefined, 'a newsletter creator is not an owner')
	assert.equal(groupMeta.participants.length, 2, 'the newsletter participant is not rostered')
	assert.equal(groupMeta.participants[0].admin, 'admin')
	assert.equal(groupMeta.participants[0].phoneNumber, undefined, 'a lid in phone_number is omitted')
	assert.equal(groupMeta.participants[0].lid, undefined, 'a pn in lid is omitted')
	assert.equal(groupMeta.participants[1].admin, 'superadmin')
	assert.equal(groupMeta.participants[1].phoneNumber, '628333@s.whatsapp.net')
	assert.equal(groupMeta.participants[1].lid, '9988776655@lid')
	assert.equal(groupMeta.linkedParent, undefined, 'a user jid is not a linked parent')

	const communityMeta = parseCommunityNode(
		node('community', { id: GROUP, creator: '120363999@g.us', subject: 'C' }, [
			node('participant', { jid: GROUP, type: 'superadmin-please' }),
			node('participant', { jid: PEER, type: 'bogus' }),
			node('linked_parent', { jid: '120363000000000777' })
		])
	)
	assert.equal(communityMeta.owner, undefined, 'a group creator is not an owner')
	assert.equal(communityMeta.participants.length, 1, 'the group-domain participant is not rostered')
	assert.equal(communityMeta.participants[0].admin, undefined, 'an unrecorded admin value is omitted')
	assert.equal(communityMeta.linkedParent, '120363000000000777@g.us', 'a bare linked parent keys as its community jid')
})

// ---- HB-657 add. 3: devices/blocklist payload binding --------------------------------

test('HB-657 add. 3: devices and blocklist payloads are bound to their identities', async () => {
	const bus = new TypedBus()
	const blocklist = []
	bus.on('blocklist.update', (p) => blocklist.push(p))
	const devicesUpdates = []
	const port = makePort()
	const svc = new NotificationsService(port, bus, { onDevicesUpdate: (u) => devicesUpdates.push(u) })
	svc.start()
	const inject = (stanza) => port.handlers.get('notification')?.(stanza)

	// Batch 3.0.26 items 164/165: a device index past the
	// uint16 wire range (:628003) names no device this
	// protocol can represent (HB-795 addendum 46), so the
	// sender's own device rides a representable index.
	inject(
		node('notification', { from: PEER, id: 'N1', type: 'devices' }, [
			node('add', {}, [
				node('device', { jid: '628222:3@s.whatsapp.net' }),
				node('device', { jid: '628999@s.whatsapp.net' }),
				node('device', { jid: GROUP }),
				node('device', { jid: CHANNEL })
			])
		])
	)
	await settle(30)
	assert.equal(devicesUpdates.length, 1)
	assert.deepEqual(devicesUpdates[0].devices, ['628222:3@s.whatsapp.net'], "only the sender's own devices surface")
	assert.equal(devicesUpdates[0].user, PEER)

	inject(
		node('notification', { from: 's.whatsapp.net', id: 'N2', type: 'account_sync' }, [
			node('blocklist', {}, [
				node('item', { jid: GROUP, action: 'block' }),
				node('item', { jid: PEER, action: 'bogus-action' }),
				node('item', { jid: '628333@s.whatsapp.net', action: 'unblock' })
			])
		])
	)
	await settle(30)
	// HB-672 addendum 6: the bogus-action entry states no
	// direction, so it emits nothing at all (supersedes the
	// directionless emit pinned here before).
	assert.deepEqual(blocklist, [{ blocklist: ['628333@s.whatsapp.net'], action: 'unblock' }])
	svc.dispose()
})

// ---- HB-899 add. 5: voice-wake binding lifecycle ---------------------------------------

test('HB-899 add. 5: voice-wake handler stays inert until the port contract validates; dispose retries', () => {
	const store = new VoiceWakePhraseStore()
	store.setVoiceWakePhrase('chat1', 'halo muse')
	const wakes = []

	// A port that pushes synchronously inside subscribe and
	// returns a non-function: the handler must never fire.
	let retained
	const brokenPort = {
		subscribe(handler) {
			retained = handler
			handler('halo muse')
			return 'not-a-function'
		}
	}
	assert.throws(
		() => bindVoiceRecognition(brokenPort, { scope: 'chat1', store, onWake: (m) => wakes.push(m) }),
		hasCode('voice/invalid-port')
	)
	retained('halo muse')
	assert.equal(wakes.length, 0, 'the retained handler of a refused binding never fires')

	// Dispose with a throwing unsubscribe: structured failure,
	// binding stays active, retry succeeds and releases.
	let handlers = new Set()
	let unsubCalls = 0
	const flakyPort = {
		subscribe(handler) {
			handlers.add(handler)
			return () => {
				unsubCalls += 1
				if (unsubCalls === 1) throw new Error('unsubscribe exploded')
				handlers.delete(handler)
			}
		}
	}
	const binding = bindVoiceRecognition(flakyPort, { scope: 'chat1', store, onWake: (m) => wakes.push(m) })
	for (const handler of handlers) handler('halo muse')
	assert.equal(wakes.length, 1)
	assert.throws(() => binding.dispose(), hasCode('voice/dispose-failed'))
	assert.equal(binding.active, true, 'a failed dispose leaves the binding active for retry')
	assert.equal(handlers.size, 1)
	binding.dispose()
	assert.equal(binding.active, false)
	assert.equal(handlers.size, 0, 'the retried dispose releases the subscription')
	binding.dispose()
	assert.equal(unsubCalls, 2, 'dispose after success is a no-op')
})

// ---- HB-1004 add. 84: html-app shadow byteLength + visibility pin ----------------------

test('HB-1004 add. 84: html-app size gates use intrinsic length and pin visibility', () => {
	assert.throws(() => validateHtmlApp({ html: shadowBytes(2 * 1024 * 1024, 10) }), hasCode('htmlapp/size-ceiling-exceeded'))
	assert.throws(() => validateHtmlApp({ html: shadowBytes(0, 10) }), hasCode('htmlapp/invalid-input'))
	const ok = validateHtmlApp({ html: shadowBytes(10, 2 * 1024 * 1024) })
	assert.equal(ok.sizeBytes, 10)

	let reads = 0
	const input = { html: '<p>hi</p>' }
	Object.defineProperty(input, 'visibility', {
		get() {
			reads += 1
			return reads === 1 ? 'public' : 'bogus-visibility'
		}
	})
	const result = validateHtmlApp(input)
	assert.equal(result.visibility, 'public', 'the pinned first read is what validates and surfaces')
	assert.equal(reads, 1)
})

// ---- HB-982 add. 35: unified-response caps ----------------------------------------------

test('HB-982 add. 35: unified-response parts, urls and walk breadth are capped', () => {
	const big = parseUnifiedResponseData({ text: 'x'.repeat(5_000_000), url: 'https://example.invalid/' + 'a'.repeat(1_000_000) })
	assert.equal(big.parts[0].text.length, 100_000, 'the part itself is capped, not only the joined text')
	assert.deepEqual(big.urls, [], 'an overlong URL is not surfaced')

	let getterReads = 0
	const wide = {}
	for (let i = 0; i < 200_000; i++) {
		Object.defineProperty(wide, `k${i}`, {
			enumerable: true,
			get() {
				getterReads += 1
				return 1
			}
		})
	}
	parseUnifiedResponseData(wide)
	assert.ok(getterReads < 20_000, `walk stopped at the breadth budget (getter reads ${getterReads})`)

	const control = parseUnifiedResponseData({ text: 'halo', url: 'https://example.invalid/x' })
	assert.equal(control.text, 'halo')
	assert.deepEqual(control.urls, ['https://example.invalid/x'])
})

// ---- HB-1008 add. 1: single-file aggregate caps at write time -----------------------

test('HB-1008 add. 1: a write past the single-file aggregate caps is refused and the file stays loadable', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fix320d-'))
	const path = join(dir, 'auth.json')
	const entries = {}
	for (let i = 0; i < 50_000; i++) entries[`k${i}`] = 'v'
	await writeFile(path, JSON.stringify({ version: 1, entries }))
	const store = new SingleFileKeyValueStore(path)
	await assert.rejects(() => store.set('one-more', 'v'), hasCode('auth-state/file-too-large'))
	const fresh = new SingleFileKeyValueStore(path)
	assert.equal(await fresh.get('k0'), 'v', 'the file still loads after the refused write')
	await fresh.set('k0', 'v2')
	assert.equal(await fresh.get('k0'), 'v2', 'an in-cap rewrite still lands')

	// Pre-read refusal: a sparse over-cap file is refused from
	// its stat size, before its bytes are read.
	const bigPath = join(dir, 'big.json')
	const { open } = await import('node:fs/promises')
	const handle = await open(bigPath, 'w')
	await handle.truncate(129 * 1024 * 1024)
	await handle.close()
	const big = new SingleFileKeyValueStore(bigPath)
	await assert.rejects(() => big.get('k0'), hasCode('auth-state/corrupt-file'))
})

// ---- HB-1015 add. 6: load-side semantic mirrors --------------------------------------

test('HB-1015 add. 6: load paths mirror the save-side domains', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await backend.set('default:registration-id', '99999')
	await assert.rejects(() => auth.signalStore.loadRegistrationId(), hasCode('auth-state/corrupt-record'))
	await backend.set('default:registration-id', '4242')
	assert.equal(await auth.signalStore.loadRegistrationId(), 4242)

	await backend.set('default:pre-key-high-water', '2147483648')
	await assert.rejects(() => auth.signalStore.loadPreKeyHighWater(), hasCode('auth-state/corrupt-record'))
	await auth.signalStore.savePreKeyHighWater(10)
	assert.equal(await auth.signalStore.loadPreKeyHighWater(), 10, 'a save overwrites the corrupt mark')

	await backend.set('default:session:628222@s.whatsapp.net.1', '   ')
	await assert.rejects(() => auth.signalStore.loadSession('628222@s.whatsapp.net.1'), hasCode('auth-state/corrupt-record'))

	const b64 = (bytes) => Buffer.from(bytes).toString('base64')
	const senderKey = (iteration, skippedIteration) =>
		JSON.stringify({
			keyId: 7,
			iteration,
			chainKey: b64(new Uint8Array(32).fill(1)),
			signingPublicKey: b64(pub33(2)),
			skippedMessageKeys: [{ iteration: skippedIteration, messageKey: b64(new Uint8Array(32).fill(3)) }]
		})
	await backend.set('default:sender-key:own:g1', senderKey(5, 5))
	await assert.rejects(() => auth.signalStore.loadSenderKeyState('own:g1'), hasCode('auth-state/corrupt-record'))
	await backend.set('default:sender-key:own:g1', senderKey(6, 5))
	const loaded = await auth.signalStore.loadSenderKeyState('own:g1')
	assert.equal(loaded.iteration, 6, 'a consistent state still loads')
})

// ---- HB-982 add. 36: SQL/Mongo list without value materialisation ---------------------

test('HB-982 add. 36: SQL and Mongo list fetch keys without stored values', async () => {
	const queries = []
	const sql = new SqlKeyValueStore(
		{
			execute: async () => {},
			query: async (text) => {
				queries.push(text)
				return [{ k: 'default:session:a' }, { k: 'default:session:b' }]
			}
		},
		'sqlite'
	)
	assert.deepEqual(await sql.list('default:session:'), ['default:session:a', 'default:session:b'])
	const listQuery = queries.find((q) => q.startsWith('SELECT k AS k FROM'))
	assert.ok(listQuery, 'the list query selects the key column only')
	assert.ok(!queries.some((q) => q.includes('SELECT k AS k, v AS v FROM')), 'no list query selects values')

	let findArgs
	const mongo = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => {},
		deleteOne: async () => {},
		find: (filter, options) => {
			findArgs = { filter, options }
			return { toArray: async () => [{ _id: 'default:session:a' }] }
		}
	})
	assert.deepEqual(await mongo.list('default:session:'), ['default:session:a'])
	// HB-982 addendum 144 adds the walk-bound limit; the
	// projection still fetches keys without stored values.
	assert.deepEqual(findArgs.options, { projection: { _id: 1 }, limit: 1_000_001 })
	assert.ok(findArgs.filter._id.$regex.startsWith('^default:session:'), 'the prefix rides in the filter')
})

// ---- HB-609 add. 46: same-tag candidate iteration --------------------------------------

test('HB-609 add. 46: a malformed first same-tag child no longer shadows a valid second', async () => {
	const h = makeMessages()
	try {
		// Newsletter plaintext: bad first candidate, valid second.
		h.inject(
			node('message', { from: CHANNEL, id: 'NL-1', t: '1700000000' }, [
				node('plaintext', {}, new Uint8Array([0xff, 0xff, 0xff, 0xff])),
				node('plaintext', {}, buildMessageProto({ text: 'channel post' }))
			])
		)
		await waitFor(() => h.events.upserts.some((m) => m.id === 'NL-1'), 'second plaintext candidate upserts')

		// Participants: first candidate has no well-formed entry.
		// (No stated type: delivery is the absent-type form —
		// HB-723 add. 8; a stated 'delivery' earns no emit.)
		h.inject(
			node('receipt', { from: GROUP, id: 'RC-1' }, [
				node('participants', {}, [node('participant', { key: 'not-an-address' })]),
				node('participants', {}, [node('participant', { key: PEER, message_id: 'M-9' })])
			])
		)
		await waitFor(
			() => h.events.receipts.some((p) => p.receipts?.some((r) => r.participant === PEER && r.messageId === 'M-9')),
			'second participants candidate emits'
		)

		// Rmr: first candidate contributes nothing.
		h.inject(
			node('receipt', { from: PEER, id: 'MR-1', type: 'mediaretry' }, [
				node('rmr', {}),
				node('rmr', { note: 'retry-me' }, new Uint8Array([1, 2, 3]))
			])
		)
		await waitFor(
			() => h.events.media.some((p) => p.updates?.some((u) => u.note === 'retry-me' && u.rmrData !== undefined)),
			'second rmr candidate contributes'
		)

		// Retry bundle: malformed first <keys>, valid second.
		const keysNode = (identityFill) =>
			node('keys', {}, [
				node('type', {}, new Uint8Array([5])),
				node('identity', {}, identityFill === undefined ? new Uint8Array([1, 2]) : new Uint8Array(32).fill(identityFill)),
				node('skey', {}, [
					node('id', {}, new Uint8Array([0, 0, 1])),
					node('value', {}, new Uint8Array(32).fill(4)),
					node('signature', {}, new Uint8Array(64).fill(5))
				])
			])
		h.inject(
			node('receipt', { from: PEER, id: 'RB-1', type: 'retry' }, [
				node('registration', {}, new Uint8Array([0, 0, 0, 7])),
				keysNode(undefined),
				keysNode(3)
			])
		)
		await waitFor(() => h.bundles.length === 1, 'second keys candidate injects its bundle')
		assert.equal(h.bundles[0].registrationId, 7)
	} finally {
		h.svc.dispose()
	}

	// Bot msmsg: non-bytes first candidate, valid encrypted second.
	const botSecret = new Uint8Array(32).fill(9)
	const bot = makeMessages({ botSecret })
	try {
		bot.inject(
			node('message', { from: PEER, id: 'BOT-1', type: 'text' }, [
				node('msmsg', {}, 'not-bytes'),
				node(
					'msmsg',
					{},
					encryptMsmsgBotMessage({
						plaintext: buildMessageProto({ text: 'bot says hi' }),
						secret: botSecret,
						iv: new Uint8Array(12).fill(3),
						messageId: 'BOT-1',
						targetJid: SELF
					})
				)
			])
		)
		// A bot-only stanza commits its marker and announces on
		// the meta-ai surface (HB-1038 order), not as an upsert.
		await waitFor(() => bot.events.metaAi.some((p) => p.payload?.id === 'BOT-1'), 'second msmsg candidate commits')
	} finally {
		bot.svc.dispose()
	}
})

// ---- HB-614 add. 14: recovery bundle domain ----------------------------------------------

test('HB-614 add. 14: the recovery bundle refuses out-of-domain registration ids and account blobs', async () => {
	const noSession = () => new SignalError('no-session', 'stub: no session record')

	const bad = makeMessages({ decryptError: noSession(), registrationId: 99999 })
	try {
		bad.inject(node('message', { from: PEER, id: 'L-1', type: 'text' }, [node('enc', { v: '2', type: 'msg' }, new Uint8Array([1, 2, 3]))]))
		await waitFor(() => bad.events.resetFailed.length === 1, 'out-of-domain bundle aborts the recovery')
		assert.equal(bad.events.resetFailed[0].code, 'messages/recovery-bundle-unavailable')
		assert.equal(bad.sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry').length, 0)
	} finally {
		bad.svc.dispose()
	}

	const good = makeMessages({ decryptError: noSession(), registrationId: 1234, accountDetails: new Uint8Array(2 * 1024 * 1024).fill(1) })
	try {
		good.inject(node('message', { from: PEER, id: 'L-2', type: 'text' }, [node('enc', { v: '2', type: 'msg' }, new Uint8Array([1, 2, 3]))]))
		await waitFor(() => good.sent.some((n) => n.tag === 'receipt' && n.attrs.type === 'retry'), 'in-domain bundle sends the retry receipt')
		const receipt = good.sent.find((n) => n.tag === 'receipt' && n.attrs.type === 'retry')
		const registration = receipt.content.find((c) => c.tag === 'registration')
		assert.deepEqual([...registration.content], [0, 0, 0x04, 0xd2])
		const keys = receipt.content.find((c) => c.tag === 'keys')
		assert.equal(keys.content.some((c) => c.tag === 'device-identity'), false, 'an over-cap account blob is not stamped')
	} finally {
		good.svc.dispose()
	}
})
