// fix329-channel-status-dedupe-inflight.test.mjs —
// batch 3.0.29 item 60 (HB-1051 addendum 3, fix1327): the
// channel-status dedupe mark lands only after a
// successful emit, and the handler runs concurrently per
// node — two concurrent deliveries of one status both
// passed the seen check and emitted twice. An in-flight
// marker per dedupe key now makes the second delivery
// wait, then ack without emitting (or take over the emit
// when the first failed).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { ChannelStatusReceiver } from '../dist/esm/services/newsletter-status.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(n) {
		this.sent.push(n)
	}

	async query() {
		return node('iq', { type: 'result' }, [])
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const h of [...(this.handlers.get(tag) ?? [])]) h(incoming)
	}

	creds() {
		return { me: this.me }
	}
}

const bytes = buildMessageProto({ text: 'halo' })
const statusNode = () => node('status', { from: '120363000000000001@newsletter', id: 'ST1', t: '1700000000' }, [node('plaintext', {}, bytes)])

test('fix1327: concurrent deliveries of one status emit once and ack twice', async () => {
	const port = new FakePort()
	let emits = 0
	const bus = {
		emit: () => {
			emits += 1
			return new Promise((resolve) => setTimeout(resolve, 30))
		}
	}
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitNode('status', statusNode())
	port.emitNode('status', statusNode())
	await wait(200)
	receiver.dispose()
	assert.equal(emits, 1, 'one emit for two concurrent deliveries')
	assert.equal(port.sent.length, 2, 'both deliveries are acked')
})

test('fix1327: a concurrent delivery takes over when the first emit fails', async () => {
	const port = new FakePort()
	let attempts = 0
	let successes = 0
	const bus = {
		emit: () => {
			attempts += 1
			if (attempts === 1) {
				return new Promise((_resolve, reject) => setTimeout(() => reject(new Error('bus down')), 20))
			}
			successes += 1
			return new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitNode('status', statusNode())
	port.emitNode('status', statusNode())
	await wait(250)
	receiver.dispose()
	assert.equal(successes, 1, 'the waiting delivery retries the emit')
	assert.equal(port.sent.length, 1, 'only the successful delivery acks')
})

test('fix1327 control: sequential redelivery emits once and acks twice', async () => {
	const port = new FakePort()
	let emits = 0
	const bus = {
		emit: () => {
			emits += 1
			return new Promise((resolve) => setTimeout(resolve, 30))
		}
	}
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitNode('status', statusNode())
	await wait(150)
	port.emitNode('status', statusNode())
	await wait(150)
	receiver.dispose()
	assert.equal(emits, 1)
	assert.equal(port.sent.length, 2)
})
