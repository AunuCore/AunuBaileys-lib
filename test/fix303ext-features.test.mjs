// FIX303-EXT regression tests — features cluster:
// - O-1690-A: getNewsletterMetadata used ONE Mex query id with no
//   fallback; it now rotates through the recorded ids in order and
//   returns the first answer that parses.
// - F1: the proto envelopes lottieStickerMessage /
//   audioStickerMessage / groupMentionedMessage / spoilerMessage
//   were unknown to the classifier and the record unwrap, so the
//   messages inside them classified as unknown / missing-media.
// - D-0671-D1 (item 21): fetchInsights + fetchPendingInvites did
//   not exist; fetchInsights sends metric ids as strings and
//   fetchPendingInvites carries user id + country + limit, and
//   both reject malformed answers with structured errors.
// Fully offline, against a fake SessionPort.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { unwrapMessageRecord } from '../dist/esm/services/message-proto.js'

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

const CHANNEL = '120363999999999999@newsletter'

/** Mex responder keyed by query_id; `payloadByQueryId` maps id -> data object (or an Error to throw). */
const mexByQueryId = (payloadByQueryId) => (queryNode) => {
	const queryId = queryNode.content[0].attrs.query_id
	const payload = payloadByQueryId[queryId]
	if (payload instanceof Error) {
		throw payload
	}

	return iqResult([node('result', {}, JSON.stringify({ data: payload ?? {} }))])
}

const queryIdsOf = (port) => port.queries.map((queryNode) => queryNode.content[0].attrs.query_id)
const variablesOf = (port, index = 0) => JSON.parse(new TextDecoder().decode(port.queries[index].content[0].content)).variables

const METADATA_OK = { xwa2_newsletter: { id: CHANNEL, name: 'Kanal Uji' } }

// ---- O-1690-A: metadata query-id rotation -------------------------------------

test('O-1690-A: metadata falls back to the second recorded query id when the primary fails', async () => {
	const port = new FakePort()
	port.responder = mexByQueryId({
		'6563316087068696': new Error('query id retired'),
		'6620195908089573': METADATA_OK
	})
	const newsletter = new NewsletterService(port)
	const metadata = await newsletter.getNewsletterMetadata(CHANNEL)
	assert.equal(metadata.id, CHANNEL)
	assert.equal(metadata.name, 'Kanal Uji')
	assert.deepEqual(queryIdsOf(port), ['6563316087068696', '6620195908089573'], 'ids are tried in recorded rotation order')
})

test('O-1690-A: metadata falls back to the third recorded query id when the first two fail', async () => {
	const port = new FakePort()
	port.responder = mexByQueryId({
		'6563316087068696': new Error('first down'),
		'6620195908089573': new Error('second down'),
		'27456920720571478': METADATA_OK
	})
	const newsletter = new NewsletterService(port)
	const metadata = await newsletter.getNewsletterMetadata(CHANNEL)
	assert.equal(metadata.id, CHANNEL)
	assert.deepEqual(queryIdsOf(port), ['6563316087068696', '6620195908089573', '27456920720571478'])
})

test('O-1690-A: a primary-id success does not touch the fallback ids', async () => {
	const port = new FakePort()
	port.responder = mexByQueryId({ '6563316087068696': METADATA_OK })
	const newsletter = new NewsletterService(port)
	await newsletter.getNewsletterMetadata(CHANNEL)
	assert.deepEqual(queryIdsOf(port), ['6563316087068696'])
})

test('O-1690-A: when every recorded id fails, the fetch rejects after trying all three', async () => {
	const port = new FakePort()
	port.responder = mexByQueryId({
		'6563316087068696': new Error('first down'),
		'6620195908089573': new Error('second down'),
		'27456920720571478': new Error('third down')
	})
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.getNewsletterMetadata(CHANNEL), /third down/)
	assert.deepEqual(queryIdsOf(port), ['6563316087068696', '6620195908089573', '27456920720571478'])
})

// ---- F1: new envelopes unwrap + classify ---------------------------------------

const MEDIA_KEY = new Uint8Array(32).fill(0x42)
// The ready verdict requires the media hash beside the key
// and locator (fix321 media-inspect envelope rules).
const MEDIA_HASH = new Uint8Array(32).fill(0x05)
const stickerEnvelope = (envelopeKey) => ({
	[envelopeKey]: { message: { stickerMessage: { mediaKey: MEDIA_KEY, directPath: '/m/sticker', url: 'https://mmg.whatsapp.net/m/sticker', fileSha256: MEDIA_HASH } } }
})

test('F1: a lottie sticker envelope unwraps to a ready sticker download', () => {
	const inspection = inspectMediaDownload(stickerEnvelope('lottieStickerMessage'))
	assert.equal(inspection.status, 'ready')
	assert.equal(inspection.mediaType, 'sticker')
	assert.deepEqual(inspection.wrappers, ['lottieStickerMessage'])
})

test('F1: an audio sticker envelope unwraps to a ready sticker download', () => {
	const inspection = inspectMediaDownload(stickerEnvelope('audioStickerMessage'))
	assert.equal(inspection.status, 'ready')
	assert.equal(inspection.mediaType, 'sticker')
	assert.deepEqual(inspection.wrappers, ['audioStickerMessage'])
	assert.equal(getMediaType(stickerEnvelope('audioStickerMessage')), 'sticker')
})

test('F1: a lottie sticker carrying its media fields directly classifies as a sticker', () => {
	assert.equal(getMediaType({ lottieStickerMessage: { mediaKey: MEDIA_KEY, directPath: '/m/lottie' } }), 'sticker')
})

test('F1: a spoiler envelope unwraps and marks the inspection as spoiler', () => {
	const inspection = inspectMediaDownload({
		spoilerMessage: { message: { imageMessage: { mediaKey: MEDIA_KEY, directPath: '/m/img', url: 'https://mmg.whatsapp.net/m/img', fileSha256: MEDIA_HASH } } }
	})
	assert.equal(inspection.status, 'ready')
	assert.equal(inspection.mediaType, 'image')
	assert.equal(inspection.spoiler, true)
	assert.deepEqual(inspection.wrappers, ['spoilerMessage'])
})

test('F1: a group-mentioned envelope unwraps to its inner media', () => {
	const inspection = inspectMediaDownload({
		groupMentionedMessage: { message: { imageMessage: { mediaKey: MEDIA_KEY, directPath: '/m/img', url: 'https://mmg.whatsapp.net/m/img', fileSha256: MEDIA_HASH } } }
	})
	assert.equal(inspection.status, 'ready')
	assert.equal(inspection.mediaType, 'image')
	assert.deepEqual(inspection.wrappers, ['groupMentionedMessage'])
})

test('F1: unwrapMessageRecord descends through the new envelopes, including nesting', () => {
	const single = unwrapMessageRecord({ groupMentionedMessage: { message: { extendedTextMessage: { text: 'halo' } } } })
	assert.deepEqual(single.envelopes, ['groupMentionedMessage'])
	assert.deepEqual(single.record, { extendedTextMessage: { text: 'halo' } })

	const nested = unwrapMessageRecord({
		spoilerMessage: { message: { lottieStickerMessage: { message: { stickerMessage: { url: 'https://mmg.whatsapp.net/s' } } } } }
	})
	assert.deepEqual(nested.envelopes, ['spoilerMessage', 'lottieStickerMessage'])
	assert.deepEqual(nested.record, { stickerMessage: { url: 'https://mmg.whatsapp.net/s' } })
})

// ---- D-0671-D1: fetchInsights ---------------------------------------------------

test('D-0671-D1: fetchInsights stringifies numeric metric ids in the sent payload and parses the answer', async () => {
	const port = new FakePort()
	port.responder = mexByQueryId({
		'6563316087068696': {
			xwa2_newsletter_insights: [
				{ metric_id: '7', value: 42 },
				{ metric: 'reach', value: '5' }
			]
		}
	})
	const newsletter = new NewsletterService(port)
	const insights = await newsletter.fetchInsights(CHANNEL, [7, 'reach'])
	assert.deepEqual(variablesOf(port), { newsletter_id: CHANNEL, metric_ids: ['7', 'reach'] }, 'metric ids travel as strings, numbers stringified')
	assert.deepEqual(insights, [
		{ metric: '7', value: 42 },
		{ metric: 'reach', value: 5 }
	])
})

test('D-0671-D1: fetchInsights rejects malformed answers with a structured error', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)

	port.responder = mexByQueryId({ '6563316087068696': { xwa2_newsletter_insights: { nope: true } } })
	await assert.rejects(
		() => newsletter.fetchInsights(CHANNEL, ['reach']),
		(err) => err.code === 'service/invalid-response'
	)

	port.responder = mexByQueryId({ '6563316087068696': { xwa2_newsletter_insights: [{ unexpected: 1 }] } })
	await assert.rejects(
		() => newsletter.fetchInsights(CHANNEL, ['reach']),
		(err) => err.code === 'service/invalid-response'
	)
})

test('D-0671-D1: fetchInsights validates its request at the boundary', async () => {
	const newsletter = new NewsletterService(new FakePort())
	await assert.rejects(
		() => newsletter.fetchInsights(CHANNEL, []),
		(err) => err.code === 'service/invalid-request'
	)
	await assert.rejects(
		() => newsletter.fetchInsights(CHANNEL, [Number.NaN]),
		(err) => err.code === 'service/invalid-request'
	)
})

// ---- D-0671-D1: fetchPendingInvites ----------------------------------------------

test('D-0671-D1: fetchPendingInvites carries user id + country + limit and parses the answer', async () => {
	const port = new FakePort()
	port.responder = mexByQueryId({
		'6563316087068696': {
			xwa2_newsletter_admin: [{ newsletter_id: CHANNEL, user_id: '628222@s.whatsapp.net', state: 'pending' }]
		}
	})
	const newsletter = new NewsletterService(port)
	const invites = await newsletter.fetchPendingInvites('628111@s.whatsapp.net', 'ID', 500)
	assert.deepEqual(variablesOf(port), { user_id: '628111@s.whatsapp.net', country: 'ID', limit: 100 }, 'limit is sanitised to the cap')
	assert.deepEqual(invites, [{ jid: CHANNEL, userId: '628222@s.whatsapp.net', state: 'pending' }])

	await newsletter.fetchPendingInvites('628111@s.whatsapp.net', 'ID')
	assert.equal(variablesOf(port, 1).limit, 25, 'the default limit applies when none is given')
})

test('D-0671-D1: fetchPendingInvites rejects malformed answers with a structured error', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)

	port.responder = mexByQueryId({ '6563316087068696': { xwa2_newsletter_admin: 'not-a-list' } })
	await assert.rejects(
		() => newsletter.fetchPendingInvites('628111@s.whatsapp.net', 'ID'),
		(err) => err.code === 'service/invalid-response'
	)

	port.responder = mexByQueryId({ '6563316087068696': { xwa2_newsletter_admin: [42] } })
	await assert.rejects(
		() => newsletter.fetchPendingInvites('628111@s.whatsapp.net', 'ID'),
		(err) => err.code === 'service/invalid-response'
	)
})

test('D-0671-D1: fetchPendingInvites validates its request at the boundary', async () => {
	const newsletter = new NewsletterService(new FakePort())
	await assert.rejects(
		() => newsletter.fetchPendingInvites('', 'ID'),
		(err) => err.code === 'service/invalid-request'
	)
	await assert.rejects(
		() => newsletter.fetchPendingInvites('628111@s.whatsapp.net', ''),
		(err) => err.code === 'service/invalid-request'
	)
})
