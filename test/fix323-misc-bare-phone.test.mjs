// fix323-misc-bare-phone.test.mjs — batch 3.0.23 G2b item 32:
// HB-849 addendum 20 (bare phone_number takes the phone-format alphabet).
// Fully offline against the identity helpers and the group parser.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseGroupNode } from '../dist/esm/services/groups.js'
import { barePhonePnAddressOf, participantIdOf } from '../dist/esm/services/iq.js'

const participant = (attrs) => ({ tag: 'participant', attrs })

test('HB-849 addendum 20: letters in a bare phone_number fabricate no PN', () => {
	assert.equal(barePhonePnAddressOf('abc123def'), undefined)
	assert.equal(barePhonePnAddressOf('628111x'), undefined)
	assert.equal(participantIdOf(participant({ phone_number: 'abc123def' })), undefined)
})

test('HB-849 addendum 20: a formatted bare number still resolves to its PN', () => {
	assert.equal(barePhonePnAddressOf('+62 811-111'), '62811111@s.whatsapp.net')
	assert.equal(barePhonePnAddressOf('(628) 111.222'), '628111222@s.whatsapp.net')
	assert.equal(participantIdOf(participant({ phone_number: '+62 811-111' })), '62811111@s.whatsapp.net')
})

test('HB-849 addendum 20: a leading-zero bare number stays refused, like the roster gate', () => {
	assert.equal(barePhonePnAddressOf('00628111'), undefined)
})

test('HB-849 addendum 20: the roster surfaces a spaced phone_number the identity source accepts', () => {
	const metadata = parseGroupNode({
		tag: 'group',
		attrs: { id: '120363000@g.us', subject: 'S' },
		content: [participant({ phone_number: '+62 811-111' })]
	})
	assert.deepEqual(
		metadata.participants.map((entry) => entry.id),
		['62811111@s.whatsapp.net']
	)
})

test('HB-849 addendum 20: a letter-bearing roster phone_number names nobody', () => {
	const metadata = parseGroupNode({
		tag: 'group',
		attrs: { id: '120363000@g.us', subject: 'S' },
		content: [participant({ phone_number: 'abc123def' })]
	})
	assert.deepEqual(metadata.participants, [])
})
