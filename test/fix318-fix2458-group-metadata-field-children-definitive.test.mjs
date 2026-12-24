// fix2458 (HB-795 addendum 163): a lawful field child of a
// group metadata node (description, member_add_mode,
// membership_approval_mode, ephemeral, linked_parent,
// encryption_keys, presence tags) carrying a definitive
// refusal field still stated its setting, although the node
// and its participants were already judged (fix2183). The
// child now skips like an unrecorded one, and so does a
// definitive inner body, group_join, or key child. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})
const groupWith = (children) =>
	node('group', { id: '12345', subject: 'SEED', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net' }, []),
		...children
	])

const description = (extra = {}, bodyExtra = {}, bodyText = 'hello') =>
	node('description', { id: 'D1' }, [node('body', {}, bodyText, bodyExtra)], extra)
const memberAdd = (extra = {}) => node('member_add_mode', {}, 'all_member_add', extra)
const approval = (extra = {}, joinExtra = {}, state = 'on') =>
	node('membership_approval_mode', {}, [node('group_join', { state }, undefined, joinExtra)], extra)
const ephemeral = (extra = {}) => node('ephemeral', { expiration: '3600' }, undefined, extra)
const linkedParent = (extra = {}) => node('linked_parent', { jid: '999@g.us' }, undefined, extra)
const encryption = (extra = {}, keyExtra = {}, keyBytes = new Uint8Array([1, 2, 3])) =>
	node(
		'encryption_keys',
		{},
		[
			node('group_encryption_key', { key_id: '7', key_update_time: '8' }, keyBytes, keyExtra),
			node('membership_form_key', { key_id: '9' }, new Uint8Array([4, 5]))
		],
		extra
	)
const lawfulFields = () => [
	description(),
	memberAdd(),
	approval(),
	ephemeral(),
	linkedParent(),
	encryption(),
	node('announcement'),
	node('locked')
]

test('fix2458 control: lawful field children state every setting', () => {
	const metadata = parseGroupNode(groupWith(lawfulFields()))
	assert.equal(metadata.description, 'hello')
	assert.equal(metadata.descriptionId, 'D1')
	assert.equal(metadata.memberAddMode, 'all_member')
	assert.equal(metadata.joinApprovalMode, true)
	assert.equal(metadata.ephemeralDuration, 3600)
	assert.equal(metadata.linkedParent, '999@g.us')
	assert.deepEqual([...metadata.encryptionKeys.groupEncryptionKey.key], [1, 2, 3])
	assert.equal(metadata.encryptionKeys.groupEncryptionKey.keyId, 7)
	assert.deepEqual([...metadata.encryptionKeys.membershipFormKey.key], [4, 5])
	assert.equal(metadata.announce, true)
	assert.equal(metadata.restrict, true)
})

test('fix2458 contrast: absent field children state nothing', () => {
	const metadata = parseGroupNode(groupWith([]))
	assert.equal(metadata.description, undefined)
	assert.equal(metadata.memberAddMode, 'admin')
	assert.equal(metadata.joinApprovalMode, false)
	assert.equal(metadata.ephemeralDuration, undefined)
	assert.equal(metadata.linkedParent, undefined)
	assert.equal(metadata.encryptionKeys, undefined)
	assert.equal(metadata.announce, false)
	assert.equal(metadata.restrict, false)
})

test('fix2458: definitive field children skip like unrecorded ones', () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }]) {
		const metadata = parseGroupNode(
			groupWith([
				description(extra),
				memberAdd(extra),
				approval(extra),
				ephemeral(extra),
				linkedParent(extra),
				encryption(extra),
				node('announcement', {}, undefined, extra),
				node('locked', {}, undefined, extra),
				node('parent', {}, undefined, extra)
			])
		)
		assert.equal(metadata.description, undefined, JSON.stringify(extra))
		assert.equal(metadata.descriptionId, undefined, JSON.stringify(extra))
		assert.equal(metadata.memberAddMode, 'admin', JSON.stringify(extra))
		assert.equal(metadata.joinApprovalMode, false, JSON.stringify(extra))
		assert.equal(metadata.ephemeralDuration, undefined, JSON.stringify(extra))
		assert.equal(metadata.linkedParent, undefined, JSON.stringify(extra))
		assert.equal(metadata.encryptionKeys, undefined, JSON.stringify(extra))
		assert.equal(metadata.announce, false, JSON.stringify(extra))
		assert.equal(metadata.restrict, false, JSON.stringify(extra))
		assert.equal(metadata.isCommunity, false, JSON.stringify(extra))
	}
})

test('fix2458: a field child whose content array carries the refusal skips', () => {
	const child = description()
	child.content.error = 'refused'
	const metadata = parseGroupNode(groupWith([child]))
	assert.equal(metadata.description, undefined)
	assert.equal(metadata.descriptionId, undefined)
})

test('fix2458: lawful field children behind definitive ones still win', () => {
	const extra = { error: 'refused' }
	const metadata = parseGroupNode(
		groupWith([
			description(extra),
			description({}, {}, 'lawful'),
			memberAdd(extra),
			memberAdd(),
			ephemeral(extra),
			ephemeral(),
			linkedParent(extra),
			linkedParent(),
			encryption(extra),
			encryption()
		])
	)
	assert.equal(metadata.description, 'lawful')
	assert.equal(metadata.memberAddMode, 'all_member')
	assert.equal(metadata.ephemeralDuration, 3600)
	assert.equal(metadata.linkedParent, '999@g.us')
	assert.equal(metadata.encryptionKeys.groupEncryptionKey.keyId, 7)
})

test('fix2458: a definitive inner body skips; a lawful body behind it wins', () => {
	const refusedOnly = parseGroupNode(groupWith([description({}, { error: 'refused' })]))
	assert.equal(refusedOnly.description, undefined)
	assert.equal(refusedOnly.descriptionId, 'D1', 'the lawful description child still names its version')
	const both = node('description', { id: 'D2' }, [
		node('body', {}, 'refused body', { acknowledged: false }),
		node('body', {}, 'lawful body')
	])
	assert.equal(parseGroupNode(groupWith([both])).description, 'lawful body')
})

test('fix2458: a definitive inner group_join skips; a lawful state behind it wins', () => {
	const metadata = parseGroupNode(
		groupWith([
			node('membership_approval_mode', {}, [
				node('group_join', { state: 'on' }, undefined, { error: 'refused' }),
				node('group_join', { state: 'off' })
			])
		])
	)
	assert.equal(metadata.joinApprovalMode, false)
	// Skipping the only inner state leaves the lawful outer
	// child's bare-presence reading, exactly like a
	// membership_approval_mode with no group_join at all.
	const bare = parseGroupNode(groupWith([approval({}, { error: 'refused' }, 'off')]))
	assert.equal(bare.joinApprovalMode, true)
})

test('fix2458: a definitive key child or key bytes skip; a lawful key behind wins', () => {
	const refusedKey = parseGroupNode(groupWith([encryption({}, { error: 'refused' })]))
	assert.equal(refusedKey.encryptionKeys, undefined, 'no usable group key states no key material')
	const refusedBytes = new Uint8Array([1, 2, 3])
	refusedBytes.error = 'refused'
	assert.equal(parseGroupNode(groupWith([encryption({}, {}, refusedBytes)])).encryptionKeys, undefined)
	const both = node('encryption_keys', {}, [
		node('group_encryption_key', { key_id: '1' }, new Uint8Array([9]), { acknowledged: false }),
		node('group_encryption_key', { key_id: '2' }, new Uint8Array([8])),
		node('membership_form_key', { key_id: '3' }, new Uint8Array([7]), { error: 'refused' })
	])
	const metadata = parseGroupNode(groupWith([both]))
	assert.equal(metadata.encryptionKeys.groupEncryptionKey.keyId, 2)
	assert.equal(metadata.encryptionKeys.membershipFormKey, undefined, 'a definitive form key is omitted')
})

test('fix2458: an empty error field on a field child states nothing', () => {
	const metadata = parseGroupNode(groupWith([description({ error: '' }), ephemeral({ error: [] })]))
	assert.equal(metadata.description, 'hello')
	assert.equal(metadata.ephemeralDuration, 3600)
})
