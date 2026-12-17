// fix327-c3-parse-budget — batch 3.0.27 item 13
// (HB-1004 addendum 322): the exported parsers read and
// wrote the caller's examinedBudget.remaining without a
// guard — a throwing getter, a hostile valueOf, or a
// throwing setter escaped raw without a code, and a
// NaN budget never exhausted. The budget is now
// snapshotted and sanitised at the parser boundary
// (the participantBudget addendum 313 shape); the
// spent remainder writes back best-effort. Trials fail
// without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseCommunityNode } from '../dist/esm/services/communities.js'
import { parseGroupNode, parseParticipantOutcomes } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const groupNode = () =>
	node('group', { id: '111@g.us', subject: 'S', creator: '628111@s.whatsapp.net', creation: '1700000000' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
	])
const communityNode = () =>
	node('community', { id: '222@g.us', subject: 'C', creator: '628111@s.whatsapp.net', creation: '1700000000' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
	])

const structured = (code) => (error) => error instanceof KernelError && error.code === code

test('item 13: a throwing budget getter takes the structured refusal', () => {
	const budget = {
		get remaining() {
			throw new Error('boom')
		}
	}
	assert.throws(() => parseGroupNode(groupNode(), 1024, undefined, budget), structured('groups/invalid-response'))
})

test('item 13: a hostile budget valueOf takes the structured refusal', () => {
	const budget = {
		remaining: {
			valueOf() {
				throw new Error('boom')
			}
		}
	}
	assert.throws(() => parseGroupNode(groupNode(), 1024, undefined, budget), structured('groups/invalid-response'))
})

test('item 13: a throwing budget setter cannot replace the parse verdict', () => {
	let stored = 100
	const budget = {
		get remaining() {
			return stored
		},
		set remaining(_value) {
			throw new Error('boom')
		}
	}
	const metadata = parseGroupNode(groupNode(), 1024, undefined, budget)
	assert.equal(metadata.id, '111@g.us')
	assert.equal(metadata.participants.length, 1)
})

test('item 13: a NaN budget is an exhausted budget, never an endless one', () => {
	const metadata = parseGroupNode(groupNode(), 1024, undefined, { remaining: Number.NaN })
	assert.equal(metadata.id, '111@g.us')
	assert.equal(metadata.participants.length, 0, 'the sanitised budget stops the roster walk')
})

test('item 13 control: a shared budget still spends across the parse', () => {
	const budget = { remaining: 100 }
	const metadata = parseGroupNode(groupNode(), 1024, undefined, budget)
	assert.equal(metadata.participants.length, 1)
	assert.ok(budget.remaining < 100, `the caller-visible budget must reflect the spend, saw ${budget.remaining}`)
})

test('item 13 mirror: parseParticipantOutcomes guards its budget', () => {
	const budget = {
		get remaining() {
			throw new Error('boom')
		}
	}
	const outcomesNode = node('add', {}, [node('participant', { jid: '628111@s.whatsapp.net' })])
	assert.throws(
		() => parseParticipantOutcomes(outcomesNode, 'participantsUpdate', ['628111@s.whatsapp.net'], 'groups/invalid-response', budget),
		structured('groups/invalid-response')
	)
})

test('item 13 mirror: parseCommunityNode guards its budget', () => {
	const budget = {
		get remaining() {
			throw new Error('boom')
		}
	}
	assert.throws(() => parseCommunityNode(communityNode(), 1024, undefined, budget), structured('communities/invalid-response'))
})
