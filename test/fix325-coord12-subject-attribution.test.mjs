// fix325-coord12-subject-attribution.test.mjs — batch 3.0.25
// COORD12 item 368 (HB-1078 addendum 1): subject attribution
// (s_o family + s_t) published even when the subject itself was
// unstated (blank/bidi/absent) — a ghost author on an empty
// subject, in both the group and community parsers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const ATTRIBUTION = {
	s_o: '628111@s.whatsapp.net',
	s_o_pn: '628111@s.whatsapp.net',
	s_o_username: 'someuser',
	s_t: '1700000000'
}

const assertNoAttribution = (metadata, label) => {
	assert.equal(metadata.subject, '', label)
	assert.equal(metadata.subjectAuthor, undefined, label)
	assert.equal(metadata.subjectAuthorPn, undefined, label)
	assert.equal(metadata.subjectAuthorUsername, undefined, label)
	assert.equal(metadata.subjectSetAt, undefined, label)
}

for (const [name, parse, tag] of [
	['group', parseGroupNode, 'group'],
	['community', parseCommunityNode, 'community']
]) {
	test(`item 368: ${name} parser publishes no subject attribution for an absent subject`, () => {
		const metadata = parse(node(tag, { id: '120363000000000001', ...ATTRIBUTION }))
		assertNoAttribution(metadata, 'absent subject')
	})

	test(`item 368: ${name} parser publishes no subject attribution for a blank subject`, () => {
		const metadata = parse(node(tag, { id: '120363000000000001', subject: '   ', ...ATTRIBUTION }))
		assertNoAttribution(metadata, 'blank subject')
	})

	test(`item 368: ${name} parser publishes no subject attribution for a bidi-only subject`, () => {
		const metadata = parse(node(tag, { id: '120363000000000001', subject: '\u202e\u2066', ...ATTRIBUTION }))
		assertNoAttribution(metadata, 'bidi subject')
	})

	test(`item 368 control: ${name} parser keeps attribution for a stated subject`, () => {
		const metadata = parse(node(tag, { id: '120363000000000001', subject: 'Real Subject', ...ATTRIBUTION }))
		assert.equal(metadata.subject, 'Real Subject')
		assert.equal(metadata.subjectAuthor, '628111@s.whatsapp.net')
		assert.equal(metadata.subjectSetAt, 1700000000)
	})
}
