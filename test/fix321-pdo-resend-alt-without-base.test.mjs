// fix321-pdo-resend-alt-without-base.test.mjs — 3.0.21 regression
// tests (batch 321, item 101): HB-806 addendum 2 — a supplied
// altParticipant (or altRemoteJid) without its base JID still
// enumerated candidate keys naming a participant (or chat) the
// caller never named. An alternate form now applies only when
// its base form exists; without the base it degrades to "no
// alternate known", symmetrically for both fields.
// Fully offline; pure function only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const GROUP = '120363000000000000@g.us'
const PEER_PN = '6281234567890@s.whatsapp.net'
const PEER_LID = '100000000000002@lid'
const ALT = '628999@s.whatsapp.net'

test('HB-806 add. 2: altParticipant without participant enumerates no participant keys', () => {
	const keys = buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: GROUP, altParticipant: ALT, targetFromMe: false })
	assert.deepEqual(keys, [{ remoteJid: GROUP, id: 'M1', fromMe: false }])
})

test('HB-806 add. 2: altParticipant without participant does not steer the direction computation', () => {
	const keys = buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: GROUP, altParticipant: ALT, ownJids: [ALT] })
	assert.equal(keys.length, 2)
	assert.equal(keys[0].fromMe, false)
	assert.ok(keys.every((key) => key.participant === undefined))
})

test('HB-806 add. 2: altRemoteJid without targetRemoteJid enumerates no chat keys', () => {
	const keys = buildPdoResendKeys({ targetId: 'M1', altRemoteJid: PEER_LID, targetParticipant: PEER_PN, targetFromMe: true })
	assert.deepEqual(keys, [{ id: 'M1', fromMe: true, participant: PEER_PN }])
})

test('HB-806 add. 2 control: alternate forms with their base still enumerate every variant', () => {
	const keys = buildPdoResendKeys({
		targetId: 'M1',
		targetRemoteJid: PEER_PN,
		altRemoteJid: PEER_LID,
		targetParticipant: PEER_PN,
		altParticipant: PEER_LID,
		targetFromMe: true
	})
	assert.equal(keys.length, 4)
	assert.ok(keys.some((key) => key.participant === PEER_LID))
	assert.ok(keys.some((key) => key.remoteJid === PEER_LID))
})
