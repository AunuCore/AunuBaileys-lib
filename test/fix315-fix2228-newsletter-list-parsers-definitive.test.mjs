// fix2228 (HB-896 addendum 3): the four newsletter list
// parsers surfaced their entries beside a definitive
// refusal field on the array, the envelope, or an entry.
// Each now refuses invalid-response whole, like a malformed
// entry. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	parseNewsletterInsights,
	parseNewsletterPendingInvites,
	parseNewsletterReactionSenders,
	parseNewsletterSubscribedList
} from '../dist/esm/services/newsletter.js'

const CHANNEL = '12345@newsletter'
const USER = '628111@s.whatsapp.net'
const definitiveArray = (entries, extra = { error: 'failed' }) => Object.assign([...entries], extra)

const parsers = [
	{
		name: 'insights',
		parse: parseNewsletterInsights,
		entry: () => ({ metric: 'views', value: 5 }),
		envelope: (entries) => ({ insights: entries }),
		check: (parsed) => assert.deepEqual(parsed, [{ metric: 'views', value: 5 }])
	},
	{
		name: 'pending invites',
		parse: parseNewsletterPendingInvites,
		entry: () => ({ jid: CHANNEL, user_id: USER, state: 'pending' }),
		envelope: (entries) => ({ invites: entries }),
		check: (parsed) => assert.deepEqual(parsed, [{ jid: CHANNEL, userId: USER, state: 'pending' }])
	},
	{
		name: 'subscribed list',
		parse: parseNewsletterSubscribedList,
		entry: () => ({ id: CHANNEL, name: 'Chan' }),
		envelope: (entries) => ({ newsletters: entries }),
		check: (parsed) => {
			assert.equal(parsed.length, 1)
			assert.equal(parsed[0].id, CHANNEL)
			assert.equal(parsed[0].name, 'Chan')
		}
	},
	{
		name: 'reaction senders',
		parse: parseNewsletterReactionSenders,
		entry: () => ({ jid: USER }),
		envelope: (entries) => ({ senders: entries }),
		check: (parsed) => assert.deepEqual(parsed, [USER])
	}
]

for (const { name, parse, entry, envelope, check } of parsers) {
	test(`fix2228 control: lawful ${name} list and envelope parse`, () => {
		check(parse([entry()]))
		check(parse(envelope([entry()])))
	})

	test(`fix2228: definitive ${name} array, envelope, and entry refuse`, () => {
		const cases = [
			['array error', definitiveArray([entry()])],
			['array acknowledged:false', definitiveArray([entry()], { acknowledged: false })],
			['envelope error', { ...envelope([entry()]), error: 'failed' }],
			['envelope acknowledged:false', { ...envelope([entry()]), acknowledged: false }],
			['entry error', [{ ...entry(), error: 'failed' }]],
			['entry acknowledged:false', [{ ...entry(), acknowledged: false }]]
		]
		for (const [label, payload] of cases) {
			assert.throws(
				() => parse(payload),
				(err) => err.code === 'service/invalid-response',
				`${name} ${label}`
			)
		}
	})

	test(`fix2228 contrast: error-only ${name} payload refuses the same way`, () => {
		assert.throws(
			() => parse({ error: 'failed' }),
			(err) => err.code === 'service/invalid-response'
		)
	})
}
