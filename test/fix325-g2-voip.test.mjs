// fix325-g2-voip.test.mjs — batch 3.0.25 G2 item 96 (HB-1071):
// the outbound offer/accept/terminate stanzas are allocated
// from the recorded transition shapes; the call manager sends
// them, tracks the registry, drives the injected engine, and
// joins call links through the engine port only.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	VOIP_CODECS,
	VOIP_DEFERRED_WIRE_SURFACES,
	VoipSignalingService,
	buildVoipAcceptNode,
	buildVoipOfferNode,
	buildVoipTerminateNode,
	createCallManager,
	parseCallTransitions
} from '../dist/esm/services/voip.js'
import { buildCallLinkUrl } from '../dist/esm/services/calls.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const ME = '628111@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const GROUP = '120363111@g.us'
const isVoipInvalid = (err) => err?.code === 'voip/invalid-input'

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return node('iq', { type: 'result' })
	}

	onNode(tag, handler) {
		this.handlers.set(tag, handler)
		return () => this.handlers.delete(tag)
	}

	emitNode(tag, stanza) {
		this.handlers.get(tag)?.(stanza)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: ME } }
	}
}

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

test('item 96: the stanza builders carry the recorded transition attrs', () => {
	const offer = buildVoipOfferNode({ to: PEER, from: ME, callId: 'C1', video: true })
	assert.equal(offer.tag, 'call')
	assert.equal(offer.attrs.from, ME)
	assert.equal(offer.attrs.to, PEER)
	assert.equal(offer.content[0].tag, 'offer')
	assert.equal(offer.content[0].attrs['call-id'], 'C1')
	assert.equal(offer.content[0].attrs['call-creator'], ME)
	assert.equal(offer.content[0].content[0].tag, 'video')
	const groupOffer = buildVoipOfferNode({ to: GROUP, from: ME, callId: 'C2' })
	assert.equal(groupOffer.content[0].attrs.type, 'group')
	assert.equal(groupOffer.content[0].attrs['group-jid'], GROUP)
	const accept = buildVoipAcceptNode({ to: PEER, from: ME, callId: 'C1' })
	assert.equal(accept.content[0].tag, 'accept')
	assert.equal(accept.content[0].attrs['call-creator'], PEER)
	const terminate = buildVoipTerminateNode({ to: PEER, from: ME, callId: 'C1' })
	assert.equal(terminate.content[0].tag, 'terminate')
	assert.throws(() => buildVoipOfferNode({ to: ' ', from: ME, callId: 'C1' }), isVoipInvalid)
	assert.throws(() => buildVoipOfferNode({ to: PEER, from: ME, callId: ' ' }), isVoipInvalid)
})

test('item 96: offer/accept/terminate drive the registry and the injected engine', async () => {
	const port = new FakePort()
	const engine = new FakeEngine()
	const manager = createCallManager(port, { engine })
	assert.ok(manager instanceof VoipSignalingService)
	const offered = await manager.offerCall(PEER, { callId: 'C1', video: true })
	assert.equal(offered.phase, 'ringing')
	assert.equal(offered.outbound, true)
	assert.deepEqual(engine.started, [['C1', 'video']])
	const ended = await manager.terminateCall('C1')
	assert.equal(ended.phase, 'ended')
	assert.deepEqual(engine.stopped, ['C1'])
	assert.equal(port.queries.length, 2)

	manager.start()
	port.emitNode('call', node('call', { from: PEER }, [node('offer', { 'call-id': 'C2', 'call-creator': PEER })]))
	const accepted = await manager.acceptCall('C2')
	assert.equal(accepted.phase, 'accepted')
	assert.equal(port.queries[2].content[0].tag, 'accept')
	assert.equal(port.queries[2].content[0].attrs['call-creator'], PEER)
	manager.dispose()
})

test('item 96: joinCallLink parses the recorded link and joins through the engine only', async () => {
	const port = new FakePort()
	const engine = new FakeEngine()
	const manager = createCallManager(port, { engine })
	const url = buildCallLinkUrl('video', 'TOKEN-1')
	const joined = await manager.joinCallLink(url)
	assert.equal(joined.phase, 'accepted')
	assert.equal(joined.video, true)
	assert.equal(joined.linkToken, 'TOKEN-1')
	assert.deepEqual(engine.started, [['TOKEN-1', 'video']])
	assert.equal(port.queries.length, 0, 'no join stanza is invented')
	await assert.rejects(() => manager.joinCallLink('https://example.com/nope'), isVoipInvalid)
	const engineless = createCallManager(new FakePort())
	await assert.rejects(() => engineless.joinCallLink(url), (err) => err?.code === 'voip/engine-not-configured')
	manager.dispose()
})

test('item 96: codec names are recorded; relay/engine implementation stay deferred', () => {
	assert.deepEqual(VOIP_CODECS, { audio: 'opus', video: 'h.264' })
	assert.ok(!VOIP_DEFERRED_WIRE_SURFACES.includes('outbound-offer-stanza'))
	assert.ok(VOIP_DEFERRED_WIRE_SURFACES.includes('relay-transport-wire-protocol'))
	assert.ok(VOIP_DEFERRED_WIRE_SURFACES.includes('media-engine-implementation'))
})

test('item 166 facet: parseCallTransitions pins tags and binds the sender', () => {
	const { proxy, revoke } = Proxy.revocable(node('call', { from: PEER }, []), {})
	revoke()
	assert.deepEqual(parseCallTransitions(proxy), [])
	let reads = 0
	const flipping = node('call', { from: PEER }, [
		{
			get tag() {
				reads += 1
				return reads === 1 ? 'offer' : 'terminate'
			},
			attrs: { 'call-id': 'C7' },
			content: [node('video')]
		}
	])
	const transitions = parseCallTransitions(flipping)
	assert.equal(transitions.length, 1)
	assert.equal(transitions[0].status, 'offer')
	assert.equal(transitions[0].video, true)
	assert.deepEqual(parseCallTransitions(node('call', { from: ' ' }, [node('offer', { 'call-id': 'C8' })])), [])
})
