// fix325-g2-calls.test.mjs — batch 3.0.25 G2 items
// 91 (HB-1070 stanza hook + status), 164 (HB-899 add.18
// lifecycle), 165 (HB-676 add.129 bus snapshot), 166 (HB-1004
// add.293 revoked/pinned tags), 167 (HB-897 add.9 strict
// values), 168 (HB-1035 add.28 guard ack), 170 (HB-897 add.10
// link startTime), 201 (HB-1018 add.102 reject binding), 204
// (HB-729 add.25 options verdicts), 222 calls facet (HB-676
// add.132 ack settle).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import {
	AntiTeleGuard,
	CallsService,
	buildCallLinkNode,
	parseCallEvents
} from '../dist/esm/services/calls.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const ME = '628111@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const GROUP = '120363111@g.us'
const isInvalidRequest = (err) => err?.code === 'service/invalid-request'

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.sendImpl = null
		this.meId = ME
		this.stateValue = 'registered'
		this.onNodeImpl = null
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
		return this.sendImpl ? this.sendImpl(sentNode) : undefined
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (this.responder) {
			return this.responder(queriedNode)
		}

		return node('iq', { type: 'result' })
	}

	onNode(tag, handler) {
		if (this.onNodeImpl) {
			return this.onNodeImpl(tag, handler)
		}

		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, stanza) {
		for (const handler of this.handlers.get(tag) ?? []) {
			handler(stanza)
		}
	}

	state() {
		return this.stateValue
	}

	creds() {
		return { me: { id: this.meId } }
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const offerStanza = (attrs = {}, offerAttrs = {}, offerContent) =>
	node('call', { from: PEER, id: 'STANZA-1', ...attrs }, [node('offer', { 'call-id': 'CALL-1', 'call-creator': PEER, ...offerAttrs }, offerContent)])

test('item 91: a handled stanza hook skips parse, emit and the generic ack', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('call', (payload) => events.push(payload))
	const calls = new CallsService(port, bus)
	calls.setCallStanzaHandler(() => ({ ack: 'handled' }))
	calls.start()
	port.emitNode('call', offerStanza())
	await flush()
	assert.equal(events.length, 0)
	assert.equal(port.sent.length, 0, 'the handler owns the ack')
	calls.setCallStanzaHandler(() => {
		throw new Error('hook boom')
	})
	port.emitNode('call', offerStanza())
	await flush()
	assert.equal(events.length, 1, 'a failing hook falls back to parse + ack')
	assert.equal(port.sent.length, 1)
	assert.equal(port.sent[0].tag, 'ack')
	calls.dispose()
})

test('item 91: getStatus maps the session state for host plugins', () => {
	const port = new FakePort()
	const calls = new CallsService(port)
	assert.equal(calls.getStatus(), 'open')
	port.stateValue = 'handshake'
	assert.equal(calls.getStatus(), 'connecting')
	port.stateValue = 'closed'
	assert.equal(calls.getStatus(), 'closed')
	assert.throws(() => calls.setCallStanzaHandler(42), isInvalidRequest)
})

test('item 164: a non-function unsubscribe handle refuses structured and silences the registration', () => {
	const port = new FakePort()
	const handlers = []
	port.onNodeImpl = (tag, handler) => {
		handlers.push(handler)
		return 42
	}
	const bus = new TypedBus()
	const events = []
	bus.on('call', (payload) => events.push(payload))
	const calls = new CallsService(port, bus)
	assert.throws(() => calls.start(), isInvalidRequest)
	handlers[0](offerStanza())
	assert.equal(events.length, 0, 'the stranded registration stays inert')
})

test('item 164: a throwing unsubscribe does not wedge the restart', () => {
	const port = new FakePort()
	let releaseThrows = true
	port.onNodeImpl = (tag, handler) => {
		port.handlers.set(tag, new Set([handler]))
		return () => {
			if (releaseThrows) {
				throw new Error('release boom')
			}
		}
	}
	const calls = new CallsService(port)
	calls.start()
	assert.throws(() => calls.dispose(), isInvalidRequest)
	releaseThrows = false
	calls.start()
	calls.dispose()
})

test('item 165: the bus emit slot is snapshotted — a revoked emit after construction loses only the event', async () => {
	const port = new FakePort()
	const events = []
	const bus = {
		emit(event, payload) {
			events.push(payload)
		}
	}
	const calls = new CallsService(port, bus)
	bus.emit = () => {
		throw new Error('late emit boom')
	}
	calls.start()
	port.emitNode('call', offerStanza())
	await flush()
	assert.equal(events.length, 1, 'the construction-time emit answers, not the flipped slot')
	assert.equal(port.sent.length, 1, 'the ack still departs')
	calls.dispose()
})

test('item 166: parseCallEvents never throws on a revoked node and pins child tags', () => {
	const { proxy, revoke } = Proxy.revocable(node('call', { from: PEER }, []), {})
	revoke()
	assert.deepEqual(parseCallEvents(proxy), [])
	let reads = 0
	const flipping = node('call', { from: PEER }, [
		{
			get tag() {
				reads += 1
				return reads === 1 ? 'offer' : 'terminate'
			},
			attrs: { 'call-id': 'CALL-9' },
			content: [node('video')]
		}
	])
	const events = parseCallEvents(flipping)
	assert.equal(events.length, 1)
	assert.equal(events[0].status, 'offer', 'the pinned tag decides, not the flipped re-read')
	assert.equal(events[0].isVideo, true)
})

test('item 167: parseCallEvents binds identities and parses t/latency/offline strictly', () => {
	assert.deepEqual(parseCallEvents(node('call', { from: ' ' }, [node('offer', { 'call-id': 'C1' })])), [])
	const events = parseCallEvents(
		node('call', { from: PEER, offline: 'false', t: '0x10' }, [
			node('relaylatency', { 'call-id': 'C2', latency: '12x', caller_pn: '120363111@g.us' }),
			node('offer', { 'call-id': 'C3', type: 'group', 'group-jid': 'not a group' })
		])
	)
	assert.equal(events.length, 2)
	assert.equal(events[0].offline, false, 'offline="false" is not offline')
	assert.equal(events[0].date, undefined, 'a hex t states no date')
	assert.equal(events[0].latencyMs, undefined, 'a suffixed latency states no latency')
	assert.equal(events[0].callerPn, undefined, 'a group caller_pn is omitted')
	assert.equal(events[1].isGroup, true)
	assert.equal(events[1].groupJid, undefined, 'a ghost group-jid is omitted')
	const capped = parseCallEvents(
		node('call', { from: PEER }, Array.from({ length: 300 }, (_, i) => node('offer', { 'call-id': `C${i}` })))
	)
	assert.equal(capped.length, 256, 'the per-stanza event cap holds')
})

test('item 168: AntiTeleGuard acks after a successful reject and after a video skip, withholds on reject failure', async () => {
	const port = new FakePort()
	const guard = new AntiTeleGuard(port)
	guard.start()
	port.emitNode('call', offerStanza())
	await flush()
	assert.equal(port.queries.length, 1, 'the reject departed')
	assert.equal(port.sent.length, 1, 'the stanza is acked after the reject')
	assert.equal(port.sent[0].tag, 'ack')
	guard.dispose()

	const videoPort = new FakePort()
	const videoGuard = new AntiTeleGuard(videoPort, undefined, { rejectVideo: false })
	videoGuard.start()
	videoPort.emitNode('call', offerStanza({}, {}, [node('video')]))
	await flush()
	assert.equal(videoPort.queries.length, 0, 'the video offer is skipped')
	assert.equal(videoPort.sent.length, 1, 'the skipped stanza is still acked')
	videoGuard.dispose()

	const failPort = new FakePort()
	failPort.responder = () => {
		throw new Error('query boom')
	}
	const failGuard = new AntiTeleGuard(failPort)
	failGuard.start()
	failPort.emitNode('call', offerStanza())
	await flush()
	assert.equal(failPort.sent.length, 0, 'a failed reject withholds the ack so redelivery retries')
	failGuard.dispose()
})

test('item 170: buildCallLinkNode refuses fractional and exponential start times structured', () => {
	assert.throws(() => buildCallLinkNode('audio', 0.5), isInvalidRequest)
	assert.throws(() => buildCallLinkNode('audio', 1e21), isInvalidRequest)
	assert.throws(() => buildCallLinkNode(Object.create(null)), isInvalidRequest)
	const ok = buildCallLinkNode('video', 1_700_000_000)
	assert.equal(ok.content[0].content[0].attrs.start_time, '1700000000')
})

test('item 201: rejectCall binds target, call id and the own identity', async () => {
	const port = new FakePort()
	const calls = new CallsService(port)
	await assert.rejects(() => calls.rejectCall(GROUP, 'CALL-1'), isInvalidRequest)
	await assert.rejects(() => calls.rejectCall(PEER, ' '), isInvalidRequest)
	port.meId = '628111:3@s.whatsapp.net'
	const calls2 = new CallsService(port)
	const reject = calls2.buildRejectNode('628111:2@s.whatsapp.net', 'CALL-1')
	assert.equal(reject.attrs.from, ME, 'the device-form own id canonicalises')
	assert.equal(reject.attrs.to, PEER)
	port.meId = 'not an identity'
	const calls3 = new CallsService(port)
	assert.throws(() => calls3.buildRejectNode(PEER, 'CALL-1'), (err) => err?.code === 'service/not-authenticated')
})

test('item 204: call-link and guard options take record/key/type verdicts', async () => {
	const port = new FakePort()
	const calls = new CallsService(port)
	await assert.rejects(() => calls.createCallLink('audio', []), isInvalidRequest)
	await assert.rejects(() => calls.createCallLink('audio', { eventStarttime: 5 }), isInvalidRequest)
	await assert.rejects(() => calls.createCallLink('audio', { timeoutMs: -1 }), isInvalidRequest)
	assert.throws(() => new AntiTeleGuard(new FakePort(), undefined, { enabled: 'false' }), isInvalidRequest)
	assert.throws(() => new AntiTeleGuard(new FakePort(), undefined, { bogus: true }), isInvalidRequest)
	assert.throws(() => new AntiTeleGuard(new FakePort(), undefined, { cooldownMs: -5 }), isInvalidRequest)
	assert.throws(() => new AntiTeleGuard(new FakePort(), undefined, { autoReplyText: '  ' }), isInvalidRequest)
	const guard = new AntiTeleGuard(new FakePort(), undefined, { enabled: false })
	guard.dispose()
})

test('item 222: an async ack send rejection settles without an unhandled rejection', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		const port = new FakePort()
		port.sendImpl = () => Promise.reject(new Error('ack boom'))
		const calls = new CallsService(port, new TypedBus())
		calls.start()
		port.emitNode('call', offerStanza())
		await flush()
		assert.deepEqual(unhandled, [])
		calls.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})
