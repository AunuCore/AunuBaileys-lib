// fix2462 (HB-795 addendum 165): a groups.update payload
// carrying a definitive refusal field — on the payload
// record, on its groups array, or on an update entry —
// beside a lawful subject still merged into the group
// metadata cache and was served without a refetch. The
// refused update now merges nothing, like an unreadable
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
const seedAnswer = () =>
	node('iq', { type: 'result' }, [
		node('group', { id: '12345', subject: 'SEED', size: '1' }, [
			node('participant', { jid: '628111@s.whatsapp.net' }, [])
		])
	])

const makeSeeded = async () => {
	const bus = new TypedBus()
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			return seedAnswer()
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

test('fix2462 control: a lawful groups.update merges into the cache', async () => {
	const seeded = await makeSeeded()
	seeded.bus.emit('groups.update', { groups: [{ id: GROUP_ID, subject: 'CHANGED' }] })
	assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'CHANGED')
	assert.equal(seeded.queries(), 1, 'the merged record answers from cache')
	close(seeded)
})

test('fix2462 contrast: an error-only update leaves the cache at SEED', async () => {
	const seeded = await makeSeeded()
	seeded.bus.emit('groups.update', { groups: [{ id: GROUP_ID, error: 'refused' }] })
	assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
	assert.equal(seeded.queries(), 1)
	close(seeded)
})

const refusedPayloads = [
	['payload record with a non-empty error', () => ({ groups: [{ id: GROUP_ID, subject: 'CHANGED' }], error: 'refused' })],
	['payload record acknowledged:false', () => ({ groups: [{ id: GROUP_ID, subject: 'CHANGED' }], acknowledged: false })],
	[
		'groups array with a non-empty error',
		() => {
			const groups = [{ id: GROUP_ID, subject: 'CHANGED' }]
			groups.error = 'refused'
			return { groups }
		}
	],
	[
		'groups array acknowledged:false',
		() => {
			const groups = [{ id: GROUP_ID, subject: 'CHANGED' }]
			groups.acknowledged = false
			return { groups }
		}
	],
	['update entry with a non-empty error', () => ({ groups: [{ id: GROUP_ID, subject: 'CHANGED', error: 'refused' }] })],
	['update entry acknowledged:false', () => ({ groups: [{ id: GROUP_ID, subject: 'CHANGED', acknowledged: false }] })]
]

for (const [label, makePayload] of refusedPayloads) {
	test(`fix2462: no merge on ${label}`, async () => {
		const seeded = await makeSeeded()
		seeded.bus.emit('groups.update', makePayload())
		assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'SEED')
		assert.equal(seeded.queries(), 1, 'the untouched cache still answers without a refetch')
		close(seeded)
	})
}

test('fix2462: a lawful entry behind a definitive entry still merges', async () => {
	const seeded = await makeSeeded()
	seeded.bus.emit('groups.update', {
		groups: [
			{ id: GROUP_ID, subject: 'REFUSED', error: 'refused' },
			{ id: GROUP_ID, subject: 'LAWFUL' }
		]
	})
	assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'LAWFUL')
	assert.equal(seeded.queries(), 1)
	close(seeded)
})

test('fix2462: an empty error field on the entry states nothing', async () => {
	const seeded = await makeSeeded()
	seeded.bus.emit('groups.update', { groups: [{ id: GROUP_ID, subject: 'CHANGED', error: '' }] })
	assert.equal((await seeded.service.getGroupMetadata(GROUP_ID)).subject, 'CHANGED')
	close(seeded)
})
