// fix2472 (HB-975 addendum 123): lawful port, bus, and
// slot material carrying a definitive failure field was
// accepted by ChannelStatusReceiver, ChannelStatusService,
// and makeNewsletterStatusSender, and sends landed. Each
// layer now takes its invalid-port verdict (fetchMetadata
// its invalid-input one), the service query slot is
// judged at fetchStatuses, and a definitive receiver
// unsubscribe handle refuses at start. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusReceiver, ChannelStatusService, makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'

const hasCode = (code) => (err) => err && err.code === code
const definitive = [{ error: 'port failed' }, { acknowledged: false }, { errors: ['port failed'] }]
const fetchMetadata = async () => ({ id: '12345@newsletter', viewerRole: 'OWNER' })

const receiverPort = () => ({ onNode: () => () => {}, sendNode: async () => {} })
const servicePort = () => ({ sendNode: async () => {} })
const senderPort = () => ({ sendNode: async () => {}, query: async () => ({ tag: 'iq', attrs: {} }) })
const bus = () => ({ emit: () => {} })

test('fix2472 control: empty refusal spellings construct all three surfaces and send', async () => {
	const rPort = receiverPort()
	rPort.error = 0
	rPort.onNode.errors = []
	rPort.sendNode.error = ''
	const rBus = bus()
	rBus.errors = []
	rBus.emit.error = ''
	const receiver = new ChannelStatusReceiver(rPort, rBus)
	receiver.start()
	receiver.dispose()

	const sPort = servicePort()
	sPort.errors = []
	sPort.sendNode.acknowledged = true
	const fetchSlot = Object.assign(async () => ({ id: '12345@newsletter', viewerRole: 'OWNER' }), { error: '' })
	const service = new ChannelStatusService(sPort, fetchSlot, bus())
	assert.equal(service.name, 'channel-status')

	const sendPort = senderPort()
	sendPort.acknowledged = true
	sendPort.sendNode.errors = []
	sendPort.query.error = 0
	const sender = makeNewsletterStatusSender(sendPort)
	const node = await sender.sendStatus({ jid: '12345@newsletter', content: { text: 'hi' } })
	assert.equal(node.tag, 'message')
})

test('fix2472: definitive receiver material refuses invalid-port', () => {
	for (const extra of definitive) {
		const byPort = receiverPort()
		Object.assign(byPort, extra)
		assert.throws(() => new ChannelStatusReceiver(byPort), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const byOnNode = receiverPort()
		Object.assign(byOnNode.onNode, extra)
		assert.throws(() => new ChannelStatusReceiver(byOnNode), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const bySendNode = receiverPort()
		Object.assign(bySendNode.sendNode, extra)
		assert.throws(() => new ChannelStatusReceiver(bySendNode), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const byBus = bus()
		Object.assign(byBus, extra)
		assert.throws(() => new ChannelStatusReceiver(receiverPort(), byBus), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const byEmit = bus()
		Object.assign(byEmit.emit, extra)
		assert.throws(() => new ChannelStatusReceiver(receiverPort(), byEmit), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))
	}
})

test('fix2472: definitive service material refuses its verdict', () => {
	for (const extra of definitive) {
		const byPort = servicePort()
		Object.assign(byPort, extra)
		assert.throws(() => new ChannelStatusService(byPort, fetchMetadata), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const bySendNode = servicePort()
		Object.assign(bySendNode.sendNode, extra)
		assert.throws(() => new ChannelStatusService(bySendNode, fetchMetadata), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const byBus = bus()
		Object.assign(byBus, extra)
		assert.throws(() => new ChannelStatusService(servicePort(), fetchMetadata, byBus), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const byEmit = bus()
		Object.assign(byEmit.emit, extra)
		assert.throws(() => new ChannelStatusService(servicePort(), fetchMetadata, byEmit), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const byFetch = Object.assign(async () => ({}), extra)
		assert.throws(() => new ChannelStatusService(servicePort(), byFetch), hasCode('newsletter-status/invalid-input'), JSON.stringify(extra))
	}
})

test('fix2472: definitive sender material refuses invalid-port', () => {
	for (const extra of definitive) {
		const byPort = senderPort()
		Object.assign(byPort, extra)
		assert.throws(() => makeNewsletterStatusSender(byPort), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const bySendNode = senderPort()
		Object.assign(bySendNode.sendNode, extra)
		assert.throws(() => makeNewsletterStatusSender(bySendNode), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))

		const byQuery = senderPort()
		Object.assign(byQuery.query, extra)
		assert.throws(() => makeNewsletterStatusSender(byQuery), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))
	}
})

test('fix2472: a definitive service query slot refuses invalid-port at fetchStatuses', async () => {
	for (const extra of definitive) {
		const port = servicePort()
		port.query = Object.assign(async () => ({ tag: 'iq', attrs: {} }), extra)
		const service = new ChannelStatusService(port, fetchMetadata)
		await assert.rejects(service.fetchStatuses('12345@newsletter'), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))
	}
})

test('fix2472: a definitive receiver unsubscribe handle refuses invalid-port at start', () => {
	for (const extra of definitive) {
		const handle = Object.assign(() => {}, extra)
		const port = { onNode: () => handle, sendNode: async () => {} }
		const receiver = new ChannelStatusReceiver(port)
		assert.throws(() => receiver.start(), hasCode('newsletter-status/invalid-port'), JSON.stringify(extra))
	}
})

test('fix2472 contrast: an error-only port refuses the same way on all three surfaces', () => {
	assert.throws(() => new ChannelStatusReceiver({ error: 'port failed' }), hasCode('newsletter-status/invalid-port'))
	assert.throws(() => new ChannelStatusService({ error: 'port failed' }, fetchMetadata), hasCode('newsletter-status/invalid-port'))
	assert.throws(() => makeNewsletterStatusSender({ error: 'port failed' }), hasCode('newsletter-status/invalid-port'))
})
