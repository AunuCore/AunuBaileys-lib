// fix2281 (HB-795 addendum 155): group metadata carrying a
// definitive refusal field — on the record, its roster, a
// participant, the encryption-keys container, a key record
// or the key bytes — copied whole beside its lawful
// material. Each level now takes the
// groups/invalid-response verdict an error-only record
// takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { copyGroupMetadata } from '../dist/esm/services/groups.js'

const invalidResponse = (err) => err.code === 'groups/invalid-response'
const lawfulMetadata = () => ({
	id: '120363000000000000@g.us',
	subject: 'SEED',
	participants: [{ id: '628111@s.whatsapp.net' }],
	announce: false,
	restrict: false,
	joinApprovalMode: false,
	isCommunity: false,
	encryptionKeys: {
		groupEncryptionKey: { keyId: 1, keyUpdateTime: 1, key: new Uint8Array([1, 2, 3, 4]) },
		membershipFormKey: { keyId: 2, keyUpdateTime: 1, key: new Uint8Array([5, 6, 7, 8]) }
	}
})

test('fix2281 control: lawful metadata copies roster and keys distinctly', () => {
	const source = lawfulMetadata()
	const copied = copyGroupMetadata(source)
	assert.equal(copied.subject, 'SEED')
	assert.equal(copied.participants.length, 1)
	assert.notEqual(copied.participants[0], source.participants[0])
	assert.equal(copied.encryptionKeys.groupEncryptionKey.key.length, 4)
	assert.notEqual(copied.encryptionKeys.groupEncryptionKey.key, source.encryptionKeys.groupEncryptionKey.key)
})

test('fix2281 control: an empty error field states nothing', () => {
	const source = lawfulMetadata()
	source.error = 0
	assert.equal(copyGroupMetadata(source).subject, 'SEED')
})

test('fix2281: a definitive field at any nested level refuses the copy', () => {
	const recordWithError = lawfulMetadata()
	recordWithError.error = 'not issued'
	assert.throws(() => copyGroupMetadata(recordWithError), invalidResponse)

	const rosterWithError = lawfulMetadata()
	rosterWithError.participants.error = 'not issued'
	assert.throws(() => copyGroupMetadata(rosterWithError), invalidResponse)

	const participantUnacknowledged = lawfulMetadata()
	participantUnacknowledged.participants[0].acknowledged = false
	assert.throws(() => copyGroupMetadata(participantUnacknowledged), invalidResponse)

	const keysWithError = lawfulMetadata()
	keysWithError.encryptionKeys.error = 'not issued'
	assert.throws(() => copyGroupMetadata(keysWithError), invalidResponse)

	const groupKeyRecordWithError = lawfulMetadata()
	groupKeyRecordWithError.encryptionKeys.groupEncryptionKey.error = 'not issued'
	assert.throws(() => copyGroupMetadata(groupKeyRecordWithError), invalidResponse)

	const groupKeyBytesWithError = lawfulMetadata()
	groupKeyBytesWithError.encryptionKeys.groupEncryptionKey.key.error = 'not issued'
	assert.throws(() => copyGroupMetadata(groupKeyBytesWithError), invalidResponse)

	const membershipKeyRecordUnacknowledged = lawfulMetadata()
	membershipKeyRecordUnacknowledged.encryptionKeys.membershipFormKey.acknowledged = false
	assert.throws(() => copyGroupMetadata(membershipKeyRecordUnacknowledged), invalidResponse)

	const membershipKeyBytesWithError = lawfulMetadata()
	membershipKeyBytesWithError.encryptionKeys.membershipFormKey.key.error = 'not issued'
	assert.throws(() => copyGroupMetadata(membershipKeyBytesWithError), invalidResponse)
})

test('fix2281 contrast: an error-only record refuses the same way', () => {
	assert.throws(() => copyGroupMetadata({ error: 'not issued' }), invalidResponse)
})
