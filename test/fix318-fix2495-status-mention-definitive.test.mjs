// fix2495 (HB-1082 addendum 11): a lawful status-mention
// input, statusKey, or mentions array carrying definitive
// failure fields still built the notice content and the
// mention list. They now refuse
// content/modern-invalid-input; empty refusal fields
// stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStatusMentionMessage } from '../dist/esm/services/modern-constructors.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)

const inputOf = (refusal, at) => {
	const input = {
		statusKey: { chat: 'status@broadcast', id: 'STATUS1', fromMe: true, ...(at === 'statusKey' ? refusal : {}) },
		mentions: at === 'mentions' ? withFields(['628111@s.whatsapp.net'], refusal) : ['628111@s.whatsapp.net']
	}
	return at === 'input' ? { ...input, ...refusal } : input
}

test('fix2495 control: clean and empty-refusal inputs build the notice', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		for (const at of ['input', 'statusKey', 'mentions']) {
			const built = buildStatusMentionMessage(inputOf(refusal, at))
			assert.deepEqual(built.mentions, ['628111@s.whatsapp.net'], at)
			assert.equal(built.content.statusMention.key.id, 'STATUS1', at)
		}
	}
})

test('fix2495: a definitive input, statusKey, or mentions array refuses modern-invalid-input', () => {
	for (const refusal of [{ error: 'mention read failed' }, { acknowledged: false }, { errors: [{ message: 'mention read failed' }] }]) {
		for (const at of ['input', 'statusKey', 'mentions']) {
			assert.throws(() => buildStatusMentionMessage(inputOf(refusal, at)), hasCode('content/modern-invalid-input'), at)
		}
	}
})

test('fix2495 contrast: an error-only input refuses modern-invalid-input', () => {
	assert.throws(() => buildStatusMentionMessage({ error: 'mention read failed' }), hasCode('content/modern-invalid-input'))
})
