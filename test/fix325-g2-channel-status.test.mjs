// fix325-g2-channel-status.test.mjs — batch 3.0.25 G2 items
// 132 (HB-1051 addendum 2: ack after emit settles) and 225
// (D-1704-C addendum 2: media publish, status list,
// attribution, ack echo/parse facets).

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import {
	NEWSLETTER_STATUS_ATTRIBUTION_TYPE,
	ChannelStatusReceiver,
	ChannelStatusService,
	buildChannelStatusAckNode,
	buildChannelStatusAttribution,
	buildChannelStatusListNode,
	buildChannelStatusPublishNode,
	parseChannelStatusList,
	parseNewsletterStatusAck
} from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000111@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const statusStanza = (attrs = {}) =>
	node('status', { from: CHANNEL, type: 'text', t: '1700000002', id: 'ST-1', ...attrs }, [
		node('plaintext', {}, buildMessageProto({ text: 'Status kanal' }))
	])

const makePort = (sendImpl) => {
	const handlers = new Map()
	const sent = []
	const queries = []
	return {
		sent,
		queries,
		emitStatus(stanza) {
			handlers.get('status')?.(stanza)
		},
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode(stanza) {
			sent.push(stanza)
			return sendImpl ? sendImpl(stanza) : undefined
		},
		async query(stanza) {
			queries.push(stanza)
			return node('iq', { type: 'result' }, [
				node('statuses', {}, [
					node('status', { id: 'S1', server_id: 'SRV-1', t: '1700000002', type: 'media', is_sender: 'true' }, [
						node('plaintext', { mediatype: 'image' })
					]),
					node('status', { id: 'S2', t: '0x10', is_sender: 'false' }),
					node('status', { t: '1700000002' })
				])
			])
		}
	}
}

test('item 132: the ack waits for the emit — a rejecting emit withholds mark and ack', async () => {
	const port = makePort()
	let failEmit = true
	const events = []
	const bus = {
		emit(event, payload) {
			if (failEmit) {
				return Promise.reject(new Error('emit boom'))
			}

			events.push(payload)
			return undefined
		}
	}
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(statusStanza())
	await flush()
	assert.equal(port.sent.length, 0, 'no ack while the emit failed')
	failEmit = false
	port.emitStatus(statusStanza())
	await flush()
	assert.equal(events.length, 1, 'the redelivery retries the emit')
	assert.equal(port.sent.length, 1, 'the ack departs after the emit lands')
	receiver.dispose()
})

test('item 132: a sync emit throw withholds the ack instead of locking redelivery', async () => {
	const port = makePort()
	let failEmit = true
	const events = []
	const bus = {
		emit(event, payload) {
			if (failEmit) {
				throw new Error('sync emit boom')
			}

			events.push(payload)
		}
	}
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()
	port.emitStatus(statusStanza())
	await flush()
	assert.equal(port.sent.length, 0)
	failEmit = false
	port.emitStatus(statusStanza())
	await flush()
	assert.equal(events.length, 1)
	assert.equal(port.sent.length, 1)
	receiver.dispose()
})

test('item 225: a media publish stamps media_id, mediatype and type media', () => {
	const built = buildChannelStatusPublishNode({
		jid: CHANNEL,
		id: 'ST-9',
		content: { text: 'caption' },
		mediaId: 'MEDIA-1',
		mediaType: 'image'
	})
	assert.equal(built.attrs.media_id, 'MEDIA-1')
	assert.equal(built.attrs.type, 'media')
	assert.equal(built.content[0].attrs.mediatype, 'image')
	assert.throws(
		() => buildChannelStatusPublishNode({ jid: CHANNEL, id: 'ST-9', content: { text: 'x' }, mediaId: 'bad id' }),
		(err) => err?.code === 'newsletter-status/invalid-input'
	)
})

test('item 225: the attribution object carries type 9 and canBeReshared', () => {
	assert.equal(NEWSLETTER_STATUS_ATTRIBUTION_TYPE, 9)
	assert.deepEqual(buildChannelStatusAttribution(), {
		statusAttributions: [{ type: 9 }],
		featureEligibilities: { canBeReshared: true }
	})
	const built = buildChannelStatusPublishNode({ jid: CHANNEL, id: 'ST-10', content: { text: 'Halo' }, attribution: true })
	assert.equal(built.tag, 'status')
})

test('item 225: the status list iq and parser follow the recorded shape', async () => {
	const listNode = buildChannelStatusListNode(CHANNEL, 10)
	assert.equal(listNode.attrs.xmlns, 'newsletter')
	assert.equal(listNode.content[0].tag, 'statuses')
	assert.equal(listNode.content[0].attrs.jid, CHANNEL)
	assert.equal(listNode.content[0].attrs.count, '10')
	const port = makePort()
	const service = new ChannelStatusService(port, async () => ({ id: CHANNEL, viewerRole: 'OWNER' }))
	const entries = await service.fetchStatuses(CHANNEL, 10)
	assert.equal(entries.length, 2, 'the id-less entry states no status')
	assert.deepEqual(entries[0], {
		id: 'S1',
		serverId: 'SRV-1',
		messageTimestamp: 1700000002000,
		type: 'media',
		isSender: true,
		mediaType: 'image'
	})
	assert.equal(entries[1].messageTimestamp, undefined, 'a hex t states no timestamp')
	assert.equal(entries[1].isSender, false)
	const parsed = parseChannelStatusList(port.queries.length === 1 ? node('iq', {}, [node('statuses', {}, [])]) : undefined)
	assert.deepEqual(parsed, [])
})

test('item 225: the ack carries server_id with a status echo, and the parser surfaces the facets', () => {
	const stanza = statusStanza({ server_id: 'SRV-7' })
	const ack = buildChannelStatusAckNode(stanza)
	assert.equal(ack.attrs.server_id, 'SRV-7')
	assert.equal(ack.content[0].tag, 'status')
	assert.equal(ack.content[0].attrs.server_id, 'SRV-7')
	const parsed = parseNewsletterStatusAck(ack)
	assert.equal(parsed.serverId, 'SRV-7')
	assert.equal(parsed.echoedServerId, 'SRV-7')
	assert.throws(
		() =>
			parseNewsletterStatusAck(
				node('ack', { class: 'status', server_id: 'SRV-8' }, [
					node('application_error', { code: '463', text: 'rate limited' }),
					node('status', { server_id: 'SRV-8' })
				])
			),
		(err) => err?.code === 'newsletter-status/ack-error' && err.context?.applicationCode === '463' && err.context?.echoedServerId === 'SRV-8'
	)
})
