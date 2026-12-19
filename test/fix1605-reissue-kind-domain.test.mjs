// fix1605-reissue-kind-domain.test.mjs — batch 3.0.32 item 37
// HB-1028 addendum 4: chargeChallengeReissue treated every
// kind other than 'qr' as 'code', so a bogus kind from a JS
// host spent the code reissue budget without a verdict, and a
// bogus refund freed it again.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'

const hasCode = (code) => (err) => err && err.code === code

test('HB-1028 add. 4: a bogus kind refuses structured on charge and refund', () => {
	const machine = new PairingMachine()
	for (const kind of ['bogus', 'QR', '', undefined, null, 42]) {
		assert.throws(() => machine.chargeChallengeReissue(kind), hasCode('session/bad-reissue-kind'), String(kind))
		assert.throws(() => machine.refundChallengeReissue(kind), hasCode('session/bad-reissue-kind'), String(kind))
	}
})

test('HB-1028 add. 4: bogus charges spend nothing from the code budget', () => {
	const machine = new PairingMachine()
	assert.throws(() => machine.chargeChallengeReissue('bogus'), hasCode('session/bad-reissue-kind'))
	// Initial + 3 reissues still available in full.
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	assert.throws(() => machine.chargeChallengeReissue('code'), hasCode('session/challenge-reissue-exhausted'))
	// A bogus refund frees nothing either.
	assert.throws(() => machine.refundChallengeReissue('bogus'), hasCode('session/bad-reissue-kind'))
	assert.throws(() => machine.chargeChallengeReissue('code'), hasCode('session/challenge-reissue-exhausted'))
	machine.refundChallengeReissue('code')
	machine.chargeChallengeReissue('code')
})
