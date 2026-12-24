// fix2463 (HB-795 addendum 166): a
// group-participants.update payload carrying a definitive
// refusal field beside its lawful group id still evicted
// the cached group metadata and forced a refetch. The
// refused payload now evicts nothing, like an unreadable
// one. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP_ID = '12345@g.us'
const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})
const answer = (subject) =>
	node('iq', { type: 'result' }, [
		node('group', { id: '12345', subject, size: '1' }, [node('participant', { jid: '628111@s.whatsapp.net' }, [])])
	])

const makeSeeded = async () => {
	const bus = new TypedBus()
	const subjects = ['SEED', 'REFETCHED']
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			return answer(subjects.shift() ?? 'EXTRA')
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'registered'
	}
	const service = new GroupsService(port, bus)
	assert.equal((await service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
	assert.equal(queries, 1)
	return { bus, service, queries: () => queries }
}

const close = ({ bus, service }) => {
	service.dispose()
	bus.dispose()
}

const participantsPayload = (extra = {}) => ({
	id: GROUP_ID,
	participants: ['628222@s.whatsapp.net'],
	action: 'add',
	...extra
})

test('fix2463 control: a lawful participants update evicts and refetches', async () => {
	const seeded = await makeSeeded()
	seeded.bus.emit('group-participants.update', participantsPayload())
	assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'REFETCHED')
	assert.equal(seeded.queries(), 2)
	close(seeded)
})

test('fix2463 contrast: an error-only payload leaves the cache intact', async () => {
	const seeded = await makeSeeded()
	seeded.bus.emit('group-participants.update', { error: 'refused' })
	assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
	assert.equal(seeded.queries(), 1, 'no refetch was forced')
	close(seeded)
})

for (const extra of [{ error: 'refused' }, { acknowledged: false }]) {
	test(`fix2463: a definitive payload evicts nothing (${JSON.stringify(extra)})`, async () => {
		const seeded = await makeSeeded()
		seeded.bus.emit('group-participants.update', participantsPayload(extra))
		assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
		assert.equal(seeded.queries(), 1, 'no refetch was forced')
		close(seeded)
	})
}

test('fix2463: an empty error field on the payload states nothing', async () => {
	const seeded = await makeSeeded()
	seeded.bus.emit('group-participants.update', participantsPayload({ error: '' }))
	assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'REFETCHED')
	assert.equal(seeded.queries(), 2)
	close(seeded)
})
