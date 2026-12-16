// fix326-b7-newsletter-fetch-updates — batch 3.0.26
// item 49 (HB-1084): paged fetchUpdates (after/since)
// and the binary metadata decoder allocated. Trials
// fail without the allocation; controls pin the
// count-only fetch and the JSON metadata path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService, decodeBinaryNewsletterMetadata, parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363999999999999@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	async query(queried) {
		this.queries.push(queried)
		return this.responder(queried)
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const updatesReply = (refs) =>
	node('iq', { type: 'result' }, [node('message_updates', {}, refs.map((ref) => node('message', ref)))])

test('item 49: fetchUpdates pages with after/since and dedupes refs', async () => {
	const port = new FakePort()
	port.responder = () =>
		updatesReply([
			{ server_id: 's2', id: 'm2', type: 'text' },
			{ server_id: 's2', id: 'm2', type: 'text' },
			{ server_id: 's3', id: 'm3', type: 'media' }
		])
	const newsletter = new NewsletterService(port)
	const refs = await newsletter.fetchUpdates(CHANNEL, { count: 2, after: 's1', since: 1700000000 })
	assert.deepEqual(refs, [
		{ serverId: 's2', id: 'm2', type: 'text' },
		{ serverId: 's3', id: 'm3', type: 'media' }
	])
	const child = port.queries[0].content[0]
	assert.equal(child.tag, 'message_updates')
	assert.deepEqual(child.attrs, { count: '2', after: 's1', since: '1700000000' })
	newsletter.dispose()
})

test('item 49: fetchUpdates refuses typo options and malformed cursors', async () => {
	const port = new FakePort()
	port.responder = () => updatesReply([])
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.fetchUpdates(CHANNEL, { aftr: 's1' }), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.fetchUpdates(CHANNEL, { since: -1 }), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.fetchUpdates(CHANNEL, { after: ' ' }), hasCode('service/invalid-request'))
	newsletter.dispose()
})

test('item 49: the binary decoder recovers exactly one channel identity', () => {
	const bytes = new TextEncoder().encode(`junk${CHANNEL}VERIFIED`)
	const metadata = decodeBinaryNewsletterMetadata(bytes)
	assert.equal(metadata.id, CHANNEL)
	assert.equal(metadata.verification, 'VERIFIED')
	const nodePayload = node('newsletter', { id: '120363123456789012' }, [node('thread', { name: 'Bin Chan' })])
	const fromNode = parseNewsletterMetadata(nodePayload)
	assert.equal(fromNode.id, '120363123456789012@newsletter')
	assert.equal(fromNode.name, 'Bin Chan')
})

test('item 49: controls — ambiguous binary payloads refuse, JSON metadata still parses', () => {
	const two = new TextEncoder().encode(`${CHANNEL} 120363111111111111@newsletter`)
	assert.throws(() => decodeBinaryNewsletterMetadata(two), hasCode('service/invalid-response'))
	assert.throws(() => decodeBinaryNewsletterMetadata(new Uint8Array([1, 2, 3])), hasCode('service/invalid-response'))
	assert.equal(parseNewsletterMetadata({ id: CHANNEL, name: 'Json Chan' }).name, 'Json Chan')
})
