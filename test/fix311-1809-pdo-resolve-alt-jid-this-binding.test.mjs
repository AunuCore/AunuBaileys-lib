// fix311-1809 — HB-775 addendum 11: buildPdoResendKeys called
// the host resolveAltJid resolver free, so a method-style
// resolver ran with `this` undefined, threw, and was swallowed
// as "no alternate form known". The resolver now runs with the
// input object as receiver. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const PEER = '628222@s.whatsapp.net'
const PEER_LID = '999888@lid'

test('fix1809: a method-style resolveAltJid enumerates the alternate-form keys', () => {
	const input = {
		targetId: 'M1809',
		targetRemoteJid: PEER,
		targetParticipant: PEER,
		targetFromMe: false,
		altMap: { [PEER]: PEER_LID },
		resolveAltJid(jid) {
			this.calls = (this.calls ?? 0) + 1
			return this.altMap?.[jid]
		}
	}
	const keys = buildPdoResendKeys(input)
	assert.equal(keys.length, 4, `base, alt-participant, alt-chat and both-alts keys, saw ${JSON.stringify(keys)}`)
	assert.ok(keys.some((key) => key.remoteJid === PEER_LID), 'the alternate chat form is enumerated')
	assert.ok(input.calls >= 1, 'the resolver state landed on the input object')
})
