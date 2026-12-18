// fix1292 (HB-858 addendum 24): the send/relay gates'
// copies of the address binding stayed on the capped
// digit segment while the send path took the non-zero
// segment (HB-688 addendum 4) — a ghost "0" target
// passed the queue gate (burning its pacing window),
// the proto-sender relay framed to it, broadcast lists
// carried it, and the PDO key builder fabricated a
// fromMe from it. Every copy now takes the non-zero
// segment and the device arms.

import assert from 'node:assert/strict'
import test from 'node:test'

import { isDigitUserAddress } from '../dist/esm/services/message-proto.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { sendViewOnceText, validateBroadcastJidList, validateBroadcastListDevices } from '../dist/esm/services/relay-extras.js'
import { scheduledTargetKindOf } from '../dist/esm/services/scheduled.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628111@s.whatsapp.net'
const SELF = '628999@s.whatsapp.net'
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))
const settle = (p) => p.then(() => 'resolved', (e) => `rejected:${codeOf(e)}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1292: send queue gate refuses zero-segment and device-suffixed newsletter targets without stamping the window', async () => {
	const calls = []
	const queue = createSendQueue(
		async (chatId) => {
			calls.push(chatId)
			return 'ok'
		},
		{ maxPerMinute: 1 }
	)
	try {
		// The queue gate's established verdict code is
		// runtime/send-queue-invalid-entry (fix1228);
		// HB-858 addendum 24 binds the acceptance
		// verdict, not a code rename.
		assert.match(await settle(queue.send('0@s.whatsapp.net', { text: 'x' })), /rejected:runtime\/send-queue-invalid-entry/)
		assert.deepEqual(calls, [], 'the ghost target must never reach the port')
		// the ghost burned no pacing window: a legitimate send right after resolves promptly
		const valid = await Promise.race([settle(queue.send(PEER, { text: 'sah' })), sleep(1200).then(() => 'still-waiting')])
		assert.equal(valid, 'resolved')
	} finally {
		queue.dispose()
	}

	const queue2 = createSendQueue(async () => 'ok', {})
	try {
		assert.match(await settle(queue2.send('120363999:5@newsletter', { text: 'x' })), /rejected:runtime\/send-queue-invalid-entry/)
		assert.match(await settle(queue2.send('0:1@s.whatsapp.net', { text: 'x' })), /rejected:runtime\/send-queue-invalid-entry/)
		assert.equal(await settle(queue2.send(PEER, { text: 'x' })), 'resolved')
		assert.equal(await settle(queue2.send('120363999@newsletter', { text: 'x' })), 'resolved')
	} finally {
		queue2.dispose()
	}
})

test('fix1292: send/relay gates refuse zero-segment targets like the send path', async () => {
	const senderCalls = []
	const sender = async (jid) => {
		senderCalls.push(jid)
	}
	assert.match(await settle(sendViewOnceText(sender, '0@s.whatsapp.net', 'halo')), /rejected:/)
	assert.deepEqual(senderCalls, [], 'the relay must not frame to the ghost target')
	assert.equal(await settle(sendViewOnceText(sender, PEER, 'halo')), 'resolved')

	assert.throws(() => validateBroadcastJidList(['0@broadcast']))
	assert.throws(() => validateBroadcastListDevices(['0:1@s.whatsapp.net']))
	assert.deepEqual(validateBroadcastJidList(['123456@broadcast']), ['123456@broadcast'])

	// the PDO key builder no longer fabricates a fromMe from a ghost participant:
	// a zero-segment participant is outside the digit-user domain, so the
	// enumeration refuses it outright (HB-953 addendum 6) instead of matching
	// it against a ghost own identity into a fabricated fromMe.
	assert.throws(
		() => buildPdoResendKeys({ targetId: 'X1', targetRemoteJid: PEER, targetParticipant: '0@s.whatsapp.net', ownJids: ['0@s.whatsapp.net'] }),
		(e) => codeOf(e) === 'pdo-resend/invalid-input',
		'ghost participant must not compute fromMe'
	)
	const ownKeys = buildPdoResendKeys({ targetId: 'X1', targetRemoteJid: PEER, targetParticipant: SELF, ownJids: [SELF] })
	assert.ok(ownKeys.some((k) => k.fromMe === true), 'a genuine own participant still computes fromMe')
})

test('fix1292: proto and scheduled bindings take the non-zero segment and device arms', () => {
	assert.equal(isDigitUserAddress('0@s.whatsapp.net'), false)
	assert.equal(isDigitUserAddress('00@s.whatsapp.net'), false)
	assert.equal(isDigitUserAddress('628111:999@s.whatsapp.net'), false)
	assert.equal(isDigitUserAddress('628111:5@s.whatsapp.net'), true)
	assert.equal(isDigitUserAddress(PEER), true)

	assert.throws(() => scheduledTargetKindOf('0@s.whatsapp.net'))
	assert.throws(() => scheduledTargetKindOf('120363999:5@newsletter'))
	assert.throws(() => scheduledTargetKindOf('123-456:5@g.us'))
	assert.equal(scheduledTargetKindOf(PEER), 'chat')
	assert.equal(scheduledTargetKindOf('120363999@newsletter'), 'newsletter')
	assert.equal(scheduledTargetKindOf('123-456@g.us'), 'chat')
})
