// fix321-pdo-resend-getter-guard.test.mjs — 3.0.21 regression
// tests (batch 321, item 49): HB-1004 addendum 185 — the
// buildPdoResendKeys field snapshot and the ownJids element walk
// read caller getters outside any guard, so a throwing getter
// escaped as a raw Error with no code. Both reads now answer
// with the structured 'pdo-resend/invalid-input' refusal.
// Fully offline; pure function only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const throwsInvalidInput = (fn) => {
	assert.throws(fn, (error) => error instanceof KernelError && error.code === 'pdo-resend/invalid-input')
}

test('HB-1004 add. 185: a throwing targetId getter answers the structured invalid-input refusal', () => {
	const input = {
		get targetId() {
			throw new Error('targetId boom')
		}
	}
	throwsInvalidInput(() => buildPdoResendKeys(input))
})

test('HB-1004 add. 185: a throwing ownJids element getter answers the structured invalid-input refusal', () => {
	const ownJids = []
	Object.defineProperty(ownJids, '0', {
		get() {
			throw new Error('ownJids boom')
		}
	})
	ownJids.length = 1
	throwsInvalidInput(() => buildPdoResendKeys({ targetId: 'M1', ownJids }))
})

test('HB-1004 add. 185: a throwing field getter beyond targetId is guarded the same way', () => {
	const input = {
		targetId: 'M1',
		get targetParticipant() {
			throw new Error('participant boom')
		}
	}
	throwsInvalidInput(() => buildPdoResendKeys(input))
})

test('HB-1004 add. 185 control: a plain input still enumerates its keys', () => {
	const keys = buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: '628123@s.whatsapp.net', ownJids: ['628999@s.whatsapp.net'] })
	assert.equal(keys.length, 2)
	assert.equal(keys[0].id, 'M1')
})
