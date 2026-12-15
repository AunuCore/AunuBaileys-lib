// fix324-groups-live-array-reads.test.mjs — batch 3.0.24
// item 24 (HB-1004 addendum 254): length claims and walks
// of live host arrays ran outside any guard in contacts
// onWhatsApp, newsletter fetchInsights/batch, and the
// newsletter parsers — a throwing length/iterator/element
// getter escaped raw instead of the site's structured
// verdict. Trials fail without the fix; controls pin the
// healthy paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ContactsService } from '../dist/esm/services/contacts.js'
import {
	NewsletterService,
	parseNewsletterInsights,
	parseNewsletterPendingInvites,
	parseNewsletterSubscribedList
} from '../dist/esm/services/newsletter.js'

const CHANNEL = '120363000000000111@newsletter'
const hasCode = (code) => (err) => err && err.code === code

const throwingLength = (items) => {
	const proxy = new Proxy(items, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				throw new Error('length boom')
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	return proxy
}

const throwingIterator = (items) => {
	const proxy = new Proxy(items, {
		get(target, prop, receiver) {
			if (prop === Symbol.iterator) {
				return () => {
					throw new Error('iterator boom')
				}
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	return proxy
}

const throwingElement = (items) => {
	const proxy = new Proxy(items, {
		get(target, prop, receiver) {
			if (prop === '0') {
				throw new Error('element boom')
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	return proxy
}

const makePort = () => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => ({
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { xwa2_newsletter_join_v2: {} } })) }]
	})
})

test('item 24: onWhatsApp length getter throwing refuses structurally', async () => {
	const contacts = new ContactsService(makePort())
	await assert.rejects(() => contacts.onWhatsApp(throwingLength(['628111'])), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.onWhatsApp(throwingIterator(['628111'])), hasCode('service/invalid-request'))
})

test('item 24: fetchInsights length/iterator/element getters refuse structurally', async () => {
	const newsletter = new NewsletterService(makePort())
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, throwingLength(['views'])), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, throwingIterator(['views'])), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.fetchInsights(CHANNEL, throwingElement(['views'])), hasCode('service/invalid-request'))
})

test('item 24: newsletterBatchAction length/iterator getters refuse structurally', async () => {
	const newsletter = new NewsletterService(makePort())
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', throwingLength([CHANNEL]), { delayMs: 0 }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', throwingIterator([CHANNEL]), { delayMs: 0 }),
		hasCode('service/invalid-request')
	)
})

test('item 24: parser walks refuse structurally on throwing iterators', () => {
	assert.throws(() => parseNewsletterInsights(throwingIterator([{ metric: 'views', value: 3 }])), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterPendingInvites(throwingIterator([{ jid: CHANNEL }])), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterSubscribedList(throwingIterator([{ id: CHANNEL }])), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterInsights(throwingElement([{ metric: 'views', value: 3 }])), hasCode('service/invalid-response'))
})

test('item 24 control: healthy lists still parse and batch', async () => {
	assert.deepEqual(parseNewsletterInsights([{ metric: 'views', value: 3 }]), [{ metric: 'views', value: 3 }])
	assert.equal(parseNewsletterSubscribedList([{ id: CHANNEL }]).length, 1)
	const newsletter = new NewsletterService(makePort())
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: 0 })
	assert.deepEqual(outcomes, [{ jid: CHANNEL, ok: true }])
})
