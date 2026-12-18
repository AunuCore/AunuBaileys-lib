// fix1295 (HB-953 addendum 8): the PDO key
// enumeration's binding carried no device arm and
// refused the status broadcast remote — keys
// enumerated verbatim under device suffixes no stored
// record can sit under, while a stored status message
// could correlate but never enumerate. The binding now
// takes the receive pipeline's device arms and the
// status remote.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const PEER = '628111@s.whatsapp.net'
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))

test('fix1295: pdo enumeration refuses unkeyable device suffixes and enumerates the status remote', () => {
	const statusKeys = buildPdoResendKeys({ targetId: 'X2', targetRemoteJid: 'status@broadcast', targetFromMe: true })
	assert.ok(statusKeys.length >= 1, 'the status remote enumerates')
	assert.ok(statusKeys.every((k) => k.remoteJid === 'status@broadcast'))

	assert.throws(
		() => buildPdoResendKeys({ targetId: 'X3', targetRemoteJid: '123-456:5@g.us', targetParticipant: PEER }),
		(e) => /invalid/.test(codeOf(e)),
		'a device-suffixed group remote is refused'
	)
	assert.throws(
		() => buildPdoResendKeys({ targetId: 'X3', targetRemoteJid: '120363999:5@newsletter' }),
		(e) => /invalid/.test(codeOf(e)),
		'a device-suffixed newsletter remote is refused'
	)

	const participantKeys = buildPdoResendKeys({ targetId: 'X3', targetRemoteJid: '123-456@g.us', targetParticipant: '628111:999@s.whatsapp.net' })
	assert.ok(
		participantKeys.every((k) => k.participant !== '628111:999@s.whatsapp.net'),
		`an unkeyable participant suffix never enumerates verbatim, saw ${JSON.stringify(participantKeys)}`
	)
})

test('fix1295: keyable device suffixes and plain remotes still enumerate (control)', () => {
	const keys = buildPdoResendKeys({ targetId: 'X3', targetRemoteJid: '123-456@g.us', targetParticipant: PEER })
	assert.ok(keys.length >= 1)
	assert.ok(keys.some((k) => k.participant === PEER))

	const deviceKeys = buildPdoResendKeys({ targetId: 'X4', targetRemoteJid: PEER, targetParticipant: '628111:5@s.whatsapp.net' })
	assert.ok(deviceKeys.length >= 1)

	const broadcastKeys = buildPdoResendKeys({ targetId: 'X5', targetRemoteJid: '123456@broadcast', targetFromMe: true })
	assert.ok(broadcastKeys.length >= 1)
})
