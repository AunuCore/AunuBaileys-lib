// fix326-b5-groups-parser-param-guards.test.mjs — batch 3.0.26 B5
// item 98 (HB-1004 addendum 313): exported parsers threw raw
// on hostile parameters — Math.trunc ran a budget object's
// valueOf, and a non-string participant entry died in
// includes(). Trials fail without the fix; controls pin the
// healthy parameter shapes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { fillMissingOutcomes, parseGroupNode, parseParticipantOutcomes } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const hasCode = (code) => (err) => err && err.code === code

const groupNode = () =>
	node('group', { id: '120363000000000111', subject: 'Grup' }, [node('participant', { jid: '628111@s.whatsapp.net' })])

const hostileBudget = () => ({
	valueOf() {
		throw new Error('budget boom')
	}
})

test('item 98: a hostile group participant budget takes the structured verdict', () => {
	assert.throws(() => parseGroupNode(groupNode(), hostileBudget()), hasCode('groups/invalid-response'))
})

test('item 98: a hostile community participant budget takes the structured verdict', () => {
	assert.throws(
		() => parseCommunityNode(node('community', { id: '120363000000000111', subject: 'Komunitas' }, []), hostileBudget()),
		hasCode('communities/invalid-response')
	)
})

test('item 98: a non-string participant entry takes the structured verdict', () => {
	const outcomesNode = node('approve', {}, [node('participant', { jid: '628222@s.whatsapp.net' })])
	assert.throws(() => parseParticipantOutcomes(outcomesNode, 'requestParticipantsUpdate', [42]), hasCode('groups/invalid-response'))
	assert.throws(() => parseParticipantOutcomes(outcomesNode, 'requestParticipantsUpdate', '628222@s.whatsapp.net'), hasCode('groups/invalid-response'))
})

test('item 98: hostile fillMissingOutcomes inputs take the structured verdict', () => {
	assert.throws(() => fillMissingOutcomes([], [42]), hasCode('groups/invalid-response'))
	assert.throws(() => fillMissingOutcomes([{ status: '200' }], []), hasCode('groups/invalid-response'))
})

test('item 98 control: healthy budgets and entries parse as before', () => {
	assert.equal(parseGroupNode(groupNode(), 10).participants.length, 1)
	const outcomesNode = node('approve', {}, [node('participant', { jid: '628222@s.whatsapp.net' })])
	assert.deepEqual(parseParticipantOutcomes(outcomesNode, 'requestParticipantsUpdate', ['628222@s.whatsapp.net']), [
		{ jid: '628222@s.whatsapp.net', status: '200' }
	])
	assert.deepEqual(fillMissingOutcomes([], ['628222@s.whatsapp.net']), [{ jid: '628222@s.whatsapp.net', status: 'missing' }])
})
