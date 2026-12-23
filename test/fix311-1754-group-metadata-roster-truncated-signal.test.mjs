// fix311-1754 — HB-897 addendum 21: a junk prefix spending the
// examined budget answered participants=[] size=0, identical
// to a genuinely empty group, with the truncation known only
// to the cache. GroupMetadata now surfaces rosterTruncated
// when (and only when) the roster read was partial. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const participant = (jid) => node('participant', { jid })

test('fix1754: a junk-prefix roster surfaces rosterTruncated', () => {
	const junk = Array.from({ length: 9000 }, () => node('junk', {}))
	const group = node('group', { id: '120363000000000001', subject: 'G', size: '2' }, [
		...junk,
		participant('628111@s.whatsapp.net'),
		participant('628222@s.whatsapp.net')
	])
	const metadata = parseGroupNode(group)
	assert.equal(metadata.participants.length, 0, 'the budget stopped before the participants')
	assert.equal(metadata.rosterTruncated, true, 'the partial roster is signalled')
})

test('fix1754 control: a whole roster and an empty group carry no truncation flag', () => {
	const whole = parseGroupNode(
		node('group', { id: '120363000000000001', subject: 'G', size: '2' }, [
			participant('628111@s.whatsapp.net'),
			participant('628222@s.whatsapp.net')
		])
	)
	assert.equal(whole.participants.length, 2)
	assert.equal(whole.rosterTruncated, undefined)
	const empty = parseGroupNode(node('group', { id: '120363000000000001', subject: 'G', size: '0' }, []))
	assert.equal(empty.participants.length, 0)
	assert.equal(empty.rosterTruncated, undefined, 'a genuinely empty group is distinguishable')
})
