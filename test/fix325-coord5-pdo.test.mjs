// fix325-coord5-pdo.test.mjs — batch 3.0.25 COORD5 item 330
// (HB-1063 add. 1): PDO pending-key shape validation was
// absent — null/garbage pending keys were accepted verbatim,
// a throwing getter escaped raw, and the unrecoverable event
// passed any reason through with an empty key object.
// Trials fail without the fix; controls pin the valid path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPdoUnrecoverableEvent, classifyPdoResponse, correlatePdoResponse } from '../dist/esm/services/pdo-resend.js'

const SELF = '628111@s.whatsapp.net'
const GOOD_KEY = { remoteJid: '628222@s.whatsapp.net', id: 'MSG1', fromMe: false }

const inputWith = (pending) => ({
	responseFrom: SELF,
	ownJids: [SELF],
	requestId: 'REQ1',
	pending,
	payloadBytes: new Uint8Array([1, 2, 3])
})

test('item 330: a null pending key correlates to nothing', () => {
	const pending = new Map([['REQ1', null]])
	assert.equal(correlatePdoResponse('REQ1', pending), undefined)
	const verdict = classifyPdoResponse(inputWith(pending))
	assert.equal(verdict.kind, 'unrecoverable')
	assert.equal(verdict.reason, 'unknown-request')
})

test('item 330: garbage pending keys correlate to nothing', () => {
	for (const garbage of [{}, { id: '' }, { id: 42, fromMe: false }, { id: 'MSG1' }, { id: 'MSG1', fromMe: 'yes' }, 'MSG1', 42]) {
		const pending = new Map([['REQ1', garbage]])
		assert.equal(correlatePdoResponse('REQ1', pending), undefined, JSON.stringify(garbage))
	}
})

test('item 330: a throwing pending-key getter takes the structured verdict', () => {
	const evil = {}
	Object.defineProperty(evil, 'id', {
		get() {
			throw new Error('boom')
		}
	})
	const pending = new Map([['REQ1', evil]])
	assert.throws(
		() => correlatePdoResponse('REQ1', pending),
		(err) => err && err.code === 'pdo-resend/invalid-input'
	)
})

test('item 330: the unrecoverable event refuses a garbage reason and an empty key', () => {
	assert.throws(
		() => buildPdoUnrecoverableEvent({ kind: 'unrecoverable', reason: 'whatever' }),
		(err) => err && err.code === 'pdo-resend/invalid-input'
	)
	assert.throws(
		() => buildPdoUnrecoverableEvent({ kind: 'unrecoverable', reason: 'empty-response', key: {} }),
		(err) => err && err.code === 'pdo-resend/invalid-input'
	)
})

test('item 330 control: a valid pending key is accepted and copied', () => {
	const pending = new Map([['REQ1', GOOD_KEY]])
	const key = correlatePdoResponse('REQ1', pending)
	assert.deepEqual(key, GOOD_KEY)
	assert.notEqual(key, GOOD_KEY)
	const verdict = classifyPdoResponse(inputWith(pending))
	assert.equal(verdict.kind, 'accepted')
	assert.deepEqual(verdict.key, GOOD_KEY)
	const event = buildPdoUnrecoverableEvent({ kind: 'unrecoverable', reason: 'empty-response', key: GOOD_KEY }, 'REQ1')
	assert.equal(event.reason, 'empty-response')
	assert.deepEqual(event.key, GOOD_KEY)
	assert.equal(event.requestId, 'REQ1')
})

test('item 330 control: an unknown request id stays unrecoverable', () => {
	const verdict = classifyPdoResponse({ ...inputWith(new Map()), requestId: 'NOPE' })
	assert.equal(verdict.kind, 'unrecoverable')
	assert.equal(verdict.reason, 'unknown-request')
})
