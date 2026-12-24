// fix2425 (HB-744 addendum 1): a lawful deleted-message
// info record, its retained copy or the copy's content
// carrying the definitive failure fields still yielded a
// re-send target, although the material stated failure.
// Each carrier now takes the verdict malformed material
// already takes at its site. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { resendTargetForDeleted } from '../dist/esm/services/anti-delete.js'

const FIELD_VARIANTS = [
	['an error field', { error: 'read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['read failed'] }]
]
const LEGACY_VARIANTS = [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]
const withFields = (value, fields) => Object.assign(value, fields)
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

const CHAT = '628222@s.whatsapp.net'
const makeContent = () => ({ text: 'hi' })
const makeMessage = () => ({ id: 'M1', chatId: CHAT, from: CHAT, fromMe: false, content: makeContent(), timestamp: 1_700_000_000 })
const makeInfo = () => ({ chat: CHAT, deletedBy: CHAT, message: makeMessage() })
const assertTarget = (info) => {
	const target = resendTargetForDeleted(info)
	assert.equal(target.chat, CHAT)
	assert.equal(target.content.text, 'hi')
}

test('fix2425 control: a lawful deleted-message info yields its target', () => {
	assertTarget(makeInfo())
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2425: an info record with ${label} is refused`, () => {
		expectCode('runtime/anti-delete-invalid-info', () => resendTargetForDeleted(withFields(makeInfo(), fields)))
	})

	test(`fix2425: a retained copy with ${label} is refused`, () => {
		const info = makeInfo()
		info.message = withFields(makeMessage(), fields)
		expectCode('runtime/anti-delete-message-unavailable', () => resendTargetForDeleted(info))
	})

	test(`fix2425: retained content with ${label} is refused`, () => {
		const info = makeInfo()
		info.message.content = withFields(makeContent(), fields)
		expectCode('runtime/anti-delete-message-unavailable', () => resendTargetForDeleted(info))
	})
}

test('fix2425 contrast: an error-only info record is refused', () => {
	expectCode('runtime/anti-delete-invalid-info', () => resendTargetForDeleted({ error: 'info read failed' }))
})

test('fix2425 legacy: empty failure spellings still yield the target', () => {
	for (const fields of LEGACY_VARIANTS) {
		const info = withFields(makeInfo(), fields)
		info.message = withFields(makeMessage(), fields)
		info.message.content = withFields(makeContent(), fields)
		assertTarget(info)
	}
})

test('fix2425 no-data: an unreadable error field does not judge the info', () => {
	const info = makeInfo()
	Object.defineProperty(info, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	assertTarget(info)
})
