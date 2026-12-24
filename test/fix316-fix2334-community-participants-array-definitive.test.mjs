// fix2334 (HB-851 addendum 7): a community participants
// array carrying a definitive refusal field beside lawful
// jids still departed through communityCreateGroup,
// communityRequestParticipantsUpdate and
// communityParticipantsUpdate. The shared assertParticipants
// gate now refuses it before any query. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const PARTICIPANT = '628222@s.whatsapp.net'
const COMMUNITY = '120363000000000000@g.us'
const invalidRequest = (err) => err.code === 'service/invalid-request'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeService = () => {
	const queries = []
	const port = {
		query: async (stanza) => {
			queries.push(stanza)
			const child = stanza.content?.[0]
			if (child?.tag === 'create') {
				return node('iq', { type: 'result' }, [node('group', { id: COMMUNITY, subject: 'SEED' }, [node('participant', { jid: PARTICIPANT })])])
			}

			if (child?.tag === 'membership_requests_action') {
				return node('iq', { type: 'result' }, [
					node('membership_requests_action', {}, [node('approve', {}, [node('participant', { jid: PARTICIPANT })])])
				])
			}

			return node('iq', { type: 'result' }, [node('add', {}, [node('participant', { jid: PARTICIPANT })])])
		}
	}
	return { svc: new CommunitiesService(port), queries }
}

const calls = [
	['communityCreateGroup', (svc, participants) => svc.communityCreateGroup('SEED', participants, COMMUNITY)],
	['communityRequestParticipantsUpdate', (svc, participants) => svc.communityRequestParticipantsUpdate(COMMUNITY, participants, 'approve')],
	['communityParticipantsUpdate', (svc, participants) => svc.communityParticipantsUpdate(COMMUNITY, participants, 'add')]
]

test('fix2334 control: lawful participants reach all three paths', async () => {
	for (const [name, call] of calls) {
		const { svc, queries } = makeService()
		try {
			await call(svc, [PARTICIPANT])
			assert.equal(queries.length, 1, name)
		} finally {
			svc.dispose()
		}
	}
})

test('fix2334: a definitive participants array refuses before any query', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		for (const [name, call] of calls) {
			const { svc, queries } = makeService()
			try {
				await assert.rejects(call(svc, Object.assign([PARTICIPANT], extra)), invalidRequest, name)
				assert.equal(queries.length, 0, name)
			} finally {
				svc.dispose()
			}
		}
	}
})

test('fix2334 contrast: an error-only participants array refuses the same way', async () => {
	const { svc, queries } = makeService()
	try {
		await assert.rejects(svc.communityCreateGroup('SEED', Object.assign([], { error: 'not issued' }), COMMUNITY), invalidRequest)
		assert.equal(queries.length, 0)
	} finally {
		svc.dispose()
	}
})
