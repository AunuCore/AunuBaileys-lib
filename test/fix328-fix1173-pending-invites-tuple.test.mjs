// fix328-fix1173 — batch 3.0.28 item 7 (HB-795 addendum 67):
// pending-invite dedupe keyed on the channel jid alone, so
// two invites for one channel naming different users
// collapsed into one, and a sparse {jid} entry shadowed
// the rich {jid, user_id, state} copy behind it. Identity
// is now the bound tuple: distinct users stay distinct,
// and a sparse entry completes from its rich copy. Trials
// fail without the fix; controls pin distinct channels,
// exact duplicates and the non-object refusal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseNewsletterPendingInvites } from '../dist/esm/services/newsletter.js'

test('fix1173: a sparse entry completes from the rich copy of the same invite', () => {
	const invites = parseNewsletterPendingInvites([
		{ jid: '123@newsletter' },
		{ jid: '123@newsletter', user_id: '628111@s.whatsapp.net', state: 'pending' }
	])
	assert.equal(invites.length, 1)
	assert.equal(invites[0].userId, '628111@s.whatsapp.net')
	assert.equal(invites[0].state, 'pending')
})

test('fix1173: distinct users on one channel are distinct invites', () => {
	const invites = parseNewsletterPendingInvites([
		{ jid: '123@newsletter', user_id: '628111@s.whatsapp.net', state: 'pending' },
		{ jid: '123@newsletter', user_id: '628222@s.whatsapp.net', state: 'pending' }
	])
	assert.equal(invites.length, 2)
	assert.deepEqual(
		invites.map((invite) => invite.userId),
		['628111@s.whatsapp.net', '628222@s.whatsapp.net']
	)
})

test('fix1173 controls: distinct channels, exact duplicates and refusal stand', () => {
	assert.equal(
		parseNewsletterPendingInvites([
			{ jid: '123@newsletter', user_id: '628111@s.whatsapp.net', state: 'pending' },
			{ jid: '456@newsletter', user_id: '628222@s.whatsapp.net', state: 'pending' }
		]).length,
		2
	)
	assert.equal(
		parseNewsletterPendingInvites([
			{ jid: '123@newsletter', user_id: '628111@s.whatsapp.net', state: 'pending' },
			{ jid: '123@newsletter', user_id: '628111@s.whatsapp.net', state: 'pending' }
		]).length,
		1
	)
	assert.throws(
		() => parseNewsletterPendingInvites([42]),
		(error) => error instanceof KernelError && error.code === 'service/invalid-response'
	)
})
