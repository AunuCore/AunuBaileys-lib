// fix2485 (HB-990 addendum 2): a lawful on-demand
// history-sync request input carrying a definitive
// refusal field still built its descriptor. It now
// refuses content/invalid-history-sync-on-demand-request,
// the error-only verdict; empty refusal fields stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildHistorySyncOnDemandRequest } from '../dist/esm/services/history-sync.js'

const hasCode = (code) => (err) => err && err.code === code
const input = () => ({
	chatJid: '628111@s.whatsapp.net',
	onDemandMsgCount: 10,
	accountLid: '123456@lid',
	oldestMsgId: 'ABC123',
	oldestMsgTimestampMs: 1700000000000,
	oldestMsgFromMe: false
})

test('fix2485 control: clean and empty-refusal inputs build the descriptor', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const descriptor = buildHistorySyncOnDemandRequest({ ...input(), ...refusal })
		assert.equal(descriptor.chatJid, '628111@s.whatsapp.net')
		assert.equal(descriptor.onDemandMsgCount, 10)
	}
})

test('fix2485: a definitive input refuses the invalid-request verdict', () => {
	for (const refusal of [{ error: 'history read failed' }, { acknowledged: false }, { errors: [{ message: 'history read failed' }] }]) {
		assert.throws(
			() => buildHistorySyncOnDemandRequest({ ...input(), ...refusal }),
			hasCode('content/invalid-history-sync-on-demand-request')
		)
	}
})

test('fix2485 contrast: an error-only input keeps the invalid-request verdict', () => {
	assert.throws(
		() => buildHistorySyncOnDemandRequest({ error: 'history read failed' }),
		hasCode('content/invalid-history-sync-on-demand-request')
	)
})
