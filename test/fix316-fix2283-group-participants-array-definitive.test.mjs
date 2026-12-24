// fix2283 (HB-851 addendum 6): a participants array
// carrying a definitive refusal field beside lawful jids
// still departed as a createGroup / participantsUpdate
// query and earned its 200 outcome. Both mutators now take
// the service/invalid-request verdict before any query.
// Fully offline.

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
			const child = stanza.content?.[0]
			if (child?.tag === 'create') {
				return node('iq', { type: 'result' }, [node('group', { id: GROUP, subject: 'SEED' }, [node('participant', { jid: PARTICIPANT })])])
			}

			return node('iq', { type: 'result' }, [node('add', {}, [node('participant', { jid: PARTICIPANT })])])
		}
	}
	return { svc: new GroupsService(port), queries }
}

test('fix2283 control: lawful participants create and update', async () => {
	const { svc, queries } = makeService()
	try {
		const created = await svc.createGroup('SEED', [PARTICIPANT])
		assert.equal(created.subject, 'SEED')
		const outcomes = await svc.participantsUpdate(GROUP, [PARTICIPANT], 'add')
		assert.deepEqual(outcomes, [{ jid: PARTICIPANT, status: '200' }])
		assert.equal(queries.length, 2)
	} finally {
		svc.dispose()
	}
})

test('fix2283: a definitive participants array refuses before any query', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const createSide = makeService()
		try {
			await assert.rejects(createSide.svc.createGroup('SEED', Object.assign([PARTICIPANT], extra)), invalidRequest)
			assert.equal(createSide.queries.length, 0)
		} finally {
			createSide.svc.dispose()
		}

		const updateSide = makeService()
		try {
			await assert.rejects(updateSide.svc.participantsUpdate(GROUP, Object.assign([PARTICIPANT], extra), 'add'), invalidRequest)
			assert.equal(updateSide.queries.length, 0)
		} finally {
			updateSide.svc.dispose()
		}
	}
})

test('fix2283 contrast: an error-only participants array refuses the same way', async () => {
	const { svc, queries } = makeService()
	try {
		await assert.rejects(svc.createGroup('SEED', Object.assign([], { error: 'not issued' })), invalidRequest)
		assert.equal(queries.length, 0)
	} finally {
		svc.dispose()
	}
})
