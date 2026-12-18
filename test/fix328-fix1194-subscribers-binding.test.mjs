// fix328-fix1194-subscribers-binding.test.mjs — batch
// 3.0.28 G1 item 28 (HB-888 addendum 4): getSubscribers
// was bound to Mex query id 9783111038412085 with data
// path xwa2_newsletter_subscribers — in the current Web
// bundle that id is the pending-admin-invites query and
// the path does not exist in its response, so the call
// always ended service/invalid-response. The count is
// already carried by the recorded metadata query
// (thread_metadata.subscribers_count), so getSubscribers
// reads it through the metadata binding instead of the
// stale one; the followers query id is recorded in spec
// but its count shape is not, so no count is guessed
// from it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'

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

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const mexResponder = (payloadByQueryId) => (queryNode) => {
	const queryChild = queryNode.content[0]
	const queryId = queryChild.attrs.query_id
	const data = payloadByQueryId[queryId]
	return iqResult([node('result', {}, JSON.stringify({ data }))])
}

const CHANNEL = '999@newsletter'
const STALE_QUERY_ID = '9783111038412085'
const METADATA_QUERY_ID = '6563316087068696'

test('fix1194: getSubscribers answers from the metadata binding, never the stale subscribers query', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		[METADATA_QUERY_ID]: {
			xwa2_newsletter: {
				id: CHANNEL,
				thread_metadata: { name: { text: 'Channel One' }, subscribers_count: '1234' }
			}
		},
		// The stale binding's payload, if it were still
		// queried, would answer a different count.
		[STALE_QUERY_ID]: { xwa2_newsletter_subscribers: { subscribers: 42 } }
	})
	const newsletter = new NewsletterService(port)
	const result = await newsletter.getSubscribers(CHANNEL)
	assert.deepEqual(result, { subscribers: 1234 })
	assert.ok(port.queries.length >= 1)
	for (const query of port.queries) {
		assert.notEqual(query.content[0].attrs.query_id, STALE_QUERY_ID)
	}

	assert.equal(port.queries[0].content[0].attrs.query_id, METADATA_QUERY_ID)
})

test('fix1194: metadata without a count refuses structured instead of fabricating zero', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		[METADATA_QUERY_ID]: {
			xwa2_newsletter: { id: CHANNEL, thread_metadata: { name: { text: 'Channel One' } } }
		}
	})
	const newsletter = new NewsletterService(port)
	await assert.rejects(
		() => newsletter.getSubscribers(CHANNEL),
		(err) => err.code === 'service/invalid-response'
	)
})

test('fix1194: a garbage count in metadata refuses structured (HB-888 discipline kept)', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		[METADATA_QUERY_ID]: {
			xwa2_newsletter: { id: CHANNEL, thread_metadata: { subscribers_count: 'many' } }
		}
	})
	const newsletter = new NewsletterService(port)
	await assert.rejects(
		() => newsletter.getSubscribers(CHANNEL),
		(err) => err.code === 'service/invalid-response'
	)
})
