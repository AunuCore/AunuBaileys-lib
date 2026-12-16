// fix326-b7-newsletter-reaction-query-snapshot — batch
// 3.0.26 item 99 (HB-1004 addendum 314, parked from
// B5): reactToMessage read this.port.query live past
// the constructor snapshot, so a port whose query slot
// flipped or was revoked after construction turned the
// reaction verdict into a raw rejection. The direct
// message sends now run on the construction-bound slot
// (the IqClient shape). Trials fail without the fix;
// controls pin the healthy reaction.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363999999999999@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor(queryImpl) {
		this.queries = []
		this.queryImpl = queryImpl
	}

	async query(queried) {
		this.queries.push(queried)
		return this.queryImpl(queried)
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const okReply = () => node('message', { type: 'ack' }, [])
const makeService = (port) => {
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.reaction', (payload) => events.push(payload))
	return { service: new NewsletterService(port, bus), events }
}

test('item 99: a query slot flipped after construction does not reach the reaction send', async () => {
	const port = new FakePort(okReply)
	const { service, events } = makeService(port)
	port.query = () => {
		throw new Error('flipped raw')
	}

	await service.reactToMessage(CHANNEL, 'srv-1', '👍')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.type, 'reaction')
	assert.deepEqual(events, [{ jid: CHANNEL, messageId: 'srv-1', reaction: '👍' }])
	service.dispose()
})

test('item 99: a query slot revoked after construction does not reach the reaction send', async () => {
	const port = new FakePort(okReply)
	const { service } = makeService(port)
	const { proxy, revoke } = Proxy.revocable(() => okReply(), {})
	port.query = proxy
	revoke()
	await service.reactToMessage(CHANNEL, 'srv-1')
	assert.equal(port.queries.length, 1)
	service.dispose()
})

test('item 99: a synchronously throwing bound query takes the structured verdict', async () => {
	const port = new FakePort(okReply)
	port.query = () => {
		throw new Error('sync boom')
	}

	const { service } = makeService(port)
	await assert.rejects(() => service.reactToMessage(CHANNEL, 'srv-1', '👍'), hasCode('iq/query-failed'))
	service.dispose()
})

test('item 99: controls — a healthy reaction sends and emits, post sends ride the same slot', async () => {
	const port = new FakePort(okReply)
	const { service, events } = makeService(port)
	await service.reactToMessage(CHANNEL, 'srv-1', '👍')
	await service.deleteNewsletterPost(CHANNEL, 'POST1')
	assert.equal(port.queries.length, 2)
	assert.equal(port.queries[1].attrs.edit, '8')
	assert.equal(events.length, 1)
	service.dispose()
})
