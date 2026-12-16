// fix325-g2-dispose.test.mjs — batch 3.0.25 G2 item 108
// (HB-631 addendum 11): the send-only services carried no
// dispose latch — a disposed service kept querying/emitting.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BusinessService } from '../dist/esm/services/business.js'
import { MexTransportService } from '../dist/esm/services/mex-transport.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'
import { UsernameService } from '../dist/esm/services/username.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const isDisposed = (err) => err?.code === 'service/disposed'
const CHANNEL = '120363999999999999@newsletter'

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
		return node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data: { ok: true } }))])
	}

	onNode(tag, handler) {
		this.handlers.set(tag, handler)
		return () => this.handlers.delete(tag)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

test('item 108: BusinessService refuses after dispose and recovers on start', async () => {
	const port = new FakePort()
	const business = new BusinessService(port)
	business.dispose()
	await assert.rejects(() => business.getCatalog('628111@s.whatsapp.net'), isDisposed)
	await assert.rejects(() => business.removeCoverPhoto('628111@s.whatsapp.net', 'pic-1'), isDisposed)
	assert.equal(port.queries.length, 0)
	business.start()
	await assert.rejects(() => business.getCatalog('628111@s.whatsapp.net'), (err) => err?.code !== 'service/disposed')
})

test('item 108: UsernameService refuses after dispose', async () => {
	const port = new FakePort()
	const username = new UsernameService(port)
	username.dispose()
	await assert.rejects(() => username.queryUsername('628111@s.whatsapp.net'), isDisposed)
	await assert.rejects(() => username.setUsername('good.name'), isDisposed)
	assert.equal(port.queries.length, 0)
})

test('item 108: MexTransportService refuses after dispose and recovers on start', async () => {
	const port = new FakePort()
	const mex = new MexTransportService(port)
	mex.dispose()
	await assert.rejects(() => mex.executeMexQuery({}, '123', 'ok'), isDisposed)
	assert.equal(port.queries.length, 0)
	mex.start()
	const payload = await mex.executeMexQuery({}, '123', 'ok')
	assert.equal(payload, true)
})

test('item 108: ChannelStatusService refuses after dispose', async () => {
	const port = new FakePort()
	const service = new ChannelStatusService(port, async () => ({ id: CHANNEL, viewerRole: 'OWNER' }))
	service.dispose()
	await assert.rejects(() => service.postTextStatus(CHANNEL, 'Halo'), isDisposed)
	await assert.rejects(() => service.fetchStatuses(CHANNEL), isDisposed)
	assert.equal(port.sent.length, 0)
})
