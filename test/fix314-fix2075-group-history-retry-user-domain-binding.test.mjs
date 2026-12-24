// fix2075 (HB-849 addendum 38): authorizeGroupHistoryRetry
// keyed any parseable address, so a group/newsletter/'0@…'
// spelling on both sides authorized itself, while a
// leading-zero recipient never matched its canonical
// requester. Keys are canonical user addresses now, fail
// closed otherwise. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { authorizeGroupHistoryRetry } from '../dist/esm/services/group-history.js'

for (const ghost of ['123@g.us', '120363999@newsletter', '0@s.whatsapp.net', '0@lid', 'abc@s.whatsapp.net', 'status@broadcast']) {
	test(`fix2075: ghost identity ${ghost} never authorizes itself`, () => {
		assert.equal(authorizeGroupHistoryRetry({ bundleRecipient: ghost, requester: ghost }), false)
		assert.equal(
			authorizeGroupHistoryRetry({ bundleRecipient: '628111@s.whatsapp.net', requester: ghost, ownId: ghost }),
			false
		)
	})
}

test('fix2075: a leading-zero recipient matches its canonical requester', () => {
	assert.equal(
		authorizeGroupHistoryRetry({ bundleRecipient: '00628111@s.whatsapp.net', requester: '628111@s.whatsapp.net' }),
		true
	)
	assert.equal(
		authorizeGroupHistoryRetry({ bundleRecipient: '628111@s.whatsapp.net', requester: '00628111:5@s.whatsapp.net' }),
		true
	)
})

test('fix2075 control: recipient, own id, hosted and alternate forms still authorize', () => {
	assert.equal(
		authorizeGroupHistoryRetry({ bundleRecipient: '628111@s.whatsapp.net', requester: '628111@hosted' }),
		true
	)
	assert.equal(
		authorizeGroupHistoryRetry({
			bundleRecipient: '628111@s.whatsapp.net',
			requester: '999888@lid',
			alternatesOf: (jid) => (jid === '628111@s.whatsapp.net' ? ['999888@lid'] : [])
		}),
		true
	)
	assert.equal(
		authorizeGroupHistoryRetry({ bundleRecipient: '628111@s.whatsapp.net', requester: '628222@s.whatsapp.net' }),
		false
	)
})
