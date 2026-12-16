// fix324-groups-revoked-verdicts.test.mjs — batch 3.0.24
// items 28/29/30/31/32 (HB-1004 addendum 258, HB-975
// addendum 66, HB-899 addendum 13, HB-676 addendum 110,
// HB-728 addendum 1): typeof verdicts accepted revoked
// callables, construction slots went unjudged, revoked or
// async-resolved unsubscribe handles leaked registrations,
// async unsubscribe rejections dropped unhandled, and a
// non-boolean acknowledged read as an ack. Trials fail
// without the fix; controls pin the healthy lifecycles.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { ChannelStatusReceiver } from '../dist/esm/services/newsletter-status.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'

const CHANNEL = '120363000000000111@newsletter'
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const revocable = (target) => Proxy.revocable(target, {})

const statusStanza = (id) =>
	node('status', { from: CHANNEL, id, type: 'text', t: '1700000002' }, [node('plaintext', {}, buildMessageProto({ text: 'Status kanal' }))])

const makePort = (onNodeImpl) => {
	const sent = []
	const handlers = new Map()
	return {
		sent,
		handlers,
		emitStatus(stanza) {
			handlers.get('status')?.(stanza)
		},
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return onNodeImpl ? onNodeImpl(tag, handler, handlers) : () => handlers.delete(tag)
		},
		sendNode(stanza) {
			sent.push(stanza)
		}
	}
}

test('item 28: a revoked batch sleep refuses the whole batch structurally', async () => {
	const newsletter = new NewsletterService({
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { xwa2_newsletter_join_v2: {} } })) }]
		})
	})
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: 5, sleep: revoked(async () => {}) }),
		hasCode('service/invalid-request')
	)
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: 0, sleep: async () => {} })
	assert.deepEqual(outcomes, [{ jid: CHANNEL, ok: true }], 'control: a live sleep batches')
})

test('item 28: a receiver whose port slot is revoked after construction still starts on the snapshot', () => {
	const slot = revocable(() => {})
	let registered = 0
	const port = {
		onNode(tag, handler) {
			registered += 1
			this.handler = handler
			return () => {}
		},
		sendNode: slot.proxy
	}
	const receiver = new ChannelStatusReceiver(port, new TypedBus())
	slot.revoke()
	receiver.start()
	assert.equal(registered, 1, 'start() uses the construction snapshot, not the revoked live slot')
	receiver.dispose()
})

test('item 29: sendVote construction verdicts refuse non-functions and revoked callables', async () => {
	assert.throws(() => new NewsletterVotePoll(42), hasCode('runtime/newsletter-vote-invalid-options'))
	assert.throws(() => new NewsletterVotePoll(revoked(async () => ({}))), hasCode('runtime/newsletter-vote-invalid-options'))
	const poll = new NewsletterVotePoll(async () => ({ acknowledged: true }), { now: () => 1700000000000 })
	const receipt = await poll.vote(CHANNEL, { serverId: 'S1', options: ['yes'] })
	assert.deepEqual(receipt.options, ['yes'], 'control: a live sendVote constructs and votes')
})

test('item 29: receiver construction judges sendNode and bus.emit', () => {
	assert.throws(() => new ChannelStatusReceiver({ onNode: () => () => {} }), hasCode('newsletter-status/invalid-port'))
	assert.throws(
		() => new ChannelStatusReceiver({ onNode: () => () => {}, sendNode: 42 }),
		hasCode('newsletter-status/invalid-port')
	)
	assert.throws(
		() => new ChannelStatusReceiver({ onNode: () => () => {}, sendNode: () => {} }, { emit: 42 }),
		hasCode('newsletter-status/invalid-port')
	)
	const receiver = new ChannelStatusReceiver({ onNode: () => () => {}, sendNode: () => {} }, { emit: () => {} })
	receiver.start()
	receiver.dispose()
})

test('item 32: a present non-boolean acknowledged is not an ack', async () => {
	for (const acknowledged of [0, 'false', '', 1]) {
		const poll = new NewsletterVotePoll(async () => ({ acknowledged }))
		await assert.rejects(
			() => poll.vote(CHANNEL, { serverId: 'S1', options: ['yes'] }),
			hasCode('runtime/newsletter-vote-invalid-response'),
			`acknowledged=${JSON.stringify(acknowledged)}`
		)
	}

	const voidAck = new NewsletterVotePoll(async () => undefined, { now: () => 1700000000000 })
	assert.deepEqual((await voidAck.vote(CHANNEL, { serverId: 'S1', options: ['yes'] })).options, ['yes'], 'control: absent stays void-ack')
	const denied = new NewsletterVotePoll(async () => ({ acknowledged: false }), { now: () => 1700000000000 })
	await assert.rejects(
		() => denied.vote(CHANNEL, { serverId: 'S1', options: ['yes'] }),
		hasCode('runtime/newsletter-vote-not-acknowledged'),
		'control: boolean false stays the not-acknowledged verdict'
	)
})

test('item 30: a revoked unsubscribe handle refuses start and stays inert across restart', () => {
	const port = makePort(() => revoked(() => {}))
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	assert.throws(() => receiver.start(), hasCode('newsletter-status/invalid-port'))
	port.emitStatus(statusStanza('ST-1'))
	assert.equal(events.length, 0, 'the refused registration never emits')
	assert.equal(port.sent.length, 0, 'the refused registration never acks')
	receiver.dispose()
	assert.throws(() => receiver.start(), hasCode('newsletter-status/invalid-port'))
	port.emitStatus(statusStanza('ST-1'))
	assert.equal(events.length, 0, 'no double-ack across restart attempts')
	assert.equal(port.sent.length, 0)
	receiver.dispose()
})

test('item 30: an async-resolved unsubscribe handle is adopted and released', async () => {
	let releases = 0
	const port = makePort((tag, handler, handlers) =>
		Promise.resolve(() => {
			releases += 1
			handlers.delete(tag)
		})
	)
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	await new Promise((resolve) => setImmediate(resolve))
	port.emitStatus(statusStanza('ST-1'))
	assert.equal(events.length, 1)
	receiver.dispose()
	assert.equal(releases, 1, 'dispose releases the adopted async handle')
	port.emitStatus(statusStanza('ST-2'))
	assert.equal(events.length, 1, 'the released handler is gone')
})

test('item 31: an async unsubscribe rejection is settled, never unhandled', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		const port = makePort(() => async () => {
			throw new Error('async unsubscribe boom')
		})
		const receiver = new ChannelStatusReceiver(port, new TypedBus())
		receiver.start()
		receiver.dispose()
		await new Promise((resolve) => setImmediate(resolve))
		await new Promise((resolve) => setImmediate(resolve))
		assert.deepEqual(unhandled, [])
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('items 28-32 control: a healthy receiver lifecycle still emits and acks', async () => {
	const port = makePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(statusStanza('ST-1'))
	assert.equal(events.length, 1)
	// Batch 3.0.25 amendment (HB-1051 add. 2, item 132):
	// the ack now departs only after the async emit
	// settles, so the ack assertion waits for the flush.
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(port.sent.length, 1)
	receiver.dispose()
	port.emitStatus(statusStanza('ST-2'))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(events.length, 1)
	assert.equal(port.sent.length, 1, 'no ack departs after dispose')
})
