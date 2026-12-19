// Phase 2 tests for D-1488-A (VoIP), D-1488-B (voice recognition)
// and D-1488-C (username).
//
// Catalog-first (invariant D): the entries and golden vectors live
// in spec/catalog-fragments/p2-voip.md, written before the modules.
// Honesty note (same as the fragment): the recorded facts are ONLY
// the <call> transition/reject pattern already in calls.ts and the
// USync pattern already in contacts.ts. Everything else — outbound
// offer/accept/terminate stanzas, the relay wire protocol, media
// frame formats, a media engine, any voice-recognition protocol,
// username set/claim, exact server username rules — is NOT
// recorded, so these tests prove the local contracts (recorded
// shapes byte-for-byte, injected-port behaviour, structured
// DEFERRED errors) and never a fabricated wire claim.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	MAX_CALL_FRAME_BYTES,
	MAX_TRACKED_CALLS,
	MediaFeeder,
	VOIP_DEFERRED_WIRE_SURFACES,
	VoipSignalingService,
	parseCallTransitions
} from '../dist/esm/services/voip.js'
import {
	MAX_VOICE_AUDIO_BYTES,
	VoiceRecognitionService
} from '../dist/esm/services/voice-recognition.js'
import {
	MAX_USERNAME_QUERY_USERS,
	USERNAME_MAX_LENGTH,
	UsernameService,
	buildUsernameQueryNode,
	isUsernameFormatValid,
	parseUsernameList,
	validateUsernameFormat
} from '../dist/esm/services/username.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const rejectsCode = (code) => async (promise) => {
	await assert.rejects(promise, isCode(code))
}

const ME = '628111@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'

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

// ---- D-1488-A: recorded reject shape ------------------------------------------------

const REJECT_GOLDEN = '00f8066406faff036281110311faff0362811103f801f807ed0068fc0663616c6c2d3147faff0362811103412d'

test('voip: reject node built by the signaling layer encodes to the recorded golden bytes', () => {
	const service = new VoipSignalingService(new FakePort())
	const reject = service.buildRejectNode(PEER, 'call-1')
	assert.equal(Buffer.from(encodeNode(reject)).toString('hex'), REJECT_GOLDEN)
	assert.throws(() => service.buildRejectNode('', 'call-1'), isCode('voip/invalid-input'))
	assert.throws(() => service.buildRejectNode(PEER, ''), isCode('voip/invalid-input'))
})

test('voip: rejectCall sends the recorded stanza through query and validates the reply', async () => {
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'result' })
	const service = new VoipSignalingService(port)
	await service.rejectCall(PEER, 'call-1')
	assert.equal(port.queries.length, 1)
	assert.equal(Buffer.from(encodeNode(port.queries[0])).toString('hex'), REJECT_GOLDEN)

	const errPort = new FakePort()
	errPort.responder = () => node('iq', { type: 'error' }, [node('error', { code: '404', text: 'no such call' })])
	const errService = new VoipSignalingService(errPort)
	await rejectsCode('iq/error')(errService.rejectCall(PEER, 'call-1'))
})

// ---- D-1488-A: recorded inbound transition parse ---------------------------------------

const OFFER_GOLDEN = '00f8046406faff0362811103f801f806ec1c68fc0663616c6c2d3947faff0362811103f801f80159'

test('voip: offer golden vector decodes and parses to exactly one video transition', () => {
	const stanza = decodeNode(Buffer.from(OFFER_GOLDEN, 'hex'))
	assert.deepEqual(parseCallTransitions(stanza), [{ from: PEER, callId: 'call-9', status: 'offer', video: true }])
})

test('voip: parse ignores malformed stanzas and call-id-less children without throwing', () => {
	assert.deepEqual(parseCallTransitions(null), [])
	assert.deepEqual(parseCallTransitions('call'), [])
	assert.deepEqual(parseCallTransitions(node('message', { from: PEER })), [])
	assert.deepEqual(parseCallTransitions(node('call', {}, [node('offer', { 'call-id': 'x' })])), [])
	assert.deepEqual(
		parseCallTransitions(node('call', { from: PEER }, [node('offer', {}), node('terminate', { 'call-id': 'c2' })])),
		[{ from: PEER, callId: 'c2', status: 'terminate' }]
	)
})

test('voip: signaling service tracks transitions, and dispose zeroes listeners and registry', () => {
	const port = new FakePort()
	const seen = []
	const service = new VoipSignalingService(port, { onTransition: (t) => seen.push(t) })
	service.start()
	service.start()
	assert.equal(port.handlerCount('call'), 1)
	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'c1' }, [node('video', {})])]))
	port.emitNode('call', node('call', { from: PEER }, [node('accept', { 'call-id': 'c1' })]))
	assert.equal(seen.length, 2)
	// Batch C: the tracked record is now the state-machine snapshot
	// (phase + local timestamps + bounded history ride along).
	const state = service.callState('c1')
	assert.equal(state.callId, 'c1')
	assert.equal(state.peer, PEER)
	assert.equal(state.status, 'accept')
	assert.equal(state.phase, 'accepted')
	assert.equal(state.video, true)
	assert.equal(state.sequence, 2)
	assert.equal(typeof state.startedAt, 'number')
	assert.equal(state.answeredAt, state.history[1].at)
	assert.deepEqual(
		state.history.map((entry) => entry.status),
		['offer', 'accept']
	)
	assert.equal(service.trackedCallCount, 1)
	service.dispose()
	assert.equal(port.handlerCount('call'), 0)
	assert.equal(service.trackedCallCount, 0)
	assert.equal(service.callState('c1'), undefined)
})

test('voip: tracked-call registry is bounded at the recorded local cap', () => {
	const port = new FakePort()
	const service = new VoipSignalingService(port)
	service.start()
	for (let i = 0; i < MAX_TRACKED_CALLS + 5; i++) {
		port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': `c${i}` })]))
	}

	assert.equal(service.trackedCallCount, MAX_TRACKED_CALLS)
	service.dispose()
})

// ---- D-1488-A: DEFERRED outbound surfaces ---------------------------------------------------

test('voip: outbound offer/accept/terminate send the recorded transition stanzas (HB-1071)', async () => {
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'result' })
	const service = new VoipSignalingService(port)
	const offered = await service.offerCall(PEER, { callId: 'c1' })
	assert.equal(offered.phase, 'ringing')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].content[0].tag, 'offer')
	assert.equal(port.queries[0].content[0].attrs['call-id'], 'c1')
	assert.equal(port.queries[0].content[0].attrs['call-creator'], ME)
	const ended = await service.terminateCall('c1')
	assert.equal(ended.phase, 'ended')
	assert.equal(port.queries[1].content[0].tag, 'terminate')
	await rejectsCode('voip/invalid-input')(service.acceptCall('nope'))
	await rejectsCode('voip/invalid-input')(service.terminateCall('nope'))
	assert.ok(!VOIP_DEFERRED_WIRE_SURFACES.includes('outbound-offer-stanza'))
	assert.ok(VOIP_DEFERRED_WIRE_SURFACES.includes('relay-transport-wire-protocol'))
	assert.ok(VOIP_DEFERRED_WIRE_SURFACES.includes('media-engine-implementation'))
	service.dispose()
})

// ---- D-1488-A: media engine + feeder ports ------------------------------------------------------

class FakeEngine {
	constructor() {
		this.started = []
		this.stopped = []
	}

	async startCall(callId, kind) {
		this.started.push([callId, kind])
	}

	async stopCall(callId) {
		this.stopped.push(callId)
	}
}

test('voip: media engine is an injected port — absent engine fails structurally, present engine is driven', async () => {
	const bare = new VoipSignalingService(new FakePort())
	await rejectsCode('voip/engine-not-configured')(bare.startMedia('c1', 'audio'))
	assert.equal(await bare.stopMedia('c1'), false)
	assert.throws(() => bare.feederFor('c1', 'audio'), isCode('voip/relay-not-configured'))

	const engine = new FakeEngine()
	const service = new VoipSignalingService(new FakePort(), { engine })
	await service.startMedia('c1', 'video')
	assert.deepEqual(engine.started, [['c1', 'video']])
	assert.equal(await service.stopMedia('c1'), true)
	assert.deepEqual(engine.stopped, ['c1'])
	await rejectsCode('voip/invalid-input')(service.startMedia('c1', 'data'))
})

class FakeRelay {
	constructor() {
		this.frames = []
		this.failWith = null
	}

	async sendFrame(callId, kind, frame) {
		if (this.failWith) {
			throw this.failWith
		}

		this.frames.push([callId, kind, frame])
	}
}

const sourceOf = (frames) => {
	let index = 0
	return {
		async nextFrame() {
			return frames[index++]
		}
	}
}

test('voip: feeder pumps opaque frames source -> relay and reports the count', async () => {
	const relay = new FakeRelay()
	const feeder = new MediaFeeder(relay, 'c1', 'audio')
	const frames = [new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])]
	assert.equal(await feeder.pump(sourceOf(frames)), 3)
	assert.deepEqual(
		relay.frames.map(([callId, kind]) => [callId, kind]),
		[
			['c1', 'audio'],
			['c1', 'audio'],
			['c1', 'audio']
		]
	)
	assert.equal(relay.frames[1][2], frames[1], 'frames pass through untouched (opaque)')
	// The caller's bound is honoured.
	const relay2 = new FakeRelay()
	assert.equal(await new MediaFeeder(relay2, 'c2', 'video').pump(sourceOf(frames), 2), 2)
	assert.equal(relay2.frames.length, 2)
})

test('voip: feeder rejects oversize/empty frames before the relay and wraps relay failures', async () => {
	const relay = new FakeRelay()
	const feeder = new MediaFeeder(relay, 'c1', 'video')
	await rejectsCode('voip/frame-too-large')(feeder.pump(sourceOf([new Uint8Array(MAX_CALL_FRAME_BYTES + 1)])))
	assert.equal(relay.frames.length, 0, 'an oversize frame must never reach the relay')
	await rejectsCode('voip/invalid-frame')(feeder.pump(sourceOf([new Uint8Array(0)])))
	await rejectsCode('voip/invalid-frame')(feeder.pump(sourceOf(['not-bytes'])))
	assert.equal(relay.frames.length, 0)

	const failing = new FakeRelay()
	failing.failWith = new Error('socket gone')
	await rejectsCode('voip/relay-failed')(new MediaFeeder(failing, 'c1', 'audio').pump(sourceOf([new Uint8Array([1])])))

	assert.throws(() => new MediaFeeder(null, 'c1', 'audio'), isCode('voip/invalid-relay'))
	assert.throws(() => new MediaFeeder(relay, 'c1', 'data'), isCode('voip/invalid-input'))
})

test('voip: a disposed feeder pumps nothing; service dispose disposes its feeders', async () => {
	const relay = new FakeRelay()
	const service = new VoipSignalingService(new FakePort(), { relay })
	const feeder = service.feederFor('c9', 'audio')
	service.dispose()
	assert.equal(feeder.isDisposed, true)
	assert.equal(await feeder.pump(sourceOf([new Uint8Array([1])])), 0)
	assert.equal(relay.frames.length, 0)
})

test('voip: signaling service rejects a malformed session port structurally', () => {
	assert.throws(() => new VoipSignalingService(null), isCode('voip/invalid-port'))
	assert.throws(() => new VoipSignalingService({}), isCode('voip/invalid-port'))
})

// ---- D-1488-B: voice recognition port --------------------------------------------------------------

test('voice: without an injected engine, recognition is a structured not-configured error', async () => {
	const service = new VoiceRecognitionService()
	assert.equal(service.hasEngine, false)
	await rejectsCode('voice-recognition/engine-not-configured')(service.recognize({ audio: new Uint8Array([1, 2, 3]), sampleRate: 16_000 }))
	assert.throws(() => new VoiceRecognitionService({}), isCode('voice-recognition/invalid-engine'))
})

test('voice: a fake engine round-trips, and its confidence is sanitised into 0..1', async () => {
	const engine = {
		async recognize(input) {
			assert.equal(input.sampleRate, 16_000)
			return { text: 'halo dunia', confidence: 1.7, language: 'id' }
		}
	}
	const service = new VoiceRecognitionService(engine)
	assert.equal(service.hasEngine, true)
	assert.deepEqual(await service.recognize({ audio: new Uint8Array([9]), sampleRate: 16_000 }), {
		text: 'halo dunia',
		confidence: 1,
		language: 'id'
	})
})

test('voice: input is validated at the boundary before the engine is touched', async () => {
	let calls = 0
	const service = new VoiceRecognitionService({
		async recognize() {
			calls++
			return { text: 'x' }
		}
	})
	await rejectsCode('voice-recognition/invalid-input')(service.recognize({ audio: new Uint8Array(0), sampleRate: 16_000 }))
	await rejectsCode('voice-recognition/invalid-input')(service.recognize({ audio: new Uint8Array([1]), sampleRate: 100 }))
	await rejectsCode('voice-recognition/invalid-input')(service.recognize({ audio: new Uint8Array([1]), sampleRate: 16_000.5 }))
	await rejectsCode('voice-recognition/invalid-input')(service.recognize({ audio: new Uint8Array([1]), sampleRate: 16_000, language: 'x' }))
	await rejectsCode('voice-recognition/audio-too-large')(
		service.recognize({ audio: new Uint8Array(MAX_VOICE_AUDIO_BYTES + 1), sampleRate: 16_000 })
	)
	assert.equal(calls, 0)
})

test('voice: malformed engine output and engine failures are structured', async () => {
	const badResult = new VoiceRecognitionService({
		async recognize() {
			return { text: 42 }
		}
	})
	await rejectsCode('voice-recognition/invalid-engine-result')(badResult.recognize({ audio: new Uint8Array([1]), sampleRate: 8_000 }))

	const failing = new VoiceRecognitionService({
		async recognize() {
			throw new Error('engine exploded')
		}
	})
	await rejectsCode('voice-recognition/engine-failed')(failing.recognize({ audio: new Uint8Array([1]), sampleRate: 8_000 }))

	const structured = new VoiceRecognitionService({
		async recognize() {
			throw new KernelError('voice-recognition/custom', 'kept as-is')
		}
	})
	await rejectsCode('voice-recognition/custom')(structured.recognize({ audio: new Uint8Array([1]), sampleRate: 8_000 }))
})

// ---- D-1488-C: username format guard ------------------------------------------------------------------

test('username: local format guard accepts structural names and rejects the rest structurally', () => {
	assert.deepEqual(validateUsernameFormat('aunu.core_1'), { username: 'aunu.core_1', ruleset: 'local' })
	// HB-795 addendum 94: the recorded alphabet has no hyphen and needs 4+ chars with a leading letter.
	assert.throws(() => validateUsernameFormat('aunu.core_1-x'), isCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('abc'), isCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('1abc'), isCode('username/invalid-format'))
	assert.deepEqual(validateUsernameFormat('  padded.name  '), { username: 'padded.name', ruleset: 'local' })
	assert.throws(() => validateUsernameFormat(''), isCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('has space'), isCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('has@at'), isCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat('x'.repeat(USERNAME_MAX_LENGTH + 1)), isCode('username/invalid-format'))
	assert.throws(() => validateUsernameFormat(42), isCode('username/invalid-format'))
	assert.equal(isUsernameFormatValid('ok.name'), true)
	assert.equal(isUsernameFormatValid('not ok!'), false)
	assert.equal(isUsernameFormatValid(undefined), false)
})

// ---- D-1488-C: USync username query ------------------------------------------------------------------------

// The server address in `to` is the JID pair with an empty
// user (fa 00 03): HB-1035 addendum 32 refuted addendum 14's
// bare-token reading — the donor encoder addresses the server
// with the JID-pair form (fix320-server-jid, fix325).
const USYNC_USERNAME_GOLDEN =
	'00f8081911fa000304291679f801f80c797de56a6dfc03736964fc1030313233343536373839616263646566619b8f2df802f8026df801f803250476f80271f801f8030e0cfaff0362811103'

test('username: query node golden vector matches the recorded usync pattern bytes', () => {
	const built = buildUsernameQueryNode([PEER], { sid: '0123456789abcdef' })
	assert.equal(Buffer.from(encodeNode(built)).toString('hex'), USYNC_USERNAME_GOLDEN)
	assert.throws(() => buildUsernameQueryNode([]), isCode('username/invalid-input'))
	assert.throws(() => buildUsernameQueryNode(['']), isCode('username/invalid-input'))
	assert.throws(
		() => buildUsernameQueryNode(Array.from({ length: MAX_USERNAME_QUERY_USERS + 1 }, (_, i) => `${i}@s.whatsapp.net`)),
		isCode('username/too-many-users')
	)
})

const usernameReply = (entries) =>
	node('iq', { type: 'result' }, [
		node('usync', {}, [
			node(
				'list',
				{},
				entries.map(([jid, username]) =>
					node('user', { jid }, username === undefined ? [] : [node('contact', { username })])
				)
			)
		])
	])

test('username: service queries over the recorded usync shape and parses per-user results', async () => {
	const port = new FakePort()
	port.responder = () =>
		usernameReply([
			[PEER, 'aunu.core'],
			['628222@s.whatsapp.net', undefined]
		])
	const service = new UsernameService(port, { sidGenerator: () => '0123456789abcdef' })
	const results = await service.queryUsernames([PEER, '628222@s.whatsapp.net'])
	assert.deepEqual(results, [
		{ jid: PEER, username: 'aunu.core' },
		{ jid: '628222@s.whatsapp.net', username: null }
	])
	// The wire node rides the recorded usync shape with the injected sid.
	assert.equal(port.queries[0].attrs.xmlns, 'usync')
	assert.equal(port.queries[0].content[0].attrs.sid, '0123456789abcdef')
	// HB-795 addendum 94: the recorded protocol element is <contact type="lid"/>.
	assert.equal(port.queries[0].content[0].content[0].content[0].tag, 'contact')
	assert.equal(port.queries[0].content[0].content[0].content[0].attrs.type, 'lid')

	const single = await service.queryUsername(PEER)
	assert.deepEqual(single, { jid: PEER, username: 'aunu.core' })
})

test('username: lists past the recorded 256 cap are batched, never truncated', async () => {
	const port = new FakePort()
	port.responder = (iqNode) => {
		const list = iqNode.content[0].content[1]
		return usernameReply(list.content.map((user) => [user.attrs.jid, 'some.name']))
	}

	const service = new UsernameService(port)
	const jids = Array.from({ length: 300 }, (_, i) => `${620000 + i}@s.whatsapp.net`)
	const results = await service.queryUsernames(jids)
	assert.equal(port.queries.length, 2)
	assert.equal(results.length, 300)
})

test('username: bad replies are structured failures, not empty successes', async () => {
	const noList = new FakePort()
	noList.responder = () => node('iq', { type: 'result' }, [node('usync', {}, [])])
	await rejectsCode('service/invalid-response')(new UsernameService(noList).queryUsernames([PEER]))

	const errReply = new FakePort()
	errReply.responder = () => node('iq', { type: 'error' }, [node('error', { code: '401', text: 'gone' })])
	await rejectsCode('iq/error')(new UsernameService(errReply).queryUsernames([PEER]))

	assert.throws(() => parseUsernameList(null), isCode('username/invalid-response'))
	assert.throws(() => parseUsernameList(node('usync', {})), isCode('username/invalid-response'))
	assert.deepEqual(parseUsernameList(node('list', {}, [node('user', {}, [])])), [], 'a jid-less user entry names nobody')
})

test('username: setUsername validates format, then fails DEFERRED — no stanza is fabricated', async () => {
	const port = new FakePort()
	const service = new UsernameService(port)
	await rejectsCode('username/invalid-format')(service.setUsername('bad name'))
	await rejectsCode('username/deferred-wire-shape')(service.setUsername('good.name'))
	assert.equal(port.queries.length, 0)
	assert.equal(port.sent.length, 0)
	assert.throws(() => new UsernameService(null), isCode('username/invalid-port'))
})
