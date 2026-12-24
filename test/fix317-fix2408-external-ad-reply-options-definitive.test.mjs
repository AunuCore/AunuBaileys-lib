// fix2408 (HB-982 addendum 261): lawful
// buildExternalAdReplyContext options carrying a
// definitive refusal field still built the externalAdReply
// contextInfo. They now refuse
// content/invalid-external-ad-reply, the error-only
// verdict; empty refusal fields stay lawful. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'

const hasCode = (code) => (err) => err && err.code === code
const makeOptions = () => ({ title: 'T', thumbnailUrl: 'https://example.test/t.jpg' })

test('fix2408 control: clean and empty-refusal options still build', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const built = buildExternalAdReplyContext({ ...makeOptions(), ...refusal })
		assert.equal(built.contextInfo.externalAdReply.title, 'T')
		assert.equal(built.contextInfo.externalAdReply.thumbnailUrl, 'https://example.test/t.jpg')
	}
})

test('fix2408: definitive options refuse invalid-external-ad-reply', () => {
	for (const refusal of [{ error: 'options failed' }, { acknowledged: false }, { errors: [{ message: 'options failed' }] }]) {
		assert.throws(
			() => buildExternalAdReplyContext({ ...makeOptions(), ...refusal }),
			hasCode('content/invalid-external-ad-reply')
		)
	}
})

test('fix2408 contrast: error-only options keep the invalid-external-ad-reply verdict', () => {
	assert.throws(
		() => buildExternalAdReplyContext({ error: 'options failed' }),
		hasCode('content/invalid-external-ad-reply')
	)
})
