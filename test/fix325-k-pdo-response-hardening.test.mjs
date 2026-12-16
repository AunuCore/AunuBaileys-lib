// fix325-k-pdo-response-hardening.test.mjs — Batch 3.0.25
// group K, item 47 (HB-1063): PDO placeholder-resend
// response hardening — trust primary-only, the fourteen
// day request age bound, requestId correlation to the
// message key, and the 'messages.unrecoverable' surface
// for empty/undecodable/uncorrelated answers. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	PDO_MAX_AGE_SECONDS,
	buildPdoUnrecoverableEvent,
	classifyPdoResponse,
	correlatePdoResponse,
	isPdoMessageWithinAge,
	isPdoResponseFromPrimary
} from '../dist/esm/services/pdo-resend.js'

const OWN = ['628111@s.whatsapp.net', '99887766554433@lid']
const KEY = { remoteJid: '628222@s.whatsapp.net', id: 'MSG1', fromMe: false }
const pending = () => new Map([['req-1', KEY]])

test('the age bound is fourteen days in seconds', () => {
	assert.equal(PDO_MAX_AGE_SECONDS, 14 * 24 * 60 * 60)
})

test('a message exactly fourteen days old is still requestable; older is not', () => {
	const now = 1_700_000_000
	assert.equal(isPdoMessageWithinAge(now - PDO_MAX_AGE_SECONDS, now), true)
	assert.equal(isPdoMessageWithinAge(now - PDO_MAX_AGE_SECONDS - 1, now), false)
	assert.equal(isPdoMessageWithinAge(now, now), true)
})

test('an undatable message is never requestable; a future-dated one is', () => {
	const now = 1_700_000_000
	assert.equal(isPdoMessageWithinAge(Number.NaN, now), false)
	assert.equal(isPdoMessageWithinAge(-1, now), false)
	assert.equal(isPdoMessageWithinAge(now, Number.POSITIVE_INFINITY), false)
	assert.equal(isPdoMessageWithinAge(now + 3600, now), true)
})

test('only the own primary device is trusted', () => {
	assert.equal(isPdoResponseFromPrimary('628111@s.whatsapp.net', OWN), true)
	assert.equal(isPdoResponseFromPrimary('628111:0@s.whatsapp.net', OWN), true)
	assert.equal(isPdoResponseFromPrimary('99887766554433@lid', OWN), true)
})

test('an own companion device is not primary', () => {
	assert.equal(isPdoResponseFromPrimary('628111:3@s.whatsapp.net', OWN), false)
})

test('a stranger, a ghost domain, and a malformed sender are not primary', () => {
	assert.equal(isPdoResponseFromPrimary('628999@s.whatsapp.net', OWN), false)
	assert.equal(isPdoResponseFromPrimary('628111@evil.example', OWN), false)
	assert.equal(isPdoResponseFromPrimary('not a jid', OWN), false)
	assert.equal(isPdoResponseFromPrimary('628111@s.whatsapp.net', []), false)
	assert.equal(isPdoResponseFromPrimary('628111@s.whatsapp.net'), false)
})

test('requestId correlates to the pending message key, as a copy', () => {
	const key = correlatePdoResponse('req-1', pending())
	assert.deepEqual(key, KEY)
	key.id = 'MUTATED'
	assert.equal(pending().get('req-1').id, 'MSG1')
	assert.equal(correlatePdoResponse('req-unknown', pending()), undefined)
	assert.equal(correlatePdoResponse('', pending()), undefined)
	assert.equal(correlatePdoResponse('bad id', pending()), undefined)
})

test('a non-primary response is ignored even when everything else is sound', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '628999@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'req-1',
		pending: pending(),
		payloadBytes: new Uint8Array([1, 2, 3])
	})
	assert.deepEqual(verdict, { kind: 'ignored', reason: 'non-primary' })
})

test('a companion-device response is ignored too', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '628111:3@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'req-1',
		pending: pending(),
		payloadBytes: new Uint8Array([1])
	})
	assert.deepEqual(verdict, { kind: 'ignored', reason: 'non-primary' })
})

test('a sound primary response is accepted with a payload copy', () => {
	const payload = new Uint8Array([9, 8, 7])
	const verdict = classifyPdoResponse({
		responseFrom: '628111@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'req-1',
		pending: pending(),
		payloadBytes: payload
	})
	assert.equal(verdict.kind, 'accepted')
	assert.deepEqual(verdict.key, KEY)
	assert.deepEqual([...verdict.payloadBytes], [9, 8, 7])
	payload[0] = 0
	assert.equal(verdict.payloadBytes[0], 9)
})

test('an empty primary response is unrecoverable with its key', () => {
	for (const payloadBytes of [undefined, new Uint8Array(0)]) {
		const verdict = classifyPdoResponse({
			responseFrom: '628111@s.whatsapp.net',
			ownJids: OWN,
			requestId: 'req-1',
			pending: pending(),
			payloadBytes
		})
		assert.deepEqual(verdict, { kind: 'unrecoverable', reason: 'empty-response', key: KEY })
	}
})

test('a decode-failed primary response is unrecoverable with its key', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '628111@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'req-1',
		pending: pending(),
		payloadBytes: new Uint8Array([1]),
		decodeFailed: true
	})
	assert.deepEqual(verdict, { kind: 'unrecoverable', reason: 'decode-failed', key: KEY })
})

test('an uncorrelated primary response is unrecoverable without a key', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '628111@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'req-unknown',
		pending: pending(),
		payloadBytes: new Uint8Array([1])
	})
	assert.deepEqual(verdict, { kind: 'unrecoverable', reason: 'unknown-request' })
})

test('the unrecoverable event payload carries reason, key, and request id', () => {
	const verdict = classifyPdoResponse({
		responseFrom: '628111@s.whatsapp.net',
		ownJids: OWN,
		requestId: 'req-1',
		pending: pending()
	})
	assert.deepEqual(buildPdoUnrecoverableEvent(verdict, 'req-1'), { reason: 'empty-response', key: KEY, requestId: 'req-1' })
	assert.throws(
		() => buildPdoUnrecoverableEvent({ kind: 'ignored', reason: 'non-primary' }),
		(error) => error.code === 'pdo-resend/invalid-input'
	)
})

test('malformed classification input refuses structured', () => {
	assert.throws(() => classifyPdoResponse(null), (error) => error.code === 'pdo-resend/invalid-input')
	assert.throws(
		() => classifyPdoResponse({ responseFrom: '628111@s.whatsapp.net', requestId: 'req-1', pending: null }),
		(error) => error.code === 'pdo-resend/invalid-input'
	)
})
