// fix331-1556 — HB-849 addendum 37: reaction senders
// bound only by length/surrogate, so ghost identities
// ('not-a-jid', '123@newsletter') surfaced as senders,
// the examined loop ran unbounded behind the unique
// cap, and a revoked entry escaped raw.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterReactionSenders } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix1556: ghost sender identities refuse structured', () => {
	assert.throws(() => parseNewsletterReactionSenders(['not-a-jid']), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterReactionSenders(['123@newsletter']), hasCode('service/invalid-response'))
	assert.throws(() => parseNewsletterReactionSenders(['120363000000000000@g.us']), hasCode('service/invalid-response'))
})

test('fix1556: senders canonicalise and dedupe across spellings', () => {
	const senders = parseNewsletterReactionSenders(['628111@hosted', '628111@s.whatsapp.net', '628111:5@s.whatsapp.net', '999@hosted.lid'])
	assert.deepEqual(senders, ['628111@s.whatsapp.net', '999@lid'])
})

test('fix1556: a duplicate flood refuses under the examined bound', () => {
	const dup = Array.from({ length: 100000 }, () => '628111@s.whatsapp.net')
	assert.throws(() => parseNewsletterReactionSenders(dup), hasCode('service/invalid-response'))
})

test('fix1556: a revoked entry takes the structured verdict', () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	assert.throws(() => parseNewsletterReactionSenders([proxy]), hasCode('service/invalid-response'))
})

test('fix1556 control: an ordinary sender list still parses', () => {
	assert.deepEqual(parseNewsletterReactionSenders(['628111@s.whatsapp.net', '628222@s.whatsapp.net']), [
		'628111@s.whatsapp.net',
		'628222@s.whatsapp.net'
	])
	assert.deepEqual(parseNewsletterReactionSenders({ senders: [{ jid: '628111@s.whatsapp.net' }] }), ['628111@s.whatsapp.net'])
})
