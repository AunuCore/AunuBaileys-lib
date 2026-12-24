// fix2223 (HB-982 addendum 259): a participant-outcome
// container, its content array, an entry node, the
// requested list, an outcomes array or an outcome record
// carrying acknowledged:false or a non-empty error beside
// lawful material still produced a '200'/'missing'
// outcome — success stated by a reading its sender
// declared failed. Every level now takes the parser's
// groups/invalid-response verdict. The entry's recorded
// attrs error status is a different field and still
// judges as the participant's status. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { fillMissingOutcomes, parseParticipantOutcomes } from '../dist/esm/services/groups.js'

const JID = '628111@s.whatsapp.net'

const entryNode = (extra = {}, attrs = {}) => ({
	tag: 'participant',
	attrs: { jid: JID, ...attrs },
	content: [],
	...extra
})
const containerNode = (entries, extra = {}) => ({ tag: 'add', attrs: {}, content: entries, ...extra })

const invalidResponse = (error) => error.code === 'groups/invalid-response'

test('fix2223: control — a lawful entry earns its 200 outcome', () => {
	assert.deepEqual(parseParticipantOutcomes(containerNode([entryNode()]), 'op', [JID]), [{ jid: JID, status: '200' }])
})

test('fix2223: control — the recorded attrs error status still judges as the outcome status', () => {
	assert.deepEqual(parseParticipantOutcomes(containerNode([entryNode({}, { error: '403' })]), 'op', [JID]), [{ jid: JID, status: '403' }])
})

test('fix2223: contrast — no outcome node refuses invalid-response', () => {
	assert.throws(() => parseParticipantOutcomes(undefined, 'op', [JID]), invalidResponse)
})

const refusedParses = [
	['container with a non-empty error', () => parseParticipantOutcomes(containerNode([entryNode()], { error: 'refused' }), 'op', [JID])],
	['container acknowledged:false', () => parseParticipantOutcomes(containerNode([entryNode()], { acknowledged: false }), 'op', [JID])],
	['container content array with a non-empty error', () => {
		const container = containerNode([entryNode()])
		container.content.error = 'refused'
		return parseParticipantOutcomes(container, 'op', [JID])
	}],
	['entry node with a non-empty error', () => parseParticipantOutcomes(containerNode([entryNode({ error: 'refused' })]), 'op', [JID])],
	['entry node acknowledged:false', () => parseParticipantOutcomes(containerNode([entryNode({ acknowledged: false })]), 'op', [JID])],
	['entry content array acknowledged:false', () => {
		const entry = entryNode()
		entry.content.acknowledged = false
		return parseParticipantOutcomes(containerNode([entry]), 'op', [JID])
	}],
	['requested list with a non-empty error', () => {
		const list = [JID]
		list.error = 'refused'
		return parseParticipantOutcomes(containerNode([entryNode()]), 'op', list)
	}]
]

for (const [label, run] of refusedParses) {
	test(`fix2223: outcomes refuse on ${label}`, () => {
		assert.throws(run, invalidResponse)
	})
}

test('fix2223: control — fillMissingOutcomes still fills a missing outcome', () => {
	assert.deepEqual(fillMissingOutcomes([], [JID]), [{ jid: JID, status: 'missing' }])
	assert.deepEqual(fillMissingOutcomes([{ jid: JID, status: '200' }], [JID]), [{ jid: JID, status: '200' }])
})

const refusedFills = [
	['outcomes array acknowledged:false', () => {
		const outcomes = [{ jid: JID, status: '200' }]
		outcomes.acknowledged = false
		return fillMissingOutcomes(outcomes, [JID])
	}],
	['participant list with a non-empty error', () => {
		const list = [JID]
		list.error = 'refused'
		return fillMissingOutcomes([], list)
	}],
	['outcome record with a non-empty error', () => fillMissingOutcomes([{ jid: JID, status: '200', error: 'refused' }], [JID])],
	['outcome record acknowledged:false', () => fillMissingOutcomes([{ jid: JID, status: '200', acknowledged: false }], [JID])]
]

for (const [label, run] of refusedFills) {
	test(`fix2223: fill refuses on ${label}`, () => {
		assert.throws(run, invalidResponse)
	})
}
