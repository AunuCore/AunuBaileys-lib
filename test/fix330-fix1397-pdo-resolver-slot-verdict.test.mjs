// fix1397 (HB-1004 addendum 348): a present-but-invalid
// resolveAltJid slot (a number, a revoked callable) degraded
// silently to "no alternate known", indistinguishable from
// an absent resolver — the enumeration minted fewer keys
// than the host configured. A present unusable slot now
// takes the pdo-resend/invalid-input verdict; a live
// resolver that fails still degrades.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const PN = '628222@s.whatsapp.net'
const LID = '628222@lid'

const baseInput = () => ({
	targetId: 'MSG1',
	targetRemoteJid: PN,
	targetParticipant: PN,
	targetFromMe: false,
	ownJids: ['628111@s.whatsapp.net']
})

const revokedFunction = () => {
	const revocable = Proxy.revocable(() => {}, {})
	revocable.revoke()
	return revocable.proxy
}

test('fix1397: a present non-function resolveAltJid refuses as invalid-input', () => {
	for (const slot of [42, 'resolver', {}, revokedFunction()]) {
		assert.throws(
			() => buildPdoResendKeys({ ...baseInput(), resolveAltJid: slot }),
			(err) => err.code === 'pdo-resend/invalid-input',
			'a present unusable slot must refuse'
		)
	}
})

test('fix1397 control: a live resolver widens the keys; an absent or failing one degrades', () => {
	const withResolver = buildPdoResendKeys({ ...baseInput(), resolveAltJid: (jid) => (jid === PN ? LID : undefined) })
	assert.ok(
		withResolver.some((key) => key.participant === LID || key.remoteJid === LID),
		'the resolved alternate form joins the enumeration'
	)

	const absent = buildPdoResendKeys(baseInput())
	assert.ok(absent.length > 0)
	assert.ok(!absent.some((key) => key.participant === LID), 'no alternate form without a resolver')

	const failing = buildPdoResendKeys({
		...baseInput(),
		resolveAltJid: () => {
			throw new Error('resolver boom')
		}
	})
	assert.deepEqual(failing, absent, 'a failing live resolver degrades like an absent one')
})
