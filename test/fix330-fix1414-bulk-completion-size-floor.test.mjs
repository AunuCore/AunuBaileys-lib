// fix330-fix1414 — HB-795 addendum 84 (batch 3.0.30 item 47):
// bulk completion copied a rich copy's roster into a sparse
// record without raising its size, publishing
// size < participants.length to return, cache and emit —
// the impossible fact the parser's own size floor forbids.
// Completion now floors size at the largest of both stated
// sizes and the completed roster (group and community).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const participant = (jid) => node('participant', { jid })
const five = ['628111@s.whatsapp.net', '628222@s.whatsapp.net', '628333@s.whatsapp.net', '628444@s.whatsapp.net', '628555@s.whatsapp.net'].map(participant)

const groupBulk = (groups) => {
	const queries = []
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (queried) => {
			queries.push(queried)
			if (queried.content?.[0]?.tag === 'participating') {
				return iqResult([node('groups', {}, groups)])
			}

			return iqResult([])
		}
	}
	const bus = new TypedBus()
	const emits = []
	bus.on('groups.update', (payload) => emits.push(payload))
	return { svc: new GroupsService(port, bus), queries, emits }
}

test('fix1414: a sparse group completed with a rich roster publishes size at the roster floor', async () => {
	const { svc, queries, emits } = groupBulk([
		node('group', { id: '111@g.us', subject: 'Grup' }),
		node('group', { id: '111@g.us', subject: 'Grup' }, five)
	])
	const data = await svc.fetchAllParticipating()
	assert.equal(data['111@g.us'].participants.length, 5)
	assert.equal(data['111@g.us'].size, 5, 'the completed record does not publish size < participants.length')
	const emitted = emits.flatMap((payload) => payload.groups ?? [])
	assert.equal(emitted[0].size, 5, 'the emit carries the same floored size')
	const cached = await svc.getGroupMetadata('111@g.us')
	assert.equal(cached.size, 5, 'the cache serves the floored size')
	assert.equal(queries.length, 1, 'the cached read needed no second query')
	svc.dispose()
})

test('fix1414: a stated sparse size below the completed roster rises to the roster', async () => {
	const { svc } = groupBulk([
		node('group', { id: '111@g.us', subject: 'Grup', size: '2' }),
		node('group', { id: '111@g.us', subject: 'Grup' }, five)
	])
	const data = await svc.fetchAllParticipating()
	assert.equal(data['111@g.us'].size, 5)
	svc.dispose()
})

test('fix1414: the community completion floors size the same way', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		query: async () =>
			iqResult([
				node('communities', {}, [
					node('community', { id: '111@g.us', subject: 'Komunitas' }),
					node('community', { id: '111@g.us', subject: 'Komunitas' }, five.slice(0, 3))
				])
			])
	}
	const svc = new CommunitiesService(port, new TypedBus())
	const data = await svc.communityFetchAllParticipating()
	assert.equal(data['111@g.us'].participants.length, 3)
	assert.equal(data['111@g.us'].size, 3)
	svc.dispose()
})

test('fix1414 control: a stated size above the roster is preserved', async () => {
	const { svc } = groupBulk([node('group', { id: '111@g.us', subject: 'Grup', size: '10' }, five.slice(0, 2))])
	const data = await svc.fetchAllParticipating()
	assert.equal(data['111@g.us'].size, 10, 'the floor raises, never lowers, a stated size')
	assert.equal(data['111@g.us'].participants.length, 2)
	svc.dispose()
})

test('fix1414 control: a sparse-only record stays consistent at zero', async () => {
	const { svc } = groupBulk([node('group', { id: '111@g.us', subject: 'Grup' })])
	const data = await svc.fetchAllParticipating()
	assert.equal(data['111@g.us'].size, 0)
	assert.equal(data['111@g.us'].participants.length, 0)
	svc.dispose()
})
