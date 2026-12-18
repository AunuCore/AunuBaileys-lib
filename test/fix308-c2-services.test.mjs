// fix308-c2-services.test.mjs — Batch C2 regression tests for
// release 3.0.8 (newsletter / presence / business):
// - HB-887: fetchMessages forwarded the caller's jid verbatim as
//   the query `to` — a non-string jid departed with no `to` at
//   all, an empty one with `to: ""`.
// - HB-888: getSubscribers collapsed a present-but-garbage Mex
//   count ("abc", -5, null) to a fabricated { subscribers: 0 }.
// - HB-892: presenceSubscribe sent the subscribe stanza with no
//   jid validation at all (closed by the HB-867 guard in Batch
//   C1; the dedicated regression tests live here).
// - HB-893: the sendPresenceUpdate chatstate guard caught only
//   falsy jids, so a truthy non-string lost its `to` in the
//   encoder (closed by the HB-867 guard in Batch C1; the
//   dedicated regression tests live here).
// - HB-894: BusinessService threw raw TypeErrors from .map when
//   imageUrls / productIds were not arrays.
// - HB-889: PresenceService.start() was not atomic — a throwing
//   chatstate subscription left the presence subscription in
//   place and the idempotency guard read the service as started,
//   so a retry never subscribed chatstate.
//
// Fully offline, against fake SessionPorts.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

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

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	subscriptionCount(tag) {
		return this.handlers.get(tag)?.size ?? 0
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')
const isInvalidResponse = hasCode('service/invalid-response')

const CHANNEL = '120363999999999999@newsletter'
const PEER = '628111@s.whatsapp.net'

// ---- HB-887: fetchMessages jid guard ---------------------------------------------

test('HB-887: fetchMessages refuses a non-channel jid before any query is sent', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('message_updates', {}, [])])
	const newsletter = new NewsletterService(port)
	for (const bad of [42, '', undefined, null, {}, PEER, '12345@g.us', 'not-a-jid']) {
		await assert.rejects(() => newsletter.fetchMessages(bad, 10), isInvalidRequest, `jid ${String(bad)} must be refused`)
	}

	assert.equal(port.queries.length, 0, 'no fetch query departed for a refused jid')
	// Control: a channel jid fetches exactly as before.
	port.responder = () =>
		iqResult([node('message_updates', {}, [node('message', { server_id: '11', id: 'a' }), node('message', { server_id: '12', id: 'b' })])])
	const refs = await newsletter.fetchMessages(CHANNEL, 10)
	assert.equal(refs.length, 2)
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.to, CHANNEL)
})

// ---- HB-888: getSubscribers strict count -----------------------------------------

// HB-888 addendum 4 (fix1194): the count rides the
// metadata binding — the old subscribers query id is the
// pending-admin-invites query in the current bundle.
const mexPort = (count) => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node(
				'result',
				{},
				Buffer.from(
					JSON.stringify({
						data: { xwa2_newsletter: { id: CHANNEL, thread_metadata: { subscribers_count: count } } }
					})
				)
			)
		])
	return port
}

test('HB-888: getSubscribers refuses a garbage count instead of fabricating 0', async () => {
	for (const garbage of ['abc', -5, null, true, Number.NaN, {}]) {
		const newsletter = new NewsletterService(mexPort(garbage))
		await assert.rejects(() => newsletter.getSubscribers(CHANNEL), isInvalidResponse, `count ${String(garbage)} must be refused`)
	}

	// Control: a real count resolves as the fact it is.
	const newsletter = new NewsletterService(mexPort('42'))
	assert.deepEqual(await newsletter.getSubscribers(CHANNEL), { subscribers: 42 })
})

// ---- HB-892: presenceSubscribe jid guard (closed by HB-867, Batch C1) -------------

test('HB-892: presenceSubscribe refuses empty and non-string jids instead of resolving an untargeted subscribe', async () => {
	const port = new FakePort()
	const presence = new PresenceService(port, new TypedBus())
	for (const bad of ['', 42, undefined, null, {}]) {
		await assert.rejects(() => presence.presenceSubscribe(bad), isInvalidRequest, `jid ${String(bad)} must be refused`)
	}

	assert.equal(port.sent.length, 0, 'no subscribe stanza departed for a refused jid')
	// Control: a valid jid subscribes exactly as before.
	await presence.presenceSubscribe(PEER)
	assert.deepEqual(port.sent, [{ tag: 'presence', attrs: { to: PEER, type: 'subscribe' } }])
})

// ---- HB-893: sendPresenceUpdate chatstate jid guard (closed by HB-867, Batch C1) -

test('HB-893: sendPresenceUpdate refuses a truthy non-string chatstate jid instead of sending an untargeted chatstate', async () => {
	const port = new FakePort()
	const presence = new PresenceService(port, new TypedBus())
	await assert.rejects(() => presence.sendPresenceUpdate('composing', 42), isInvalidRequest)
	await assert.rejects(() => presence.sendPresenceUpdate('recording', {}), isInvalidRequest)
	await assert.rejects(() => presence.sendPresenceUpdate('composing', ''), isInvalidRequest)
	assert.equal(port.sent.length, 0, 'no chatstate departed for a refused jid')
	// Control: a valid jid sends the targeted chatstate as before.
	await presence.sendPresenceUpdate('composing', PEER)
	assert.equal(port.sent.length, 1)
	assert.equal(port.sent[0].tag, 'chatstate')
	assert.equal(port.sent[0].attrs.to, PEER)
})

// ---- HB-894: BusinessService array guards -----------------------------------------

const productResult = () =>
	iqResult([
		node('product_catalog_add', {}, [
			node('product', {}, [node('id', {}, 'p1'), node('name', {}, 'Shoes')])
		])
	])

test('HB-894: createProduct and updateProduct refuse a non-array imageUrls with a structured error', async () => {
	const port = new FakePort()
	port.responder = () => productResult()
	const business = new BusinessService(port)
	await assert.rejects(() => business.createProduct({ name: 'Shoes', imageUrls: 'https://x/y.jpg' }), isInvalidRequest)
	await assert.rejects(() => business.updateProduct('p1', { imageUrls: 42 }), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no catalog query departed for a refused product')
	// Control: an array of urls creates the product and carries the media node.
	const created = await business.createProduct({ name: 'Shoes', imageUrls: ['https://x/y.jpg'] })
	assert.equal(created.id, 'p1')
	assert.equal(port.queries.length, 1)
	const productNode = port.queries[0].content[0].content[0]
	const mediaNode = productNode.content.find((child) => child.tag === 'media')
	assert.ok(mediaNode, 'the created product carries its media node')
	const urlText = new TextDecoder().decode(mediaNode.content[0].content[0].content)
	assert.equal(urlText, 'https://x/y.jpg')
})

test('HB-894: deleteProduct refuses a non-array argument with a structured error', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('product_catalog_delete', { deleted_count: '2' })])
	const business = new BusinessService(port)
	await assert.rejects(() => business.deleteProduct('abc'), isInvalidRequest)
	await assert.rejects(() => business.deleteProduct(null), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no delete query departed for a refused argument')
	// Control: an array of ids deletes exactly as before.
	assert.deepEqual(await business.deleteProduct(['p1', 'p2']), { deleted: 2 })
	assert.equal(port.queries.length, 1)
})

// ---- HB-889: PresenceService.start() atomicity -------------------------------------

class FlakyChatstatePort extends FakePort {
	constructor() {
		super()
		this.failChatstate = true
		this.onNodeCalls = 0
	}

	onNode(tag, handler) {
		this.onNodeCalls += 1
		if (tag === 'chatstate' && this.failChatstate) {
			throw new Error('port rejects chatstate subscription')
		}

		return super.onNode(tag, handler)
	}
}

test('HB-889: a failed start() rolls back, and a retry subscribes both stanza kinds', async () => {
	const port = new FlakyChatstatePort()
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	// HB-1004 addendum 211 (batch 3.0.23): a host onNode
	// throwing at subscribe time takes the structured
	// refusal instead of escaping with the host's own error.
	assert.throws(() => presence.start(), (error) => error?.code === 'service/invalid-request')
	assert.equal(port.onNodeCalls, 2, 'both subscriptions were attempted')
	assert.equal(port.subscriptionCount('presence'), 0, 'the presence subscription was rolled back')
	assert.equal(port.subscriptionCount('chatstate'), 0)
	// The retry must actually retry — pre-fix it returned normally
	// on the idempotency guard and chatstate stayed unsubscribed.
	port.failChatstate = false
	presence.start()
	assert.equal(port.subscriptionCount('presence'), 1)
	assert.equal(port.subscriptionCount('chatstate'), 1)
	port.emitNode('presence', node('presence', { from: PEER, type: 'available' }))
	port.emitNode('chatstate', node('chatstate', { from: PEER }, [node('composing', {})]))
	assert.equal(events.length, 2, 'both stanza kinds reach the bus after the retry')
	presence.dispose()
	assert.equal(port.subscriptionCount('presence'), 0)
	assert.equal(port.subscriptionCount('chatstate'), 0)
})

test('HB-889 control: a healthy start subscribes both kinds and stays idempotent', () => {
	const port = new FakePort()
	const presence = new PresenceService(port, new TypedBus())
	presence.start()
	presence.start()
	assert.equal(port.subscriptionCount('presence'), 1)
	assert.equal(port.subscriptionCount('chatstate'), 1)
	presence.dispose()
})
