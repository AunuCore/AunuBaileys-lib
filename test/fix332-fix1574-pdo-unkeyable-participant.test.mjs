// fix332-fix1574 — batch 3.0.32 item 6 (HB-1063 addendum 8,
// run-3071): the PDO key enumeration normalises an
// unkeyable-device participant (device > 255) to its bare
// spelling, but snapshotPdoResendKey refused that same
// participant outright — a pending key the enumeration
// produced correlated to nothing and the placeholder
// response answered unknown-request. The snapshot now
// accepts and normalises it like the enumeration. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoResendKeys, classifyPdoResponse, correlatePdoResponse } from '../dist/esm/services/pdo-resend.js'

const OWN = ['62111@s.whatsapp.net']
const pendingWith = (participant) => new Map([['REQ1', {
	remoteJid: '120363000000000000@g.us',
	id: 'MSG1',
	fromMe: false,
	participant
}]])

test('fix1574: an unkeyable-device participant correlates to the bare key', () => {
	const corr = correlatePdoResponse('REQ1', pendingWith('62111:999@s.whatsapp.net'))
	assert.notEqual(corr, undefined)
	assert.equal(corr.participant, '62111@s.whatsapp.net')
	assert.equal(corr.id, 'MSG1')
})

test('fix1574: the response for an unkeyable-device participant is accepted', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '62111@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'REQ1',
		pending: pendingWith('62111:999@s.whatsapp.net'),
		payloadBytes: new Uint8Array([7, 7, 7])
	})
	assert.equal(verdict.kind, 'accepted')
	assert.equal(verdict.key.participant, '62111@s.whatsapp.net')
})

test('fix1574 control: the enumeration produces the same bare participant', () => {
	const keys = buildPdoResendKeys({
		targetId: 'MSG1',
		targetRemoteJid: '120363000000000000@g.us',
		targetParticipant: '62111:999@s.whatsapp.net',
		targetFromMe: false,
		ownJids: OWN
	})
	assert.equal(keys.length, 1)
	assert.equal(keys[0].participant, '62111@s.whatsapp.net')
})

test('fix1574 control: a keyable device participant keeps its device form', () => {
	const corr = correlatePdoResponse('REQ1', pendingWith('62111:5@s.whatsapp.net'))
	assert.notEqual(corr, undefined)
	assert.equal(corr.participant, '62111:5@s.whatsapp.net')
})

test('fix1574 control: a bare participant correlates and accepts', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '62111@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'REQ1',
		pending: pendingWith('62111@s.whatsapp.net'),
		payloadBytes: new Uint8Array([7, 7, 7])
	})
	assert.equal(verdict.kind, 'accepted')
})

test('fix1574 control: a stranger response is still not accepted', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '62999@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'REQ1',
		pending: pendingWith('62111:999@s.whatsapp.net'),
		payloadBytes: new Uint8Array([7, 7, 7])
	})
	assert.notEqual(verdict.kind, 'accepted')
})
