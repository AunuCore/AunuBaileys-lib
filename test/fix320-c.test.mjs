// fix320-c.test.mjs — batch 3.0.20 group C (items 21-40) regressions:
// HB-1004 add. 79/80/81, HB-542 add. 2, HB-625 add. 15/16,
// HB-800 add. 2, HB-982 add. 29/30/31/32, HB-752 add. 1,
// HB-1007 add. 5, HB-899 add. 4, HB-1018 add. 28/29/30/31,
// HB-1014 add. 4, HB-609 add. 45. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildCallAckNode } from '../dist/esm/services/calls.js'
import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { buildChannelStatusAckNode } from '../dist/esm/services/newsletter-status.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { buildScheduledMsgMetaNode, buildUnscheduleProtocolMessage } from '../dist/esm/services/scheduled.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { readWebpChunks, webpCanvasSize, webpIsAnimated } from '../dist/esm/services/sticker-exif.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { MAX_VOICE_AUDIO_BYTES, VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'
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
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

const USER = '6281234567890@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iq = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

const makeBus = () => {
	const events = []
	const listeners = new Map()
	return {
		events,
		emit(name, payload) {
			events.push([name, payload])
			for (const fn of listeners.get(name) ?? []) fn(payload)
		},
		on(name, fn) {
			if (!listeners.has(name)) listeners.set(name, new Set())
			listeners.get(name).add(fn)
			return () => listeners.get(name).delete(fn)
		}
	}
}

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
			return { me: { id: USER, name: 'Tester' } }
		}
	}
	return port
}

// ---- fake-server client harness (HB-1004 add. 79 / HB-542 add. 2 / HB-1018 add. 30 core ack) ----

const replyIq = (sent, content = []) => ({
	tag: 'iq',
	attrs: { id: sent.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content
})
const rigScript = (sent) => {
	if (sent.tag !== 'iq' || !sent.attrs?.id) return undefined
	const child = Array.isArray(sent.content) ? sent.content[0]?.tag : undefined
	if (child === 'digest') return replyIq(sent, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	if (child === 'count') return replyIq(sent, [{ tag: 'count', attrs: { value: '50' } }])
	return replyIq(sent)
}
const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}
const registeredClient = async (options = {}) => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false },
		...options
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	return { rig, client }
}
const pushNode = async (rig, stanza) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(stanza)
			return
		} catch (err) {
			if (Date.now() > deadline) throw err
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
	}
}

test('HB-1004 add. 79: query() binds the response to the stanza actually sent, not a later attrs read', async () => {
	const { rig, client } = await registeredClient()
	try {
		let reads = 0
		const stanza = { tag: 'iq', content: [{ tag: 'ping', attrs: {} }] }
		Object.defineProperty(stanza, 'attrs', {
			enumerable: true,
			get: () => {
				reads += 1
				return reads <= 1
					? { to: '628111@s.whatsapp.net', type: 'get', xmlns: 'w:p', id: 'QGET1' }
					: { to: '628222@s.whatsapp.net', type: 'get', xmlns: 'w:p', id: 'QGET1' }
			}
		})
		let settled = 'pending'
		const queryPromise = client.session.query(stanza, 3000).then(
			(reply) => {
				settled = `resolved:${reply.attrs?.from ?? '?'}`
			},
			(err) => {
				settled = `rejected:${err.code ?? err.message}`
			}
		)
		await waitFor(() => rig.receivedNodes.some((n) => n.attrs?.id === 'QGET1'), 'outgoing QGET1')
		const outgoing = rig.receivedNodes.find((n) => n.attrs?.id === 'QGET1')
		assert.equal(outgoing.attrs.to, '628111@s.whatsapp.net', 'the sent stanza carries the first attrs snapshot')
		await pushNode(rig, { tag: 'iq', attrs: { id: 'QGET1', type: 'result', from: '628222@s.whatsapp.net', xmlns: 'w:p' }, content: [] })
		await settle()
		assert.equal(settled, 'pending', 'a response from a non-destination does not settle the query')
		await pushNode(rig, { tag: 'iq', attrs: { id: 'QGET1', type: 'result', from: '628111@s.whatsapp.net', xmlns: 'w:p' }, content: [] })
		await queryPromise
		assert.equal(settled, 'resolved:628111@s.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-542 add. 2: keepAliveIntervalMs is floored at 50ms, no iq ping storm', async () => {
	const { rig, client } = await registeredClient({ keepAliveIntervalMs: 10 })
	try {
		// Count only the measured window: pings during connect
		// housekeeping belong to the connect duration, not to
		// the cadence under test. Housekeeping (prekey minting
		// proofs) can also delay the first cadence ping past a
		// fixed window on a loaded host, so wait for the
		// cadence to be live first, then measure the storm
		// bound over a fixed window.
		const countPings = () => rig.receivedNodes.filter((n) => n.tag === 'iq' && n.attrs?.xmlns === 'w:p').length
		const baseline = countPings()
		await waitFor(() => countPings() > baseline, 'keep-alive cadence live', 10000)
		const before = countPings()
		await new Promise((resolve) => setTimeout(resolve, 400))
		const pings = countPings() - before
		assert.ok(pings <= 12, `expected at most ~8 pings in 400ms at the 50ms floor, got ${pings}`)
		assert.ok(pings >= 1, 'keep-alive still pings')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1018 add. 30: core ack refuses whitespace/C0/DEL identifiers and echoes', async () => {
	const { rig, client } = await registeredClient()
	try {
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'MSG-CTRL', from: '628999@s.whatsapp.net', participant: '888\u0001@s.whatsapp.net', type: 'a b' },
			content: []
		})
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'BAD\u0001ID', from: '628999@s.whatsapp.net', type: 'text' },
			content: []
		})
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'MSG-OK', from: '628999@s.whatsapp.net', participant: '628888@s.whatsapp.net', type: 'text' },
			content: []
		})
		await waitFor(
			() => rig.receivedNodes.some((n) => n.tag === 'ack' && n.attrs?.id === 'MSG-OK'),
			'control ack'
		)
		await settle()
		const acks = rig.receivedNodes.filter((n) => n.tag === 'ack')
		const ctrlAck = acks.find((ack) => ack.attrs.id === 'MSG-CTRL')
		assert.ok(ctrlAck, 'the stanza itself is still acked')
		assert.equal(ctrlAck.attrs.participant, undefined, 'control-bearing participant is not echoed')
		assert.equal(ctrlAck.attrs.type, undefined, 'whitespace-bearing type is not echoed')
		assert.equal(
			acks.some((ack) => ack.attrs.id === 'BAD\u0001ID'),
			false,
			'a control-bearing stanza id is never acked'
		)
		const okAck = acks.find((ack) => ack.attrs.id === 'MSG-OK')
		assert.equal(okAck.attrs.participant, '628888@s.whatsapp.net')
		assert.equal(okAck.attrs.type, 'text')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- signal store pair consistency / TOFU pin / peerSessionInfo ----

const makeIdentities = async () => {
	const providerA = new EngineSignalProvider(new InMemorySignalStore())
	const providerB = new EngineSignalProvider(new InMemorySignalStore())
	const bundleA = await providerA.ownPreKeyBundle({ oneTimeCount: 1 })
	const bundleB = await providerB.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		idA: await providerA.identityKeyPair(),
		idB: await providerB.identityKeyPair(),
		signedA: bundleA.signedPreKey,
		preKeyA: bundleA.preKeys[0],
		preKeyB: bundleB.preKeys[0]
	}
}

test('HB-625 add. 15: both SignalStores refuse mismatched key pairs and garbage signed signatures at save', async () => {
	const { idA, idB, signedA, preKeyA, preKeyB } = await makeIdentities()
	for (const make of [
		() => new InMemorySignalStore(),
		() => makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore
	]) {
		const store = make()
		await assert.rejects(
			store.saveIdentity({ publicKey: idA.publicKey, privateKey: idB.privateKey }),
			(err) => err.code === 'signal/invalid-record' || err.code === 'auth-state/invalid-record'
		)
		await store.saveIdentity({ publicKey: idA.publicKey, privateKey: idA.privateKey })
		await assert.rejects(
			store.savePreKey({ keyId: 7, keyPair: { publicKey: preKeyA.keyPair.publicKey, privateKey: preKeyB.keyPair.privateKey } })
		)
		await assert.rejects(
			store.saveSignedPreKey({
				keyId: 9,
				keyPair: { publicKey: signedA.keyPair.publicKey, privateKey: signedA.keyPair.privateKey },
				signature: new Uint8Array(64).fill(0x42)
			})
		)
		// Healthy slots survive the refused saves; consistent records save.
		const identity = await store.loadIdentity()
		assert.deepEqual([...identity.publicKey], [...idA.publicKey])
		await store.savePreKey(preKeyA)
		await store.saveSignedPreKey(signedA)
		assert.ok(await store.loadSignedPreKey(signedA.keyId))
	}
})

test('HB-800 add. 2: a malformed TOFU pin answers signal/corrupt-peer-identity, not a generic mismatch', async () => {
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	const peerBundle = await peer.ownPreKeyBundle({ oneTimeCount: 1 })
	const peerIdentity = await peer.identityKeyPair()
	const bundle = {
		registrationId: await peer.registrationId(),
		identityKey: peerIdentity.publicKey,
		signedPreKey: {
			keyId: peerBundle.signedPreKey.keyId,
			publicKey: peerBundle.signedPreKey.keyPair.publicKey,
			signature: peerBundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: peerBundle.preKeys[0].keyId, publicKey: peerBundle.preKeys[0].keyPair.publicKey }
	}
	const wrapStore = (pin) => {
		const inner = new InMemorySignalStore()
		return new Proxy(inner, {
			get(target, prop) {
				if (prop === 'loadPeerIdentity') return async () => pin
				const value = target[prop]
				return typeof value === 'function' ? value.bind(target) : value
			}
		})
	}
	const noPrefix = new Uint8Array(peerIdentity.publicKey)
	noPrefix[0] = 0x04
	for (const pin of ['not-a-key', Array.from(peerIdentity.publicKey), new Uint8Array(10).fill(0x05), noPrefix]) {
		const provider = new EngineSignalProvider(wrapStore(pin))
		await assert.rejects(provider.processPeerBundle('6281234567890', bundle), hasCode('signal/corrupt-peer-identity'))
	}
	await new EngineSignalProvider(wrapStore(undefined)).processPeerBundle('6281234567890', bundle)
	await new EngineSignalProvider(wrapStore(new Uint8Array(peerIdentity.publicKey))).processPeerBundle('6281234567890', bundle)
})

test('HB-982 add. 29: peerSessionInfo caps record text before parsing, genuine record still answers', async () => {
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	const peerIdentity = await peer.identityKeyPair()
	const prefixed = (bytes) => (bytes.length === 33 ? bytes : Uint8Array.from([5, ...bytes]))
	const goodKey = Buffer.from(prefixed(peerIdentity.publicKey)).toString('base64')
	// Batch 3.0.27 (HB-636 add.54): peerSessionInfo answers only
	// for records inside the load domain, so the genuine fixture
	// is a full loadable session entry (ratchet + one chain).
	const eph = generateX25519KeyPair()
	const b64 = (bytes) => Buffer.from(bytes).toString('base64')
	const genuineEntry = {
		registrationId: 42,
		indexInfo: { closed: -1, used: 1, baseKey: goodKey, baseKeyType: 2, remoteIdentityKey: goodKey },
		currentRatchet: {
			rootKey: b64(new Uint8Array(32).fill(7)),
			ephemeralKeyPair: { pubKey: b64(prefixed(eph.publicKey)), privKey: b64(eph.privateKey) },
			previousCounter: 0
		},
		_chains: {
			[b64(prefixed(eph.publicKey))]: { chainType: 1, chainKey: { counter: -1, key: b64(new Uint8Array(32).fill(9)) }, messageKeys: {} }
		}
	}
	const genuine = JSON.stringify({ _sessions: { [goodKey]: genuineEntry } })
	let injected = genuine
	const inner = new InMemorySignalStore()
	const store = new Proxy(inner, {
		get(target, prop) {
			if (prop === 'loadSession') return async () => injected
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const provider = new EngineSignalProvider(store)
	assert.equal((await provider.peerSessionInfo('6281234567890'))?.registrationId, 42)
	injected = JSON.stringify({
		_sessions: { [goodKey]: genuineEntry },
		pad: 'x'.repeat(9 * 1024 * 1024)
	})
	assert.equal(await provider.peerSessionInfo('6281234567890'), undefined, 'an over-cap record is not parsed whole')
	// A 44-char key is required exactly: a shorter decodable key names no session.
	injected = JSON.stringify({ _sessions: { [goodKey.slice(0, 40)]: { registrationId: 42, indexInfo: { closed: -1, used: 1 } } } })
	assert.equal(await provider.peerSessionInfo('6281234567890'), undefined)
})

// ---- presence / groups / notifications ----

test('HB-752 add. 1: presence authority is bound to user senders and group participants', async () => {
	const bus = makeBus()
	const port = makePort()
	const svc = new PresenceService(port, bus)
	svc.start()
	try {
		const presence = port.handlers.get('presence')
		const chatstate = port.handlers.get('chatstate')
		const emitted = () => bus.events.filter(([name]) => name === 'presence.update').map(([, p]) => p.id)
		// DM chatstate naming a victim participant: the sender types, not the victim.
		chatstate(node('chatstate', { from: USER, participant: '628999@s.whatsapp.net' }, [node('composing', {})]))
		// Group chatstate with a newsletter participant: nobody types.
		chatstate(node('chatstate', { from: GROUP, participant: '120363@newsletter' }, [node('composing', {})]))
		// Group chatstate with a user participant: that user types.
		chatstate(node('chatstate', { from: GROUP, participant: '628777@lid' }, [node('composing', {})]))
		// Presence from group/newsletter/bare-domain senders: no peer presence.
		presence(node('presence', { from: GROUP, type: 'available' }))
		presence(node('presence', { from: '120363@newsletter', type: 'available' }))
		presence(node('presence', { from: '@s.whatsapp.net', type: 'available' }))
		presence(node('presence', { from: USER, type: 'unavailable' }))
		// Batch 3.0.25 amendment (HB-752 add. 4): a group
		// chatstate now emits the GROUP as id with the typing
		// participant inside presences — the authority binding
		// is unchanged, the chat context is no longer lost.
		assert.deepEqual(emitted(), [USER, GROUP, USER])
		const groupEvent = bus.events.filter(([name]) => name === 'presence.update')[1][1]
		assert.deepEqual(Object.keys(groupEvent.presences), ['628777@lid'], 'the typing participant is the presence subject')
	} finally {
		svc.dispose()
	}
})

test('HB-1007 add. 5: acceptInvite binds the result jid to the group domain; server w:gp2 mints no ghost group', async () => {
	for (const badJid of ['120363@newsletter', '628123@s.whatsapp.net', '@g.us']) {
		const svc = new GroupsService(makePort(() => iq([node('group', { jid: badJid })])))
		await assert.rejects(svc.acceptInvite('CODE123'), (err) => {
			assert.equal(err.code, 'groups/invalid-response')
			assert.equal(err.context?.recovery, 'fetchAllParticipating')
			return true
		})
		const withStatus = new GroupsService(makePort(() => iq([node('group', { jid: badJid })])))
		await assert.rejects(withStatus.acceptInviteWithStatus('CODE123'), hasCode('groups/invalid-response'))
	}
	const ok = new GroupsService(makePort(() => iq([node('group', { jid: GROUP })])))
	assert.equal(await ok.acceptInvite('CODE123'), GROUP)
	assert.deepEqual(await ok.acceptInviteWithStatus('CODE123'), { status: 'joined', jid: GROUP })

	const bus = makeBus()
	const port = makePort()
	const notif = new NotificationsService(port, bus)
	notif.start()
	try {
		const handler = port.handlers.get('notification')
		await handler(
			node('notification', { from: '@s.whatsapp.net', id: 'N1', type: 'w:gp2' }, [
				node('subject', { subject: 'Ghost' }),
				node('add', {}, [node('participant', { jid: USER })])
			])
		)
		await settle()
		assert.equal(
			bus.events.some(([name]) => name === 'groups.update' || name === 'group-participants.update'),
			false,
			'a server w:gp2 without an embedded group id emits no ghost-group update'
		)
		await handler(
			node('notification', { from: GROUP, id: 'N2', type: 'w:gp2' }, [node('subject', { subject: 'Real' })])
		)
		await settle()
		assert.ok(
			bus.events.some(([name, payload]) => name === 'groups.update' && payload.groups[0].id === GROUP),
			'a group-sent w:gp2 still emits'
		)
	} finally {
		notif.dispose()
	}
})

test('HB-899 add. 4: dispose survives sync-throwing and non-function unsubscribes in groups/presence/notifications', async () => {
	// Groups: first unsubscribe throws, second must still run; non-function handle is inert.
	let secondCalls = 0
	let onCalls = 0
	const throwingBus = {
		on() {
			onCalls += 1
			return onCalls === 1
				? () => {
						throw new Error('unsub boom')
					}
				: () => {
						secondCalls += 1
					}
		},
		emit() {}
	}
	const groups = new GroupsService(makePort(), throwingBus)
	groups.dispose()
	assert.equal(secondCalls, 1)
	groups.dispose()
	assert.equal(secondCalls, 1, 'retry does not re-throw at the same handle')
	// HB-899 addendum 7: a bus whose on() returns a
	// non-function is refused at subscribe time, structured —
	// the service never starts with an unreleasable handle.
	assert.throws(() => new GroupsService(makePort(), { on: () => 42, emit() {} }), hasCode('service/invalid-request'))

	// Presence: presence unsubscribe throws, chatstate must still be released.
	let chatstateCalls = 0
	const presencePort = makePort()
	presencePort.onNode = (tag) =>
		tag === 'presence'
			? () => {
					throw new Error('unsub boom')
				}
			: () => {
					chatstateCalls += 1
				}
	const presence = new PresenceService(presencePort, makeBus())
	presence.start()
	presence.dispose()
	assert.equal(chatstateCalls, 1)
	presence.dispose()
	assert.equal(chatstateCalls, 1)

	// Notifications: a throwing off() stays for the retry instead of being splice-consumed.
	let offCalls = 0
	const notifPort = makePort()
	notifPort.onNode = () => () => {
		offCalls += 1
		if (offCalls === 1) throw new Error('unsub boom')
	}
	const notif = new NotificationsService(notifPort, makeBus())
	notif.start()
	notif.dispose()
	assert.equal(offCalls, 1)
	notif.dispose()
	assert.equal(offCalls, 2, 'the failed unsubscribe is retried, not lost')
	notif.dispose()
	assert.equal(offCalls, 2, 'a released subscription is not released twice')
})

// ---- media ----

const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'length', { value: claimed })
	return bytes
}

test('HB-1004 add. 80: voice recognition judges intrinsic audio length and snapshots audio/text once', async () => {
	let received
	const engine = {
		async recognize(input) {
			received = input
			return { text: 'halo' }
		}
	}
	const svc = new VoiceRecognitionService(engine)
	// Empty audio claiming 10 bytes is still empty.
	await assert.rejects(
		svc.recognize({ audio: shadowLength(new Uint8Array(0), 10), sampleRate: 16000 }),
		hasCode('voice-recognition/invalid-input')
	)
	// Over-cap audio claiming 10 bytes is still over cap.
	await assert.rejects(
		svc.recognize({ audio: shadowLength(new Uint8Array(MAX_VOICE_AUDIO_BYTES + 1), 10), sampleRate: 16000 }),
		hasCode('voice-recognition/audio-too-large')
	)
	// A flipping audio getter cannot hand the engine an unvalidated value.
	let audioReads = 0
	const flipping = { sampleRate: 16000 }
	Object.defineProperty(flipping, 'audio', {
		get: () => {
			audioReads += 1
			return audioReads === 1 ? new Uint8Array([1, 2, 3]) : 42
		}
	})
	const result = await svc.recognize(flipping)
	assert.equal(result.text, 'halo')
	assert.deepEqual([...received.audio], [1, 2, 3])
	// A flipping text getter cannot put a number in result.text.
	const flipEngine = new VoiceRecognitionService({
		async recognize() {
			let textReads = 0
			const raw = {}
			Object.defineProperty(raw, 'text', {
				get: () => {
					textReads += 1
					return textReads === 1 ? 'halo' : 42
				}
			})
			return raw
		}
	})
	assert.equal((await flipEngine.recognize({ audio: new Uint8Array([1]), sampleRate: 16000 })).text, 'halo')
})

test('HB-1018 add. 28: external-ad-reply locators refuse C0/DEL control bytes', () => {
	for (const bad of ['https://example.com/a\u0001b', 'https://example.com/a\u007fb', 'https://example.com/a\u001fb']) {
		assert.equal(codeOf(() => buildExternalAdReplyContext({ thumbnailUrl: bad })), 'content/invalid-external-ad-reply')
		assert.equal(codeOf(() => buildExternalAdReplyContext({ sourceUrl: bad })), 'content/invalid-external-ad-reply')
	}
	assert.equal(codeOf(() => buildExternalAdReplyContext({ sourceUrl: 'https://example.com/a b' })), 'content/invalid-external-ad-reply')
	const ok = buildExternalAdReplyContext({ title: 'Ad', sourceUrl: 'https://example.com/landing' })
	assert.equal(ok.contextInfo.externalAdReply.sourceUrl, 'https://example.com/landing')
})

const webpChunk = (fourCC, data) => {
	const out = new Uint8Array(8 + data.length + (data.length % 2))
	out.set(new TextEncoder().encode(fourCC), 0)
	new DataView(out.buffer).setUint32(4, data.length, true)
	out.set(data, 8)
	return out
}
const webpFile = (chunks) => {
	const bodyLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0)
	const out = new Uint8Array(12 + bodyLength)
	out.set(new TextEncoder().encode('RIFF'), 0)
	new DataView(out.buffer).setUint32(4, 4 + bodyLength, true)
	out.set(new TextEncoder().encode('WEBP'), 8)
	let offset = 12
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.length
	}

	return out
}
const vp8x = (width, height, flags = 0) => {
	const data = new Uint8Array(10)
	data[0] = flags
	data[4] = (width - 1) & 0xff
	data[5] = ((width - 1) >> 8) & 0xff
	data[6] = ((width - 1) >> 16) & 0xff
	data[7] = (height - 1) & 0xff
	data[8] = ((height - 1) >> 8) & 0xff
	data[9] = ((height - 1) >> 16) & 0xff
	return webpChunk('VP8X', data)
}

test('HB-982 add. 30: WebP chunk walks are capped and canvas/animated stop at the header answer', () => {
	const many = webpFile([vp8x(100, 50), ...Array.from({ length: 200_000 }, () => webpChunk('JUNK', new Uint8Array(0)))])
	assert.equal(codeOf(() => readWebpChunks(many)), 'service/invalid-request')
	// HB-1037 addendum 2 supersedes the early-stop canvas
	// contract: the canvas walk validates the whole
	// container, so a tail past the chunk cap answers no
	// canvas (addendum 3 extends the same coherent
	// analysis to the animated reader below).
	assert.equal(webpCanvasSize(many), undefined, 'a tail past the chunk cap is not a sound container')
	// A trailing chunk whose declared size overruns the RIFF
	// end is malformed wherever it sits (HB-1037 addendum
	// 2), so the canvas is unknown, not the VP8X claim.
	const overrunHeader = new Uint8Array(8)
	overrunHeader.set(new TextEncoder().encode('JUNK'), 0)
	new DataView(overrunHeader.buffer).setUint32(4, 0x7fffffff, true)
	assert.equal(webpCanvasSize(webpFile([vp8x(100, 50), overrunHeader])), undefined)
	// HB-1037 addendum 3 supersedes the animated reader's
	// header-early stop as well: the animation verdict
	// comes from the same coherent container analysis, so
	// the flag alone (or a tail past the chunk cap) is not
	// animation. A coherent animated container answers
	// true however many in-budget chunks trail it, and
	// the cap binds the animated verdict too.
	const vp8l = (width, height) => {
		const data = new Uint8Array(15)
		data[0] = 0x2f
		new DataView(data.buffer).setUint32(1, ((width - 1) | ((height - 1) << 14)) >>> 0, true)
		return webpChunk('VP8L', data)
	}
	const anmf = (width, height) => {
		const data = new Uint8Array(16)
		const put24 = (off, v) => {
			data[off] = v & 0xff
			data[off + 1] = (v >> 8) & 0xff
			data[off + 2] = (v >> 16) & 0xff
		}

		put24(6, width - 1)
		put24(9, height - 1)
		return webpChunk('ANMF', new Uint8Array([...data, ...vp8l(width, height)]))
	}
	const animatedHead = [vp8x(10, 10, 0x02), webpChunk('ANIM', new Uint8Array(6)), anmf(10, 10)]
	const animated = webpFile([...animatedHead, ...Array.from({ length: 500 }, () => webpChunk('JUNK', new Uint8Array(0)))])
	assert.equal(webpIsAnimated(animated), true)
	assert.equal(webpIsAnimated(webpFile([...animatedHead, ...Array.from({ length: 5000 }, () => webpChunk('JUNK', new Uint8Array(0)))])), false, 'a tail past the chunk cap carries no animated verdict')
	assert.equal(webpIsAnimated(webpFile([vp8x(10, 10, 0x02)])), false, 'the animation flag without frame evidence is not animation')
	// HB-1037 addendum 3: a VP8X header without an image
	// chunk carries no canvas verdict; the coherent pair
	// answers the header's canvas.
	assert.equal(webpCanvasSize(webpFile([vp8x(100, 50)])), undefined)
	assert.deepEqual(webpCanvasSize(webpFile([vp8x(100, 50), vp8l(100, 50)])), { width: 100, height: 50 })
	assert.equal(readWebpChunks(webpFile([vp8x(100, 50), vp8l(100, 50)])).length, 2)
})

// ---- status / version stores ----

test('HB-1018 add. 29: status-store id/author refuse C0/DEL control bytes', () => {
	const store = makeStatusStore()
	assert.equal(
		codeOf(() => store.saveStatus({ id: 'a\u0001b', author: USER, timestamp: 1, content: { text: 'x' } })),
		'runtime/status-invalid-entry'
	)
	assert.equal(
		codeOf(() => store.saveStatus({ id: 'ok', author: '628\u007f@s.whatsapp.net', timestamp: 1, content: { text: 'x' } })),
		'runtime/status-invalid-entry'
	)
	const extracted = extractStatusEntry({
		chatId: 'status@broadcast',
		id: 'a\u001fb',
		from: USER,
		timestamp: 1,
		content: { text: 'x' }
	})
	assert.equal(extracted, undefined)
	assert.ok(store.saveStatus({ id: 'ok', author: USER, timestamp: 1, content: { text: 'x' } }))
	assert.equal(codeOf(() => store.saveStatus({ id: 'a b', author: USER, timestamp: 1, content: { text: 'x' } })), 'runtime/status-invalid-entry')
})

test('HB-982 add. 31: status content copy is breadth-capped and version-store text is length-capped', async () => {
	const store = makeStatusStore()
	assert.equal(
		codeOf(() =>
			store.saveStatus({
				id: 'big',
				author: USER,
				timestamp: 1,
				content: { items: Array.from({ length: 200_000 }, () => 1) }
			})
		),
		'runtime/status-invalid-entry'
	)
	assert.equal(store.size, 0, 'the over-breadth entry is not stored')
	assert.ok(store.saveStatus({ id: 'small', author: USER, timestamp: 1, content: { items: [1, 2, 3] } }))
	assert.deepEqual(store.getStatuses()[0].content, { items: [1, 2, 3] })

	const huge = createVersionStore({
		storage: {
			async read() {
				return JSON.stringify({ version: [2, 3000, 1], pad: 'x'.repeat(5_000_000) })
			},
			async write() {}
		}
	})
	assert.equal(await huge.remembered(), undefined, 'an over-cap stored text is not parsed whole')
	const small = createVersionStore({
		storage: {
			async read() {
				return JSON.stringify({ version: [2, 3000, 1] })
			},
			async write() {}
		}
	})
	assert.deepEqual(await small.remembered(), [2, 3000, 1])
})

// ---- auth-state adapter ----

const genuineSessionText = async () => {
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
	return bobStore.loadSession('alice.0')
}

test('HB-625 add. 16: adapter remove/load refuse non-string identifiers instead of coercing them', async () => {
	const { idA } = await makeIdentities()
	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const store = adapter.signalStore
	// HB-625 addendum 19: saveSession refuses dummy records,
	// so the surviving record is a genuine serialized session.
	const genuine = await genuineSessionText()
	await store.saveSession('42', genuine)
	await store.savePeerIdentity('true', idA.publicKey)
	await assert.rejects(store.removeSession(42), hasCode('auth-state/invalid-id'))
	await assert.rejects(store.removeSession(null), hasCode('auth-state/invalid-id'))
	await assert.rejects(store.removePeerIdentity(true), hasCode('auth-state/invalid-id'))
	await assert.rejects(store.loadPeerIdentity(Symbol('x')), hasCode('auth-state/invalid-id'))
	await assert.rejects(store.loadSenderKeyState(42), hasCode('auth-state/invalid-id'))
	await assert.rejects(store.loadRetiredSenderKeyIds(null), hasCode('auth-state/invalid-id'))
	// The real records named by the coerced forms survive.
	assert.equal(await store.loadSession('42'), genuine)
	assert.deepEqual([...(await store.loadPeerIdentity('true'))], [...idA.publicKey])
	await store.removeSession('42')
	assert.equal(await store.loadSession('42'), undefined)
})

test('HB-1014 add. 4: a save queued before a failing clearAll rejects as cleared instead of resolving lost', async () => {
	const backend = new MemoryAuthKeyValueStore()
	// Gate the first session write so a second save queues behind it,
	// then fail the clear sweep's backend list.
	let releaseFirst
	const gate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	let gated = false
	const gatedBackend = {
		get: (key) => backend.get(key),
		set: async (key, value) => {
			if (!gated && key.includes('session:')) {
				gated = true
				await gate
			}
			await backend.set(key, value)
		},
		delete: (key) => backend.delete(key),
		list: async () => {
			throw new Error('backend list down')
		}
	}
	const gatedAdapter = makeAuthStateFromStore(gatedBackend)
	const gatedStore = gatedAdapter.signalStore
	const genuine = await genuineSessionText()
	const firstSave = gatedStore.saveSession('first', genuine)
	// The first save must be IN FLIGHT at the gated backend
	// write before the second save queues behind it and the
	// clear bumps the epoch — validation awaits ahead of the
	// queue would otherwise leave both saves pre-queue.
	await waitFor(() => gated, 'first save reaches the gated write')
	const queuedSave = gatedStore.saveSession('queued', genuine)
	const queuedAssertion = assert.rejects(queuedSave, hasCode('auth-state/cleared'))
	const clearPromise = gatedAdapter.clearAll()
	const clearAssertion = assert.rejects(clearPromise)
	releaseFirst()
	await firstSave
	await queuedAssertion
	await clearAssertion
	// Control: a successful clear still empties the namespace.
	const clean = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await clean.signalStore.saveSession('a', genuine)
	await clean.clearAll()
	assert.equal(await clean.signalStore.loadSession('a'), undefined)
})

// ---- ack builders ----

test('HB-1018 add. 30: call/status ack builders refuse whitespace/C0/DEL identifiers', () => {
	assert.equal(buildCallAckNode(node('call', { from: ' ', id: ' ', type: 'a b' }, [])), undefined)
	assert.equal(buildCallAckNode(node('call', { from: USER, id: 'C\u00011' }, [])), undefined)
	const callAck = buildCallAckNode(
		node('call', { from: USER, id: 'C1', type: 'offer', participant: '628\u007f@s.whatsapp.net', recipient: GROUP }, [])
	)
	assert.equal(callAck.attrs.type, 'offer')
	assert.equal(callAck.attrs.participant, undefined, 'control-bearing participant is not echoed')
	assert.equal(callAck.attrs.recipient, GROUP)

	assert.equal(buildChannelStatusAckNode(node('status', { from: ' ', id: 'S1' }, [])), undefined)
	const statusAck = buildChannelStatusAckNode(node('status', { from: USER, id: 'S\u001f1' }, []))
	assert.equal(statusAck, undefined)
	const okStatus = buildChannelStatusAckNode(node('status', { from: USER, id: 'S1', participant: 'a b' }, []))
	assert.equal(okStatus.attrs.participant, undefined)
})

// ---- messages receive ----

const makeMessages = () => {
	const bus = new TypedBus()
	const events = { receipts: [], media: [], decryptFailure: [], upserts: [] }
	bus.on('message-receipt.update', (p) => events.receipts.push(p))
	bus.on('messages.media-update', (p) => events.media.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	const handlers = new Map()
	let decryptCalls = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			decryptCalls += 1
			return buildMessageProto({ text: 'halo' })
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = (stanza) => {
		for (const handler of [...(handlers.get(stanza.tag) ?? [])]) handler(stanza)
	}
	return { svc, events, inject, decryptCalls: () => decryptCalls }
}

test('HB-1004 add. 81: throwing stanza getters degrade to structured events, never a silent sync throw', async () => {
	const h = makeMessages()
	try {
		// Message whose content getter throws: structured no-enc-node, no throw out of inject.
		const hostile = { tag: 'message', attrs: { from: '628222@s.whatsapp.net', id: 'G1', type: 'text' } }
		Object.defineProperty(hostile, 'content', {
			get: () => {
				throw new Error('content boom')
			}
		})
		h.inject(hostile)
		await settle()
		assert.ok(
			h.events.decryptFailure.some((event) => event.id === 'G1' && event.code === 'messages/no-enc-node'),
			'the stanza reaches its structured verdict'
		)
		// Receipt whose participants content getter throws: stanza-level receipt still emits.
		const participants = { tag: 'participants', attrs: {} }
		Object.defineProperty(participants, 'content', {
			get: () => {
				throw new Error('participants boom')
			}
		})
		h.inject({
			tag: 'receipt',
			attrs: { from: '628222@s.whatsapp.net', id: 'R1', type: 'read' },
			content: [participants]
		})
		await settle()
		assert.ok(
			h.events.receipts.some((event) => event.receipts.some((receipt) => receipt.messageId === 'R1')),
			'the receipt update still emits'
		)
		// Mediaretry whose rmr attrs getter throws: update emits without rmr attrs.
		const rmr = { tag: 'rmr', content: new Uint8Array([9]) }
		Object.defineProperty(rmr, 'attrs', {
			get: () => {
				throw new Error('attrs boom')
			}
		})
		h.inject({
			tag: 'receipt',
			attrs: { from: '628222@s.whatsapp.net', id: 'M1', type: 'mediaretry' },
			content: [rmr]
		})
		await settle()
		assert.ok(
			h.events.media.some((event) => event.updates.some((update) => update.id === 'M1')),
			'the mediaretry update still emits'
		)
	} finally {
		h.svc.dispose()
	}
})

test('HB-982 add. 32: receipt strings and rmrData are length/byte capped', async () => {
	const h = makeMessages()
	try {
		h.inject({
			tag: 'receipt',
			attrs: { from: '628222@s.whatsapp.net', id: 'R1', type: 'read', participant: 'x'.repeat(1_000_000) },
			content: []
		})
		await settle()
		assert.equal(h.events.receipts.length, 1)
		assert.equal(h.events.receipts[0].receipts[0].participant, undefined, 'the 1M-char participant is not forwarded')
		h.inject({
			tag: 'receipt',
			attrs: { from: '628222@s.whatsapp.net', id: 'M1', type: 'mediaretry' },
			content: [
				{
					tag: 'rmr',
					attrs: { note: 'y'.repeat(1_000_000), jid: '628222@s.whatsapp.net' },
					content: new Uint8Array(100 * 1024)
				}
			]
		})
		await settle()
		const update = h.events.media[0].updates[0]
		assert.equal(update.note, undefined, 'the 1M-char rmr note is not forwarded')
		assert.equal(update.jid, '628222@s.whatsapp.net')
		assert.equal(update.rmrData, undefined, 'rmrData past 64 KiB is not copied')
		h.inject({
			tag: 'receipt',
			attrs: { from: '628222@s.whatsapp.net', id: 'M2', type: 'mediaretry' },
			content: [{ tag: 'rmr', attrs: {}, content: new Uint8Array([1, 2, 3]) }]
		})
		await settle()
		assert.deepEqual([...h.events.media[1].updates[0].rmrData], [1, 2, 3], 'small rmrData still rides')
	} finally {
		h.svc.dispose()
	}
})

test('HB-609 add. 45: a leading non-bytes enc no longer shadows a valid second enc', async () => {
	const h = makeMessages()
	try {
		h.inject({
			tag: 'message',
			attrs: { from: '628222@s.whatsapp.net', id: 'E1', type: 'text' },
			content: [
				{ tag: 'enc', attrs: { type: 'msg' }, content: 'not-bytes' },
				{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([7, 7, 7]) }
			]
		})
		await settle()
		assert.equal(h.decryptCalls(), 1, 'the valid enc reaches decryption')
		assert.equal(
			h.events.decryptFailure.some((event) => event.id === 'E1' && event.code === 'messages/no-enc-node'),
			false
		)
		assert.ok(h.events.upserts.length >= 1, 'the message commits')
	} finally {
		h.svc.dispose()
	}
})

// ---- scheduled / pdo-resend ----

test('HB-1018 add. 31: scheduled meta/unschedule chatIds and pdo-resend identifiers refuse whitespace/C0/DEL', () => {
	assert.equal(
		codeOf(() => buildScheduledMsgMetaNode({ id: 'S1', chatId: ' ', sendAtSeconds: 1700003600 })),
		'scheduled/invalid-input'
	)
	assert.equal(
		codeOf(() => buildScheduledMsgMetaNode({ id: 'S1', chatId: '628\u0001@s.whatsapp.net', sendAtSeconds: 1700003600 })),
		'scheduled/invalid-input'
	)
	assert.equal(
		codeOf(() => buildUnscheduleProtocolMessage({ chatId: '628\u007f@s.whatsapp.net', scheduledId: 'S1' })),
		'scheduled/invalid-input'
	)
	assert.equal(buildScheduledMsgMetaNode({ id: 'S1', chatId: USER, sendAtSeconds: 1700003600 }).attrs.to, USER)
	assert.equal(buildUnscheduleProtocolMessage({ chatId: USER, scheduledId: 'S1' }).chatId, USER)

	assert.equal(
		codeOf(() => buildPdoResendKeys({ targetId: 'M\u00011', targetRemoteJid: USER, ownJids: [] })),
		'pdo-resend/invalid-input'
	)
	assert.equal(
		codeOf(() => buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: '628\u0001@s.whatsapp.net', ownJids: [] })),
		'pdo-resend/invalid-input'
	)
	assert.equal(
		codeOf(() => buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: USER, altRemoteJid: '99\u007f@lid', ownJids: [] })),
		'pdo-resend/invalid-input'
	)
	const keys = buildPdoResendKeys({
		targetId: 'M1',
		targetRemoteJid: USER,
		ownJids: [],
		resolveAltJid: () => '99\u007f@lid'
	})
	assert.ok(
		keys.every((key) => !(key.remoteJid ?? '').includes('\u007f')),
		'a control-bearing resolved alternate form never enters the candidate keys'
	)
	assert.ok(keys.length >= 1)
})
