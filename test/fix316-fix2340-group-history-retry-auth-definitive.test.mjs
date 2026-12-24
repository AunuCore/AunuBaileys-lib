// fix2340 (HB-849 addendum 41): authorizeGroupHistoryRetry
// material carrying a definitive refusal field beside its
// lawful facts — the input record, the alternatesOf hook,
// or the alternates array it answers — still authorized
// the history bundle. Each now fails closed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { authorizeGroupHistoryRetry } from '../dist/esm/services/group-history.js'

const RECIPIENT = '628111@s.whatsapp.net'
const REQUESTER = '628222@s.whatsapp.net'
const lawfulAlternates = (jid) => (jid === RECIPIENT ? [REQUESTER] : [])

test('fix2340 control: a linked alternate authorizes, a stranger does not', () => {
	assert.equal(
		authorizeGroupHistoryRetry({ bundleRecipient: RECIPIENT, requester: REQUESTER, alternatesOf: lawfulAlternates }),
		true
	)
	assert.equal(authorizeGroupHistoryRetry({ bundleRecipient: RECIPIENT, requester: RECIPIENT }), true)
	assert.equal(authorizeGroupHistoryRetry({ bundleRecipient: RECIPIENT, requester: REQUESTER }), false)
})

test('fix2340: a definitive input, hook or alternates array fails closed', () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const input = Object.assign({ bundleRecipient: RECIPIENT, requester: RECIPIENT }, extra)
		assert.equal(authorizeGroupHistoryRetry(input), false, JSON.stringify(extra))

		const hook = Object.assign((jid) => lawfulAlternates(jid), extra)
		assert.equal(
			authorizeGroupHistoryRetry({ bundleRecipient: RECIPIENT, requester: REQUESTER, alternatesOf: hook }),
			false,
			JSON.stringify(extra)
		)

		const alternatesOf = (jid) => (jid === RECIPIENT ? Object.assign([REQUESTER], extra) : [])
		assert.equal(
			authorizeGroupHistoryRetry({ bundleRecipient: RECIPIENT, requester: REQUESTER, alternatesOf }),
			false,
			JSON.stringify(extra)
		)
	}
})

test('fix2340 contrast: an error-only input fails closed the same way', () => {
	assert.equal(authorizeGroupHistoryRetry({ error: 'not issued' }), false)
})
