// Fix 3.0.26 regression tests, cluster B6-content item 124
// (HB-1052 addendum 2): a memberLabel send carried no
// stanza meta, so the member_tag fan-out the receive side
// parses never fired for our own sends. buildOutgoing now
// surfaces the <meta tag_reason appdata="member_tag"/>
// companion (user_delete for the empty label), built from
// the shared token constants.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	MEMBER_TAG_APPDATA_ATTR,
	MEMBER_TAG_APPDATA_VALUE,
	MEMBER_TAG_META_TAG,
	MEMBER_TAG_REASON_ATTR,
	MEMBER_TAG_REASON_DELETE,
	MEMBER_TAG_REASON_UPDATE
} from '../dist/esm/kernel/codec/tokens.js'
import { buildMemberLabelMetaNode, buildOutgoing } from '../dist/esm/services/content.js'

test('HB-1052 add.2: a label build surfaces the user_update meta', () => {
	const built = buildOutgoing({ memberLabel: { label: 'VIP' } })
	assert.deepEqual(built.metaNode, {
		tag: 'meta',
		attrs: { tag_reason: 'user_update', appdata: 'member_tag' },
		content: []
	})
})

test('HB-1052 add.2: the empty label is the user_delete form', () => {
	const built = buildOutgoing({ memberLabel: { label: '' } })
	assert.deepEqual(built.metaNode, {
		tag: 'meta',
		attrs: { tag_reason: 'user_delete', appdata: 'member_tag' },
		content: []
	})
})

test('HB-1052 add.2: the meta follows the effective kind and only that kind', () => {
	assert.deepEqual(buildMemberLabelMetaNode({ forward: { content: { memberLabel: { label: '' } } } }), {
		tag: 'meta',
		attrs: { tag_reason: 'user_delete', appdata: 'member_tag' },
		content: []
	})
	assert.equal(buildMemberLabelMetaNode({ text: 'hi' }), undefined)
	assert.equal(buildOutgoing({ text: 'hi' }).metaNode, undefined)
})

test('HB-1052 add.2: the meta is built from the shared token constants', () => {
	assert.equal(MEMBER_TAG_META_TAG, 'meta')
	assert.equal(MEMBER_TAG_REASON_ATTR, 'tag_reason')
	assert.equal(MEMBER_TAG_REASON_UPDATE, 'user_update')
	assert.equal(MEMBER_TAG_REASON_DELETE, 'user_delete')
	assert.equal(MEMBER_TAG_APPDATA_ATTR, 'appdata')
	assert.equal(MEMBER_TAG_APPDATA_VALUE, 'member_tag')

	const meta = buildMemberLabelMetaNode({ memberLabel: { label: 'VIP' } })
	assert.equal(meta.tag, MEMBER_TAG_META_TAG)
	assert.equal(meta.attrs[MEMBER_TAG_REASON_ATTR], MEMBER_TAG_REASON_UPDATE)
	assert.equal(meta.attrs[MEMBER_TAG_APPDATA_ATTR], MEMBER_TAG_APPDATA_VALUE)
})
