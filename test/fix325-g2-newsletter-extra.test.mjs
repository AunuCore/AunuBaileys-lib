// fix325-g2-newsletter-extra.test.mjs — batch 3.0.25 G2
// additions from the G1 report: item 237 (HB-849 add.29
// userJidField canonical), item 238 (HB-1018 add.104
// displayTextValue trim-empty), item 239 (HB-982 add.140
// outbound name/description bound), slice item 33 (HB-631
// add.6 newsletter dispose latch), slice item 35 (HB-1018
// add.99 forwarded display alphabet), slice item 73
// (HB-729 add.21 batch unknown keys).

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	NewsletterService,
	normalizeForwardedNewsletterInfo,
	parseNewsletterMetadata,
	parseNewsletterPendingInvites
} from '../dist/esm/services/newsletter.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const isInvalidRequest = (err) => err?.code === 'service/invalid-request'
const isDisposed = (err) => err?.code === 'service/disposed'
const CHANNEL = '120363999999999999@newsletter'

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
		if (this.responder) {
			return this.responder(queriedNode)
		}

		const metadata = { id: CHANNEL, name: 'Kanal' }
		return iqResult([
			node(
				'result',
				{},
				JSON.stringify({
					data: {
						xwa2_newsletter: metadata,
						xwa2_newsletter_create: metadata,
						xwa2_newsletter_update: {},
						xwa2_newsletter_join_v2: {},
						xwa2_newsletter_leave_v2: {},
						xwa2_newsletter_mute_v2: {},
						xwa2_newsletter_unmute_v2: {},
						xwa2_newsletter_delete_v2: {}
					}
				})
			)
		])
	}

	onNode(tag, handler) {
		this.handlers.set(tag, handler)
		return () => this.handlers.delete(tag)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}
}

test('item 237: pending-invite userId binds canonical — ghost spellings omitted, device form canonicalises', () => {
	const invites = parseNewsletterPendingInvites([
		{ user_id: '00123@s.whatsapp.net', state: 'pending' },
		{ user_id: '628123:5@s.whatsapp.net', state: 'pending' },
		{ user_id: '628123@s.whatsapp.net', state: 'pending' },
		{ user_id: `${'1'.repeat(33)}@s.whatsapp.net`, state: 'pending' }
	])
	const userIds = invites.map((invite) => invite.userId).filter((userId) => userId !== undefined)
	assert.deepEqual(userIds, ['628123@s.whatsapp.net'], 'one canonical person; leading-zero/device/>32-digit spellings surface no ghost userId')
	assert.equal(invites.length, 2, 'the ghost spellings collapse into the state-only entry instead of splitting dedupe')
})

test('item 238: a blank thread name/description counts as absent and the flat value answers', () => {
	const metadata = parseNewsletterMetadata({
		id: CHANNEL,
		name: 'Real Name',
		description: 'Real description',
		thread_metadata: { name: '   ', description: '  ' }
	})
	assert.equal(metadata.name, 'Real Name')
	assert.equal(metadata.description, 'Real description')
	const blankOnly = parseNewsletterMetadata({ id: CHANNEL, name: '   ' })
	// Item 115: a nameless payload omits name — blank counts
	// as absent (undefined), never as an empty string.
	assert.equal(blankOnly.name, undefined, 'a blank-only name surfaces as no name, not as spaces')
	assert.equal(blankOnly.description, undefined)
})

test('item 239: create/update name and description take the display cap and alphabet', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.createNewsletter('x'.repeat(4097)), isInvalidRequest)
	await assert.rejects(() => newsletter.createNewsletter('Bad\u202eName'), isInvalidRequest)
	await assert.rejects(() => newsletter.createNewsletter('Kanal', 'desc\u0007ription'), isInvalidRequest)
	await assert.rejects(() => newsletter.createNewsletter('Kanal', 'y'.repeat(4097)), isInvalidRequest)
	await assert.rejects(() => newsletter.updateNewsletterName(CHANNEL, 'Bad\u202eName\u0007'), isInvalidRequest)
	await assert.rejects(() => newsletter.updateNewsletterDescription(CHANNEL, 'z'.repeat(4097)), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	await newsletter.updateNewsletterDescription(CHANNEL, '')
	assert.equal(port.queries.length, 1, 'control: the empty description clear stays legal')
})

test('slice 35: forwarded newsletter name/accessibility take the display alphabet and cap', () => {
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: 'Bad\u202eName' }),
		isInvalidRequest
	)
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: 'x'.repeat(4097) }),
		isInvalidRequest
	)
	assert.throws(
		() =>
			normalizeForwardedNewsletterInfo({
				newsletterJid: CHANNEL,
				newsletterName: 'Kanal',
				accessibilityText: 'teks\u0007akses'
			}),
		isInvalidRequest
	)
	const ok = normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: 'Kanal Bagus', accessibilityText: 'teks akses' })
	assert.equal(ok.newsletterName, 'Kanal Bagus')
})

test('slice 73: batch options refuse unknown keys instead of falling to defaults', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMS: 5 }), isInvalidRequest)
	await assert.rejects(() => newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: 0, bogus: true }), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: 0 })
	assert.deepEqual(outcomes, [{ jid: CHANNEL, ok: true }])
})

test('slice 33: NewsletterService refuses after dispose, emits nothing, and recovers on start', async () => {
	const port = new FakePort()
	const events = []
	const bus = {
		emit(event, payload) {
			events.push([event, payload])
		}
	}
	const newsletter = new NewsletterService(port, bus)
	newsletter.dispose()
	await assert.rejects(() => newsletter.followNewsletter(CHANNEL), isDisposed)
	await assert.rejects(() => newsletter.getNewsletterMetadata(CHANNEL), isDisposed)
	await assert.rejects(() => newsletter.createNewsletter('Kanal'), isDisposed)
	assert.equal(port.queries.length, 0)
	assert.equal(events.length, 0)
	newsletter.start()
	await newsletter.followNewsletter(CHANNEL)
	assert.equal(events.length, 1, 'control: start clears the latch')
	newsletter.dispose()
})
