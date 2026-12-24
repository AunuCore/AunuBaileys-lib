// fix2335 (HB-851 addendum 8): a requestParticipantsUpdate
// participants array carrying a definitive refusal field
// beside lawful jids still drove the approve roster,
// unlike createGroup/participantsUpdate (fix2283). It now
// refuses before any query. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const PARTICIPANT = '628222@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const invalidRequest = (err) => err.code === 'service/invalid-request'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeService = () => {
	const queries = []
	const port = {
		query: async (stanza) => {
			queries.push(stanza)
			return node('iq', { type: 'result' }, [
				node('membership_requests_action', {}, [node('approve', {}, [node('participant', { jid: PARTICIPANT })])])
			])
		}
	}
	return { svc: new GroupsService(port), queries }
}

test('fix2335 control: lawful participants earn their outcome', async () => {
	const { svc, queries } = makeService()
	try {
		const outcomes = await svc.requestParticipantsUpdate(GROUP, [PARTICIPANT], 'approve')
		assert.deepEqual(outcomes, [{ jid: PARTICIPANT, status: '200' }])
		assert.equal(queries.length, 1)
	} finally {
		svc.dispose()
	}
})

test('fix2335: a definitive participants array refuses before any query', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const { svc, queries } = makeService()
		try {
			await assert.rejects(svc.requestParticipantsUpdate(GROUP, Object.assign([PARTICIPANT], extra), 'approve'), invalidRequest)
			assert.equal(queries.length, 0)
		} finally {
			svc.dispose()
		}
	}
})

test('fix2335 contrast: an error-only participants array refuses the same way', async () => {
	const { svc, queries } = makeService()
	try {
		await assert.rejects(svc.requestParticipantsUpdate(GROUP, Object.assign([], { error: 'not issued' }), 'approve'), invalidRequest)
		assert.equal(queries.length, 0)
	} finally {
		svc.dispose()
	}
})
