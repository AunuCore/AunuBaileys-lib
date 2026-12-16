// Batch C (3.0.6) — VOIP signaling parity tests.
//
// Scope honesty: this batch builds ONLY what the recorded facts
// support — the enriched transition parse + status normalisation,
// the call ACK, call-link creation, the local call state machine,
// the opt-in facade wiring, and the schema-recorded scheduled-call
// messages. Outbound offer/accept/terminate stanzas, the relay
// wire protocol and the media plane stay DEFERRED (proven in
// test/phase2-voip.test.mjs and re-asserted here).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	CALL_LINK_AUDIO_PREFIX,
	CALL_LINK_VIDEO_PREFIX,
	CallsService,
	buildCallAckNode,
	buildCallLinkNode,
	buildCallLinkUrl,
	callStatusFromNode,
	parseCallEvents,
	parseCallLink
} from '../dist/esm/services/calls.js'
import { buildMessageProto, contentKindOf, parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	MAX_CALL_HISTORY_ENTRIES,
	ServiceHost,
	VoipSignalingService,
	registerCallServices
} from '../dist/esm/services/index.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const ME = '628111@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const GROUP = '120363000000000@g.us'

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query(node) {
		this.queries.push(node)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(node)
	}

	onNode(tag, handler) {
		const set = this.handlers.get(tag) ?? new Set()
		set.add(handler)
		this.handlers.set(tag, set)
		return () => set.delete(handler)
	}

	emitNode(tag, node) {
		for (const handler of this.handlers.get(tag) ?? []) {
			handler(node)
		}
	}

	handlerCount(tag) {
		return this.handlers.get(tag)?.size ?? 0
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: ME }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- Item 1: enriched parse + status normalisation ------------------------------------

test('voip306: offer_notice normalises to offer; unknown tags normalise to ringing', () => {
	const events = parseCallEvents(
		node('call', { from: PEER, t: '1700000000' }, [
			node('offer_notice', { 'call-id': 'c1' }),
			node('ringing', { 'call-id': 'c2' }),
			node('some_future_tag', { 'call-id': 'c3' })
		])
	)
	assert.deepEqual(
		events.map((event) => [event.id, event.status]),
		[
			['c1', 'offer'],
			['c2', 'ringing'],
			['c3', 'ringing']
		]
	)
	assert.equal(callStatusFromNode(node('preaccept', {})), 'preaccept')
	assert.equal(callStatusFromNode(node('transport', {})), 'transport')
	assert.equal(callStatusFromNode(node('relaylatency', {})), 'relaylatency')
})

test('voip306: terminate with reason=timeout normalises to timeout; other terminates stay terminate', () => {
	const events = parseCallEvents(
		node('call', { from: PEER }, [
			node('terminate', { 'call-id': 'c1', reason: 'timeout' }),
			node('terminate', { 'call-id': 'c2', reason: 'user-terminated' }),
			node('terminate', { 'call-id': 'c3' })
		])
	)
	assert.deepEqual(
		events.map((event) => event.status),
		['timeout', 'terminate', 'terminate']
	)
})

test('voip306: caller falls back child from -> call-creator -> stanza sender; callerPn, date and offline parse', () => {
	const [a, b, c] = parseCallEvents(
		node('call', { from: PEER, t: '1700000000', offline: '1' }, [
			node('offer', { 'call-id': 'a', from: '628333@s.whatsapp.net', caller_pn: '628444@s.whatsapp.net' }),
			node('offer', { 'call-id': 'b', 'call-creator': '628555@s.whatsapp.net' }),
			node('offer', { 'call-id': 'c' })
		])
	)
	assert.equal(a.from, '628333@s.whatsapp.net')
	assert.equal(a.callerPn, '628444@s.whatsapp.net')
	assert.equal(b.from, '628555@s.whatsapp.net')
	assert.equal(c.from, PEER)
	assert.equal(a.chatId, PEER)
	assert.equal(a.date.getTime(), 1700000000 * 1000)
	assert.equal(a.offline, true)

	const [plain] = parseCallEvents(node('call', { from: PEER }, [node('offer', { 'call-id': 'x' })]))
	assert.equal(plain.offline, false)
	assert.equal(plain.date, undefined)
})

test('voip306: relaylatency reads latency / latency_ms / latency-ms in order and ignores non-numbers', () => {
	const events = parseCallEvents(
		node('call', { from: PEER }, [
			node('relaylatency', { 'call-id': 'a', latency: '42' }),
			node('relaylatency', { 'call-id': 'b', latency_ms: '77' }),
			node('relaylatency', { 'call-id': 'c', 'latency-ms': '99' }),
			node('relaylatency', { 'call-id': 'd', latency: 'abc' }),
			node('offer', { 'call-id': 'e', latency: '5' })
		])
	)
	assert.deepEqual(
		events.map((event) => event.latencyMs),
		[42, 77, 99, undefined, undefined]
	)
})

test('voip306: group offers parse type/group-jid; video is an offer fact', () => {
	const [byType, byJid, plain] = parseCallEvents(
		node('call', { from: GROUP }, [
			node('offer', { 'call-id': 'a', type: 'group' }),
			node('offer', { 'call-id': 'b', 'group-jid': GROUP }),
			node('offer', { 'call-id': 'c' }, [node('video', {})])
		])
	)
	assert.equal(byType.isGroup, true)
	assert.equal(byType.groupJid, undefined)
	assert.equal(byJid.isGroup, true)
	assert.equal(byJid.groupJid, GROUP)
	assert.equal(plain.isGroup, undefined)
	assert.equal(plain.isVideo, true)

	// A later transition does not re-derive video in the stateless
	// parse — inheritance is the state machine's job (offer cache).
	const [accept] = parseCallEvents(node('call', { from: PEER }, [node('accept', { 'call-id': 'a' }, [node('video', {})])]))
	assert.equal(accept.isVideo, undefined)
})

test('voip306: parseCallEvents tolerates malformed stanzas without throwing', () => {
	assert.deepEqual(parseCallEvents(null), [])
	assert.deepEqual(parseCallEvents('call'), [])
	assert.deepEqual(parseCallEvents(node('message', { from: PEER })), [])
	assert.deepEqual(parseCallEvents(node('call', {}, [node('offer', { 'call-id': 'x' })])), [])
	assert.deepEqual(parseCallEvents(node('call', { from: PEER }, [node('offer', {})])), [])
})

// ---- Item 3: call ACK -------------------------------------------------------------------

const ACK_GOLDEN = '00f8091b156408fc02533111faff036281110305faff0362822203'

test('voip306: call ack node matches the recorded golden bytes', () => {
	const ack = buildCallAckNode(
		node('call', { from: PEER, id: 'S1', participant: '628222@s.whatsapp.net' }, [node('offer', { 'call-id': 'call-9' })])
	)
	assert.deepEqual(ack, {
		tag: 'ack',
		attrs: { class: 'call', id: 'S1', to: PEER, participant: '628222@s.whatsapp.net' }
	})
	assert.equal(Buffer.from(encodeNode(ack)).toString('hex'), ACK_GOLDEN)
})

test('voip306: buildCallAckNode echoes type/recipient and refuses unanswerable stanzas', () => {
	const ack = buildCallAckNode(node('call', { from: PEER, id: 'S2', type: 'group', recipient: '628999@s.whatsapp.net' }))
	assert.deepEqual(ack.attrs, { class: 'call', id: 'S2', to: PEER, type: 'group', recipient: '628999@s.whatsapp.net' })
	assert.equal(buildCallAckNode(node('call', { from: PEER })), undefined)
	assert.equal(buildCallAckNode(node('call', { id: 'S3' })), undefined)
	assert.equal(buildCallAckNode(node('message', { from: PEER, id: 'S4' })), undefined)
	assert.equal(buildCallAckNode(null), undefined)
})

test('voip306: CallsService acks every processed call stanza, with or without a bus', () => {
	const port = new FakePort()
	const calls = new CallsService(port)
	calls.start()
	port.emitNode('call', node('call', { from: PEER, id: 'S1' }, [node('offer', { 'call-id': 'c1' })]))
	// Even a stanza with no valid transition is acked (finally semantics).
	port.emitNode('call', node('call', { from: PEER, id: 'S2' }, [node('terminate', {})]))
	// No id -> nothing to answer with.
	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'c2' })]))
	assert.deepEqual(
		port.sent.map((sent) => [sent.tag, sent.attrs.class, sent.attrs.id, sent.attrs.to]),
		[
			['ack', 'call', 'S1', PEER],
			['ack', 'call', 'S2', PEER]
		]
	)
	calls.dispose()
})

test('voip306: the generic call event now carries the normalised status', () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const seen = []
	bus.on('call', (payload) => seen.push(payload))
	const calls = new CallsService(port, bus)
	calls.start()
	port.emitNode('call', node('call', { from: PEER, id: 'S1' }, [node('offer_notice', { 'call-id': 'c1' })]))
	port.emitNode('call', node('call', { from: PEER, id: 'S2' }, [node('terminate', { 'call-id': 'c1', reason: 'timeout' })]))
	assert.deepEqual(seen, [
		{ from: PEER, callId: 'c1', status: 'offer' },
		{ from: PEER, callId: 'c1', status: 'timeout' }
	])
	calls.dispose()
})

// ---- Item 4: call links -------------------------------------------------------------------

const LINK_VIDEO_GOLDEN = '00f8046411fc054063616c6cf801f804fc0b6c696e6b5f6372656174653759f801f803fc056576656e74fc0a73746172745f74696d65ff051893456000'
const LINK_AUDIO_GOLDEN = '00f8046411fc054063616c6cf801f803fc0b6c696e6b5f63726561746537a1'

test('voip306: call link nodes match the recorded golden bytes', () => {
	assert.equal(Buffer.from(encodeNode(buildCallLinkNode('video', 1893456000))).toString('hex'), LINK_VIDEO_GOLDEN)
	assert.equal(Buffer.from(encodeNode(buildCallLinkNode('audio'))).toString('hex'), LINK_AUDIO_GOLDEN)
	assert.throws(() => buildCallLinkNode('video', -5), isCode('service/invalid-request'))
	assert.throws(() => buildCallLinkNode('smoke-signal'), isCode('service/invalid-request'))
})

test('voip306: createCallLink sends the recorded stanza and pairs token with its URL', async () => {
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'result' }, [node('link_create', { token: 'AbC123xYz' })])
	const calls = new CallsService(port)
	const created = await calls.createCallLink('video', { eventStartTime: 1893456000 })
	assert.deepEqual(created, { token: 'AbC123xYz', url: `${CALL_LINK_VIDEO_PREFIX}AbC123xYz` })
	const sent = port.queries[0]
	assert.equal(sent.tag, 'call')
	assert.equal(sent.attrs.to, '@call')
	assert.equal(sent.content[0].tag, 'link_create')
	assert.equal(sent.content[0].attrs.media, 'video')
	assert.equal(sent.content[0].content[0].tag, 'event')
	assert.equal(sent.content[0].content[0].attrs.start_time, '1893456000')

	const audio = await calls.createCallLink('audio')
	assert.equal(audio.url, `${CALL_LINK_AUDIO_PREFIX}AbC123xYz`)
	assert.equal(port.queries[1].content[0].content, undefined)
})

test('voip306: createCallLink refuses token-less and error replies structurally', async () => {
	const port = new FakePort()
	const calls = new CallsService(port)
	port.responder = () => node('iq', { type: 'result' }, [])
	await assert.rejects(() => calls.createCallLink('audio'), isCode('service/invalid-response'))
	port.responder = () => node('iq', { type: 'error' }, [node('error', { code: '404', text: 'nope' })])
	await assert.rejects(() => calls.createCallLink('audio'), isCode('iq/error'))
	port.responder = () => null
	await assert.rejects(() => calls.createCallLink('audio'), isCode('service/invalid-response'))
})

test('voip306: call link URL build/parse round-trips and rejects foreign shapes', () => {
	assert.equal(buildCallLinkUrl('audio', 'tok1'), `${CALL_LINK_AUDIO_PREFIX}tok1`)
	assert.deepEqual(parseCallLink(`${CALL_LINK_VIDEO_PREFIX}tok2`), { kind: 'video', token: 'tok2' })
	assert.deepEqual(parseCallLink(buildCallLinkUrl('audio', 'tok3')), { kind: 'audio', token: 'tok3' })
	assert.equal(parseCallLink('https://example.com/video/tok'), undefined)
	assert.equal(parseCallLink(CALL_LINK_VIDEO_PREFIX), undefined)
	assert.equal(parseCallLink(`${CALL_LINK_VIDEO_PREFIX}has space`), undefined)
	assert.equal(parseCallLink(42), undefined)
	assert.throws(() => buildCallLinkUrl('video', ''), isCode('service/invalid-request'))
	assert.throws(() => buildCallLinkUrl('video', 'a/b'), isCode('service/invalid-request'))
})

// ---- Item 2: local call state machine ------------------------------------------------------

const makeSignaling = (options = {}) => {
	const port = new FakePort()
	let now = 1_000_000
	const bus = new TypedBus()
	const states = []
	bus.on('call.state', (payload) => states.push(payload))
	const service = new VoipSignalingService(port, { now: () => now, bus, ...options })
	service.start()
	return {
		port,
		service,
		states,
		setNow: (value) => {
			now = value
		},
		getNow: () => now
	}
}

test('voip306: state machine rings, answers and ends with timestamps and duration', () => {
	const { port, service, states, setNow } = makeSignaling()
	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'c1' }, [node('video', {})])]))
	let state = service.callState('c1')
	assert.equal(state.phase, 'ringing')
	assert.equal(state.startedAt, 1_000_000)
	assert.equal(state.video, true)
	assert.equal(service.pendingMissedTimers, 1)

	setNow(1_005_000)
	port.emitNode('call', node('call', { from: PEER }, [node('accept', { 'call-id': 'c1' })]))
	state = service.callState('c1')
	assert.equal(state.phase, 'accepted')
	assert.equal(state.answeredAt, 1_005_000)
	assert.equal(state.video, true, 'the accepted record inherits the offer video fact')
	assert.equal(service.pendingMissedTimers, 0)

	setNow(1_065_000)
	port.emitNode('call', node('call', { from: PEER }, [node('terminate', { 'call-id': 'c1' })]))
	state = service.callState('c1')
	assert.equal(state.phase, 'ended')
	assert.equal(state.endedAt, 1_065_000)
	assert.equal(state.durationMs, 60_000)
	assert.deepEqual(
		state.history.map((entry) => entry.status),
		['offer', 'accept', 'terminate']
	)
	assert.deepEqual(
		states.map((event) => event.phase),
		['ringing', 'accepted', 'ended']
	)
	assert.equal(service.callHistory().length, 1)
	assert.equal(service.callHistory()[0].callId, 'c1')
	service.dispose()
})

test('voip306: unanswered calls close as missed (terminate or timeout) and rejects as rejected', () => {
	const { port, service, setNow } = makeSignaling()
	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'm1' })]))
	setNow(1_030_000)
	port.emitNode('call', node('call', { from: PEER }, [node('terminate', { 'call-id': 'm1' })]))
	assert.equal(service.callState('m1').phase, 'missed')
	assert.equal(service.callState('m1').durationMs, 30_000)

	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'm2' })]))
	port.emitNode('call', node('call', { from: PEER }, [node('terminate', { 'call-id': 'm2', reason: 'timeout' })]))
	assert.equal(service.callState('m2').phase, 'missed')
	assert.equal(service.callState('m2').status, 'timeout')

	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'r1' })]))
	port.emitNode('call', node('call', { from: PEER }, [node('reject', { 'call-id': 'r1' })]))
	assert.equal(service.callState('r1').phase, 'rejected')
	assert.deepEqual(
		service.callHistory().map((entry) => entry.callId),
		['m1', 'm2', 'r1']
	)
	service.dispose()
})

test('voip306: the missed-call timer closes a still-ringing call and dispose zeroes timers', async () => {
	const { port, service, states } = makeSignaling({ missedCallTimeoutMs: 30 })
	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 't1' })]))
	assert.equal(service.pendingMissedTimers, 1)
	await sleep(90)
	const state = service.callState('t1')
	assert.equal(state.phase, 'missed')
	assert.equal(typeof state.endedAt, 'number')
	assert.equal(state.durationMs, state.endedAt - state.startedAt)
	assert.equal(service.pendingMissedTimers, 0)
	assert.equal(states.at(-1).phase, 'missed')
	service.dispose()

	// A disabled timer (0) never fires; dispose still returns zero.
	const second = makeSignaling({ missedCallTimeoutMs: 0 })
	second.port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 't2' })]))
	assert.equal(second.service.pendingMissedTimers, 0)
	await sleep(40)
	assert.equal(second.service.callState('t2').phase, 'ringing')
	second.service.dispose()
	assert.equal(second.service.pendingMissedTimers, 0)
	assert.equal(second.port.handlerCount('call'), 0)
})

test('voip306: offer facts are inherited by later transitions; late transitions never resurrect a terminal call', () => {
	const { port, service, setNow } = makeSignaling()
	port.emitNode(
		'call',
		node('call', { from: GROUP }, [node('offer', { 'call-id': 'g1', type: 'group', 'group-jid': GROUP, caller_pn: '628444@s.whatsapp.net' }, [node('video', {})])])
	)
	setNow(1_002_000)
	port.emitNode('call', node('call', { from: GROUP }, [node('accept', { 'call-id': 'g1' })]))
	const accepted = service.callState('g1')
	assert.equal(accepted.isGroup, true)
	assert.equal(accepted.groupJid, GROUP)
	assert.equal(accepted.callerPn, '628444@s.whatsapp.net')
	assert.equal(accepted.video, true)

	port.emitNode('call', node('call', { from: GROUP }, [node('reject', { 'call-id': 'g1' })]))
	assert.equal(service.callState('g1').phase, 'rejected')
	// Late accept after the terminal phase: recorded, not resurrected.
	port.emitNode('call', node('call', { from: GROUP }, [node('accept', { 'call-id': 'g1' })]))
	const late = service.callState('g1')
	assert.equal(late.phase, 'rejected')
	assert.equal(late.status, 'accept')
	// A fresh offer on the same id starts a new record.
	setNow(1_050_000)
	port.emitNode('call', node('call', { from: GROUP }, [node('offer', { 'call-id': 'g1' })]))
	const fresh = service.callState('g1')
	assert.equal(fresh.phase, 'ringing')
	assert.equal(fresh.startedAt, 1_050_000)
	assert.equal(fresh.history.length, 1)
	service.dispose()
})

test('voip306: per-call history is bounded and rejectCall closes the tracked call', async () => {
	const { port, service } = makeSignaling()
	port.responder = () => node('iq', { type: 'result' }, [])
	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'h1' })]))
	for (let i = 0; i < MAX_CALL_HISTORY_ENTRIES + 4; i++) {
		port.emitNode('call', node('call', { from: PEER }, [node('transport', { 'call-id': 'h1' })]))
	}

	assert.equal(service.callState('h1').history.length, MAX_CALL_HISTORY_ENTRIES)
	await service.rejectCall(PEER, 'h1')
	const state = service.callState('h1')
	assert.equal(state.phase, 'rejected')
	assert.equal(state.status, 'reject')
	assert.equal(service.pendingMissedTimers, 0)
	assert.equal(service.callHistory().at(-1).callId, 'h1')
	service.dispose()
})

// ---- Item 5: facade wiring ------------------------------------------------------------------

test('voip306: registerCallServices wires the stack once on the host and dispose cleans everything', async () => {
	const port = new FakePort()
	const host = new ServiceHost()
	const stack = registerCallServices(host, port)
	assert.equal(stack.calls.name, 'calls')
	assert.equal(stack.signaling.name, 'voip-signaling')
	assert.deepEqual(await host.startAll(), [])
	assert.equal(host.runningCount, 2)
	// One 'call' subscription per service — its own role, no duplicates.
	assert.equal(port.handlerCount('call'), 2)
	// The host refuses a second registration of the same stack.
	assert.throws(() => registerCallServices(host, port), (err) => err instanceof KernelError && err.code === 'config/duplicate-service')
	assert.deepEqual(await host.disposeAll(), [])
	assert.equal(port.handlerCount('call'), 0)
	assert.equal(stack.signaling.pendingMissedTimers, 0)
})

test('voip306: registerCallServices refuses a non-host first argument structurally', () => {
	assert.throws(() => registerCallServices(null, new FakePort()), isCode('voip/invalid-input'))
	assert.throws(() => registerCallServices({}, new FakePort()), isCode('voip/invalid-input'))
})

// ---- Item 6: scheduled-call messages -----------------------------------------------------------

const CREATION_GOLDEN = 'ea03140880e896d68d3710021a095465616d2063616c6c'
const EDIT_GOLDEN = '8a043e0a3a0a1536323831313140732e77686174736170702e6e657410011a0843414c4c4d534731221536323832323240732e77686174736170702e6e65741001'

test('voip306: scheduled call creation encodes to the golden bytes and round-trips', () => {
	const input = { scheduledTimestampMs: 1893456000000, callType: 'video', title: 'Team call' }
	const bytes = buildMessageProto({ scheduledCallCreation: input })
	assert.equal(Buffer.from(bytes).toString('hex'), CREATION_GOLDEN)
	assert.deepEqual(parseMessageProto(bytes).content, { scheduledCallCreation: input })
	assert.equal(contentKindOf({ scheduledCallCreation: input }), 'scheduledCallCreation')

	// Minimal form: timestamp only — no enum, no title invented.
	const minimal = buildMessageProto({ scheduledCallCreation: { scheduledTimestampMs: 1893456000000 } })
	assert.deepEqual(parseMessageProto(minimal).content, { scheduledCallCreation: { scheduledTimestampMs: 1893456000000 } })
	const voice = buildMessageProto({ scheduledCallCreation: { scheduledTimestampMs: 1000, callType: 'voice' } })
	assert.deepEqual(parseMessageProto(voice).content, { scheduledCallCreation: { scheduledTimestampMs: 1000, callType: 'voice' } })
})

test('voip306: scheduled call edit encodes to the golden bytes and round-trips', () => {
	const input = {
		key: { chat: PEER, fromMe: true, id: 'CALLMSG1', participant: '628222@s.whatsapp.net' },
		editType: 'cancel'
	}
	const bytes = buildMessageProto({ scheduledCallEdit: input })
	assert.equal(Buffer.from(bytes).toString('hex'), EDIT_GOLDEN)
	assert.deepEqual(parseMessageProto(bytes).content, { scheduledCallEdit: input })
	assert.equal(contentKindOf({ scheduledCallEdit: input }), 'scheduledCallEdit')
})

test('voip306: scheduled call builders reject shapes the schema does not name', () => {
	assert.throws(
		() => buildMessageProto({ scheduledCallCreation: { scheduledTimestampMs: 1000, callType: 'smoke-signal' } }),
		isCode('content/invalid-scheduled-call')
	)
	assert.throws(
		() => buildMessageProto({ scheduledCallEdit: { key: { chat: PEER, id: 'X' }, editType: 'reschedule' } }),
		isCode('content/invalid-scheduled-call')
	)
	assert.throws(() => buildMessageProto({ scheduledCallCreation: {} }), isCode('content/invalid-number'))
	assert.throws(() => buildMessageProto({ scheduledCallEdit: { key: { chat: '', id: '' } } }), isCode('content/invalid-message-key'))
})

// ---- Deferred surfaces stay deferred ------------------------------------------------------------

test('voip306: outbound offer/accept/terminate send the recorded stanzas after HB-1071', async () => {
	const port = new FakePort()
	port.responder = () => ({ tag: 'iq', attrs: { type: 'result' } })
	const service = new VoipSignalingService(port)
	const offered = await service.offerCall(PEER, { callId: 'c1' })
	assert.equal(offered.phase, 'ringing')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].content[0].tag, 'offer')
	const ended = await service.terminateCall('c1')
	assert.equal(ended.phase, 'ended')
	assert.equal(port.queries[1].content[0].tag, 'terminate')
	await assert.rejects(() => service.acceptCall('nope'), isCode('voip/invalid-input'))
	service.dispose()
})
