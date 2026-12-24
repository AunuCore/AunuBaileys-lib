// fix2118 (HB-982 addendum 249): copyGroupMetadata copied a
// hostile roster/key whole — the parser caps participants at
// 1024 and key bytes at 1024, but the exported copy had no
// cap. Over-cap copies now refuse groups/invalid-response
// naming the cap, before anything is copied. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { copyGroupMetadata } from '../dist/esm/services/groups.js'

const metadataOf = (participants, keyBytes = 32, membershipKeyBytes) => ({
	id: '120363000000000000@g.us',
	subject: 'x',
	participants,
	announce: false,
	restrict: false,
	joinApprovalMode: false,
	isCommunity: false,
	encryptionKeys: {
		groupEncryptionKey: { keyId: 1, keyUpdateTime: 1, key: new Uint8Array(keyBytes).fill(3) },
		...(membershipKeyBytes !== undefined
			? { membershipFormKey: { keyId: 2, keyUpdateTime: 1, key: new Uint8Array(membershipKeyBytes).fill(4) } }
			: {})
	}
})
const rosterOf = (count) => Array.from({ length: count }, (_, index) => ({ id: `${1000 + index}@s.whatsapp.net` }))

test('fix2118: a roster past the 1024 cap refuses before copying', () => {
	assert.throws(
		() => copyGroupMetadata(metadataOf(rosterOf(200_000))),
		(err) => err.code === 'groups/invalid-response' && /1024-participant copy cap/.test(err.message)
	)
})

test('fix2118: a group key past the 1024-byte cap refuses before copying', () => {
	assert.throws(
		() => copyGroupMetadata(metadataOf(rosterOf(1), 8_388_608)),
		(err) => err.code === 'groups/invalid-response' && /1024-byte copy cap/.test(err.message)
	)
})

test('fix2118: a membership form key past the cap refuses too', () => {
	assert.throws(
		() => copyGroupMetadata(metadataOf(rosterOf(1), 32, 2048)),
		(err) => err.code === 'groups/invalid-response' && /1024-byte copy cap/.test(err.message)
	)
})

test('fix2118 control: at-cap roster and keys copy distinctly', () => {
	const source = metadataOf(rosterOf(1024), 1024, 1024)
	const copied = copyGroupMetadata(source)
	assert.equal(copied.participants.length, 1024)
	assert.notEqual(copied.participants[0], source.participants[0])
	assert.equal(copied.encryptionKeys.groupEncryptionKey.key.length, 1024)
	assert.notEqual(copied.encryptionKeys.groupEncryptionKey.key, source.encryptionKeys.groupEncryptionKey.key)
	assert.equal(copied.encryptionKeys.membershipFormKey.key.length, 1024)
})
