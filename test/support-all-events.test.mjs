// Support-all-events regression tests.
//
// Part 1: the SessionWatchdogService — a report-only deaf-session
// watchdog. It must fire 'session.watchdog' exactly once per quiet
// episode, never while disconnected/unhealthy, never before the
// quiet threshold, and must close a fired episode with one
// 'recovered' report when inbound traffic resumes.
//
// Part 2: emitter proofs for service events that already have
// emitters in the tree. Each test drives the REAL service through
// its public surface (stanza injection on a fake SessionPort) and
// observes the event on a real TypedBus — no test emits the event
// it claims to prove.
//
// 'messages.update' is deliberately NOT covered here: its only emit
// site (MessagesService.processEncryptedEdit) is documented in-tree
// as PARTIAL by design — the current proto parser records no field
// for the secret-encrypted edit add-on, so no stanza the parser
// accepts can carry one, and the hook can only fire once a parser
// revision surfaces that shape. There is therefore no honest
// public-surface drive for it in a unit test today; faking one
// would prove nothing.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

// ---- shared fake SessionPort (pattern of test/fixall301-notifications.test.mjs) ----

class FakePort {
	constructor(meJid) {
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
		this.signal = {
			decryptFromPeer: async () => {
				throw new SignalError('unexpected', 'these paths must not reach the signal provider')
			},
			decryptFromGroup: async () => {
				throw new SignalError('unexpected', 'these paths must not reach the signal provider')
			},
			// HB-789 add. 2: the MessagesService constructor
			// refuses a provider without the send surface.
			encryptForPeer: async () => {
				throw new SignalError('unexpected', 'these paths must not reach the signal provider')
			},
			encryptForGroup: async () => {
				throw new SignalError('unexpected', 'these paths must not reach the signal provider')
			},
			createGroupSession: async () => {
				throw new SignalError('unexpected', 'these paths must not reach the signal provider')
			},
			processPeerBundle: async () => {},
			// HB-789 add. 3: the constructor now requires the full
			// receive surface too; complete the stub (unused here).
			async processGroupDistribution() {},
			async resetPeer() {},
			async ownPreKeyBundle() {
				const pub = (fill) => {
					const out = new Uint8Array(33)
					out[0] = 5
					out.fill(fill, 1)
					return out
				}

				return {
					signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
					preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
				}
			},
			async identityKeyPair() {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(12, 1)
				return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
			},
			async registrationId() {
				return 4242
			}
		}
		this.identity = new IdentityMap()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	inject(incoming) {
		this.emitNode(incoming.tag, incoming)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: this.meJid, name: 'Tester' }, registrationId: 42 }
	}
}

// =====================================================================
// Part 1 — SessionWatchdogService
// =====================================================================

const MINUTE = 60 * 1000

const makeWatchdog = (overrides = {}) => {
	const events = []
	const bus = {
		emit: (name, payload) => events.push({ name, payload })
	}
	let nowValue = 1_700_000_000_000
	const service = new SessionWatchdogService({
		bus,
		now: () => nowValue,
		...overrides
	})
	return {
		service,
		events,
		advance: (ms) => {
			nowValue += ms
		}
	}
}

test('watchdog: a missing or emit-less bus is refused with a structured error', () => {
	for (const bad of [undefined, null, {}, { emit: 'nope' }]) {
		assert.throws(
			() => new SessionWatchdogService({ bus: bad }),
			(err) => err instanceof KernelError && err.code === 'service/invalid-request'
		)
	}
	assert.throws(
		() => new SessionWatchdogService(),
		(err) => err instanceof KernelError && err.code === 'service/invalid-request'
	)
})

test('watchdog: no report before quietAfterMs, exactly one deaf report per episode after it', () => {
	const { service, events, advance } = makeWatchdog()
	advance(9 * MINUTE)
	assert.equal(service.checkNow(), false)
	assert.deepEqual(events, [])
	advance(2 * MINUTE)
	assert.equal(service.checkNow(), true)
	assert.deepEqual(events, [
		{ name: 'session.watchdog', payload: { state: 'deaf', detail: `no inbound traffic for ${11 * MINUTE}ms` } }
	])
	// Same episode: further checks stay silent.
	advance(30 * MINUTE)
	assert.equal(service.checkNow(), false)
	assert.equal(events.length, 1)
	assert.equal(service.getState().firedForEpisode, true)
	service.dispose()
})

test('watchdog: no report while disconnected or unhealthy, and a throwing probe never manufactures one', () => {
	let connected = false
	let healthy = true
	const a = makeWatchdog({ isConnected: () => connected, isHealthy: () => healthy })
	a.advance(60 * MINUTE)
	assert.equal(a.service.checkNow(), false, 'disconnected silence is owned by the reconnect path')
	connected = true
	healthy = false
	assert.equal(a.service.checkNow(), false, 'an unhealthy session is not reported deaf')
	healthy = true
	// HB-795 addendum 61: this rig DID observe an outage (the
	// disconnected/unhealthy checks above), so the first
	// connected+healthy check re-anchors the quiet clock
	// instead of charging the offline hour as quiet time.
	// Deaf fires only after a full quiet window spent
	// connected.
	assert.equal(a.service.checkNow(), false, 'the reconnect check re-anchors the quiet clock')
	a.advance(11 * MINUTE)
	assert.equal(a.service.checkNow(), true, 'connected + healthy + quiet reports deaf')
	a.service.dispose()

	const throwing = makeWatchdog({
		isConnected: () => {
			throw new Error('probe broke')
		}
	})
	throwing.advance(60 * MINUTE)
	assert.equal(throwing.service.checkNow(), false)
	assert.deepEqual(throwing.events, [])
	throwing.service.dispose()
})

test('watchdog: markInbound re-arms the episode and emits recovered exactly once after a fired episode', () => {
	const { service, events, advance } = makeWatchdog()
	// Inbound before any episode: no recovered report.
	service.markInbound()
	assert.deepEqual(events, [])
	advance(11 * MINUTE)
	assert.equal(service.checkNow(), true)
	service.markInbound()
	assert.deepEqual(
		events.map((entry) => entry.payload.state),
		['deaf', 'recovered']
	)
	assert.equal(service.getState().firedForEpisode, false)
	// A second markInbound does not repeat the recovered report.
	service.markInbound()
	assert.equal(events.length, 2)
	// Re-armed: a fresh quiet period can fire a fresh episode.
	advance(11 * MINUTE)
	assert.equal(service.checkNow(), true)
	assert.equal(events.filter((entry) => entry.payload.state === 'deaf').length, 2)
	service.dispose()
})

test('watchdog: NaN options fall back to the defaults (10 minute quiet threshold)', () => {
	const { service, events, advance } = makeWatchdog({ quietAfterMs: Number.NaN, checkIntervalMs: Number.NaN })
	advance(5 * MINUTE)
	assert.equal(service.checkNow(), false, 'with the default threshold, 5 quiet minutes do not fire')
	advance(6 * MINUTE)
	assert.equal(service.checkNow(), true, 'past the default 10 minutes, the episode fires')
	assert.equal(events.length, 1)
	service.dispose()
})

test('watchdog: start is idempotent, dispose stops the timer, and dispose is terminal', () => {
	const { service } = makeWatchdog({ checkIntervalMs: 5 })
	assert.equal(service.getState().running, false)
	service.start()
	service.start()
	assert.equal(service.getState().running, true)
	service.dispose()
	assert.equal(service.getState().running, false)
	service.dispose()
	assert.equal(service.getState().running, false)
	// HB-631 addendum 5 (batch 3.0.24): dispose is terminal — a
	// start after dispose must not resurrect a watchdog its owner
	// already tore down.
	service.start()
	assert.equal(service.getState().running, false)
})

// =====================================================================
// Part 2a — NotificationsService emitters
// =====================================================================

const GROUP = '120363012345678901@g.us'
const ACTOR = '6281111111111@s.whatsapp.net'
const CONTACT = '6283333333333@s.whatsapp.net'

const NOTIFICATION_EVENTS = ['chats.upsert', 'groups.upsert', 'contacts.update', 'message-capping.update']

const makeNotifications = () => {
	const port = new FakePort(ACTOR)
	const bus = new TypedBus()
	const events = []
	for (const name of NOTIFICATION_EVENTS) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

test("emitter proof: a group-create notification emits 'chats.upsert'", async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode(
		'notification',
		node('notification', { from: GROUP, id: 'EV-CREATE', t: '1793000000', type: 'w:gp2', participant: ACTOR }, [
			node('create', {}, [
				node('group', { id: GROUP, subject: 'Grup Baru', creator: ACTOR, creation: '1793000000' }, [
					node('participant', { jid: ACTOR })
				])
			])
		])
	)
	await flush()
	const upsert = events.find((entry) => entry.name === 'chats.upsert')
	assert.ok(upsert, 'chats.upsert must be emitted by the group-create notification')
	assert.deepEqual(upsert.payload.chats, [{ id: GROUP, name: 'Grup Baru', conversationTimestamp: 1793000000 }])
	service.dispose()
})

test("emitter proof: a picture notification emits 'contacts.update'", async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode('notification', node('notification', { from: CONTACT, id: 'EV-PIC', t: '1700000000', type: 'picture' }, [node('set', { id: 'pic1' })]))
	await flush()
	assert.deepEqual(events, [{ name: 'contacts.update', payload: { contacts: [{ id: CONTACT, imgUrl: 'changed' }] } }])
	service.dispose()
})

test("emitter proof: a mex message-capping notification emits 'message-capping.update'", async () => {
	const { port, events, service } = makeNotifications()
	const body = JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 25, used_quota: 3 } } })
	port.emitNode(
		'notification',
		node('notification', { from: '@s.whatsapp.net', id: 'EV-MEX', t: '1700000000', type: 'mex' }, [
			node('update', { op_name: 'MessageCappingInfoNotification' }, new TextEncoder().encode(body))
		])
	)
	await flush()
	assert.deepEqual(events, [{ name: 'message-capping.update', payload: { cap: 25 } }])
	service.dispose()
})

// =====================================================================
// Part 2b — MessagesService emitters
// =====================================================================

const ME_JID = '628111@s.whatsapp.net'
const PEER_JID = '628222@s.whatsapp.net'
const BOT_JID = '628999@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)
const IV = new Uint8Array(12).fill(3)
const instantSleep = async () => {}

const makeMessages = (options = {}) => {
	const port = new FakePort(ME_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { port, bus, service }
}

test("emitter proof: a mediaretry receipt emits 'messages.media-update'", async () => {
	const { port, bus, service } = makeMessages()
	const seen = []
	bus.on('messages.media-update', (payload) => seen.push(payload))
	try {
		port.inject({
			tag: 'receipt',
			attrs: { from: PEER_JID, to: ME_JID, id: 'MSG-MEDIA-1', type: 'mediaretry' },
			content: [{ tag: 'rmr', attrs: { jid: PEER_JID }, content: new Uint8Array([9, 9, 9]) }]
		})
		await waitFor(() => seen.length === 1, 'messages.media-update event')
		const update = seen[0].updates[0]
		assert.equal(update.id, 'MSG-MEDIA-1')
		assert.equal(update.chatId, PEER_JID)
		assert.equal(update.jid, PEER_JID)
		assert.deepEqual([...update.rmrData], [9, 9, 9])
	} finally {
		service.dispose()
	}
})

test("emitter proof: an incoming msmsg node is decrypted and emitted as 'messages.meta-ai'", async () => {
	const { port, bus, service } = makeMessages({ botMessageSecret: () => SECRET })
	const seen = []
	bus.on('messages.meta-ai', (payload) => seen.push(payload))
	try {
		const encrypted = encryptMsmsgBotMessage({
			plaintext: buildMessageProto({ text: 'halo dari bot' }),
			secret: SECRET,
			iv: IV,
			messageId: 'BOTMSG-1',
			targetJid: ME_JID
		})
		port.inject({
			tag: 'message',
			attrs: { from: BOT_JID, id: 'BOTMSG-1' },
			content: [{ tag: 'msmsg', attrs: {}, content: encrypted }]
		})
		await waitFor(() => seen.length === 1, 'messages.meta-ai event')
		const payload = seen[0]?.payload ?? seen[0]
		assert.equal(payload.text, 'halo dari bot')
		assert.equal(payload.id, 'BOTMSG-1')
		assert.equal(payload.chatId, BOT_JID)
	} finally {
		service.dispose()
	}
})
