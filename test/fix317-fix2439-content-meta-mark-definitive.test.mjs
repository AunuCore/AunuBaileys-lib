// fix2439 (HB-1052 addendum 4): lawful memberLabel / media
// / group-status content carrying definitive failure
// fields still produced its meta/mark, the inner field
// copied along. It now answers no-meta / refuses the
// mark verdict of its surface. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMemberLabelMetaNode, withGroupStatus, withMediaSpoiler } from '../dist/esm/services/content.js'

const memberLabel = () => ({ memberLabel: { label: 'TAGLABEL' } })
const image = () => ({ image: { url: 'https://mmg.whatsapp.net/v/x' } })

test('fix2439 control: lawful content produces meta and marks', () => {
	assert.equal(buildMemberLabelMetaNode(memberLabel()).attrs.tag_reason, 'user_update')
	assert.equal(buildMemberLabelMetaNode({ forward: { content: memberLabel() } }).attrs.tag_reason, 'user_update')
	assert.equal(withMediaSpoiler(image()).image.spoiler, true)
	assert.equal(withGroupStatus({ text: 'halo' }).groupStatus, true)
	assert.equal(withGroupStatus(image()).image.groupStatus, true)
})

for (const [label, make] of [
	['memberLabel content with an error field', () => ({ ...memberLabel(), error: 'read failed' })],
	['memberLabel record with acknowledged false', () => ({ memberLabel: { label: 'TAGLABEL', acknowledged: false } })],
	['forwarded memberLabel content with an error field', () => ({ forward: { content: { ...memberLabel(), error: 'read failed' } } })]
]) {
	test(`fix2439: ${label} answers no meta`, () => {
		assert.equal(buildMemberLabelMetaNode(make()), undefined)
	})
}

test('fix2439 contrast: error-only content answers no meta', () => {
	assert.equal(buildMemberLabelMetaNode({ error: 'read failed' }), undefined)
})

for (const [label, make] of [
	['media content with an error field', () => ({ ...image(), error: 'read failed' })],
	['media inner with acknowledged false', () => ({ image: { url: 'https://mmg.whatsapp.net/v/x', acknowledged: false } })]
]) {
	test(`fix2439: spoiler ${label} refuses content/invalid-content`, () => {
		assert.throws(() => withMediaSpoiler(make()), (err) => err.code === 'content/invalid-content')
	})
}

for (const [label, make] of [
	['text content with an error field', () => ({ text: 'halo', error: 'read failed' })],
	['image content with an error field', () => ({ ...image(), error: 'read failed' })],
	['image inner with acknowledged false', () => ({ image: { url: 'https://mmg.whatsapp.net/v/x', acknowledged: false } })]
]) {
	test(`fix2439: group-status ${label} refuses content/invalid-group-status`, () => {
		assert.throws(() => withGroupStatus(make()), (err) => err.code === 'content/invalid-group-status')
	})
}
