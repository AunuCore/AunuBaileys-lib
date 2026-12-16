// fix325-g2-newsletter.test.mjs — batch 3.0.25 G2 items
// 1 (HB-1004 add.275 host-array pin), 2 (HB-1018 add.97 reaction
// bound), 3 (HB-1018 add.98 pending-invites binding), 74
// (HB-1043 add.10 batch sleep bound), 169 (HB-1004 add.294
// revoked forwarded info), 240 (HB-1018 add.105 metric
// alphabet), 241 (HB-609 add.94 mute fallback), 242 (HB-1018
// add.106 whitespace reaction).

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService, normalizeForwardedNewsletterInfo, parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const isInvalidRequest = (err) => err?.code === 'service/invalid-request'
const CHANNEL = '120363999999999999@newsletter'
const CHANNEL2 = '120363888888888888@newsletter'

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}
}

const mexOk = (data) => () => iqResult([node('result', {}, JSON.stringify({ data }))])

const hostileArray = () => {
	const target = ['reach']
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

test('item 1: hostile host arrays refuse structured on fetchInsights and the batch walk', async () => {
	const newsletter = new NewsletterService(new FakePort())
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, hostileArray()), isInvalidRequest)
	await assert.rejects(() => newsletter.newsletterBatchAction('follow', hostileArray(), { delayMs: 0 }), isInvalidRequest)
	const lyingLength = new Proxy(['reach'], {
		get(target, prop, receiver) {
			if (prop === 'length') {
				throw new Error('length boom')
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, lyingLength), isInvalidRequest)
})

test('item 2: an overlong or control/bidi reaction is refused before any stanza', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.reactToMessage(CHANNEL, 'msg-1', 'x'.repeat(4097)), isInvalidRequest)
	await assert.rejects(() => newsletter.reactToMessage(CHANNEL, 'msg-1', '❤️\u001b[31m'), isInvalidRequest)
	await assert.rejects(() => newsletter.reactToMessage(CHANNEL, 'msg-1', 'a\u202eb'), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	await newsletter.reactToMessage(CHANNEL, 'msg-1', '❤️')
	assert.equal(port.queries.length, 1, 'control: a recorded emoji reaction still departs')
})

test('item 242: a whitespace-only reaction is refused, not departed as a blank set', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.reactToMessage(CHANNEL, 'msg-1', '   '), isInvalidRequest)
	assert.equal(port.queries.length, 0)
})

test('item 3: fetchPendingInvites binds the user domain and caps the country label', async () => {
	const port = new FakePort()
	port.responder = mexOk({ xwa2_newsletter_admin: [] })
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.fetchPendingInvites('120363111@g.us', 'ID'), isInvalidRequest)
	await assert.rejects(() => newsletter.fetchPendingInvites('628111', 'ID'), isInvalidRequest)
	await assert.rejects(() => newsletter.fetchPendingInvites('628111@s.whatsapp.net', 'x'.repeat(257)), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	const invites = await newsletter.fetchPendingInvites('628111:4@s.whatsapp.net', 'ID')
	assert.deepEqual(invites, [])
	const variables = JSON.parse(new TextDecoder().decode(port.queries[0].content[0].content)).variables
	assert.equal(variables.user_id, '628111@s.whatsapp.net', 'the device spelling canonicalises')
})

test('item 74: a never-settling batch sleep times out per channel instead of hanging the batch', async () => {
	const port = new FakePort()
	port.responder = mexOk({ xwa2_newsletter: { id: CHANNEL, name: 'Kanal' } })
	const newsletter = new NewsletterService(port)
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL, CHANNEL2], {
		delayMs: 1,
		sleep: () => new Promise(() => {})
	})
	assert.equal(outcomes.length, 2)
	assert.equal(outcomes[1].ok, false)
	assert.equal(outcomes[1].errorCode, 'service/batch-sleep-failed')
})

test('item 169: a revoked forwarded-newsletter info takes the structured refusal', () => {
	const { proxy, revoke } = Proxy.revocable({ newsletterJid: CHANNEL, newsletterName: 'Kanal' }, {})
	revoke()
	assert.throws(() => normalizeForwardedNewsletterInfo(proxy), isInvalidRequest)
})

test('item 240: fetchInsights refuses bidi/C1/lone-surrogate metric labels', async () => {
	const newsletter = new NewsletterService(new FakePort())
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, ['reach\u202e']), isInvalidRequest)
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, ['reach\u0085']), isInvalidRequest)
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, ['reach\ud800']), isInvalidRequest)
})

test('item 241: a viewer record without a mute value no longer shadows the flat mute_state', () => {
	const metadata = parseNewsletterMetadata({
		id: CHANNEL,
		name: 'Kanal',
		mute_state: 'ON',
		viewer_metadata: { role: 'OWNER' }
	})
	assert.equal(metadata.muteState, 'ON')
	const viewerWins = parseNewsletterMetadata({
		id: CHANNEL,
		name: 'Kanal',
		mute_state: 'ON',
		viewer_metadata: { role: 'OWNER', mute: 'OFF' }
	})
	assert.equal(viewerWins.muteState, 'OFF', 'a bound viewer mute still wins per-field')
})
