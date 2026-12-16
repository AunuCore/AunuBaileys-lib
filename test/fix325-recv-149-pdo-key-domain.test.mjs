// Fix 3.0.25 regression tests — HB-953 addendum 6:
// buildPdoResendKeys decided fromMe by segment-matching
// the target participant against the caller's own JIDs
// with an uncapped digit comparison — a ghost identity
// of 200 digits could fabricate fromMe for a message
// that is not ours, and a 5,000-character targetId rode
// through unbounded. Digit-user binding now uses the
// capped segment domain (at most two segments, at most
// 32 significant digits each), and an over-cap targetId
// is refused. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const throwsInvalidInput = (fn) => {
	assert.throws(fn, (error) => error instanceof KernelError && error.code === 'pdo-resend/invalid-input')
}

test('HB-953 add. 6: a ghost 200-digit identity cannot fabricate fromMe', () => {
	const ghost = `${'1'.repeat(200)}@s.whatsapp.net`
	// The ghost participant is outside the capped digit
	// domain, so the enumeration refuses it outright
	// instead of matching it into a fabricated fromMe.
	throwsInvalidInput(() => buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: PEER, targetParticipant: ghost, ownJids: [ghost] }))
})

test('HB-953 add. 6: an over-cap targetId is refused', () => {
	throwsInvalidInput(() => buildPdoResendKeys({ targetId: 'A'.repeat(5000), targetRemoteJid: PEER, ownJids: [SELF] }))
})

test('HB-953 add. 6 control: our own participant still resolves fromMe', () => {
	const keys = buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: PEER, targetParticipant: SELF, ownJids: [SELF] })
	assert.equal(keys[0].fromMe, true)
})

test('HB-953 add. 6 control: a companion form of our own identity still resolves fromMe', () => {
	const keys = buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: PEER, targetParticipant: '628111:5@s.whatsapp.net', ownJids: [SELF] })
	assert.equal(keys[0].fromMe, true)
})
