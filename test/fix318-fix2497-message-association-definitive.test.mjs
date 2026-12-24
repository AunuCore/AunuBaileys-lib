// fix2497 (HB-1049 addendum 4): a lawful MOTION_PHOTO
// association carrying the definitive failure fields at
// the input, parent-key or content layer still validated
// into an association / live-photo record although the
// read was stated failed. Each layer now refuses
// content/invalid-association. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildLivePhotoPairing, validateMessageAssociation } from '../dist/esm/services/message-proto.js'

const PARENT = { chat: '628222@s.whatsapp.net', id: 'PARENT1', fromMe: true }
const input = (extra = {}) => ({ type: 'MOTION_PHOTO', parent: { ...PARENT }, ...extra })

test('fix2497 control: lawful association and live-photo pairing validate', () => {
	assert.equal(validateMessageAssociation(input()).associationType, 12)
	assert.equal(validateMessageAssociation({ ...input(), error: '', errors: [], acknowledged: true }).associationType, 12)
	assert.equal(buildLivePhotoPairing({ ...PARENT }).association.associationType, 12)
})

for (const [label, build] of [
	['input with an error field', () => validateMessageAssociation(input({ error: 'read failed' }))],
	['input with acknowledged false', () => validateMessageAssociation(input({ acknowledged: false }))],
	['parent key with an error field', () => validateMessageAssociation(input({ parent: { ...PARENT, error: 'read failed' } }))],
	['parent key with errors', () => validateMessageAssociation(input({ parent: { ...PARENT, errors: ['read failed'] } }))],
	['content with an error field', () => validateMessageAssociation(input(), { text: 'halo', error: 'read failed' })],
	['live-photo parent with acknowledged false', () => buildLivePhotoPairing({ ...PARENT, acknowledged: false })]
]) {
	test(`fix2497: ${label} refuses content/invalid-association`, () => {
		assert.throws(build, (err) => err.code === 'content/invalid-association')
	})
}

test('fix2497 contrast: error-only input refuses content/invalid-association', () => {
	assert.throws(() => validateMessageAssociation({ error: 'read failed' }), (err) => err.code === 'content/invalid-association')
})
