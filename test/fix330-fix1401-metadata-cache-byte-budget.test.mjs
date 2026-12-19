// fix1401 (HB-795 addendum 83): the group metadata cache
// bounded only its entry count — at the default 256 a full
// roster entry (~36k chars) projects ~9.2M retained chars,
// and a raised count raised the retention with it. The
// cache now carries an aggregate byte budget
// (metadataCacheBytes, default 16 MiB): oldest entries
// evict until both bounds hold, the newest always retained.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const bigGroupNode = (id) => {
	const participants = []
	for (let i = 0; i < 200; i += 1) {
		participants.push(node('participant', { jid: `628${100000 + i}@s.whatsapp.net` }))
	}
	return node('group', { id, subject: 'Grup Besar' }, participants)
}

const makeGroups = (options) => {
	const queries = []
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		query: async (queried) => {
			const id = queried.attrs.to
			queries.push(id)
			return node('iq', { type: 'result' }, [bigGroupNode(id)])
		}
	}
	const svc = new GroupsService(port, new TypedBus(), options)
	svc.start()
	return { svc, queries }
}

test('fix1401: the byte budget evicts the oldest entry past the aggregate bound', async () => {
	const { svc, queries } = makeGroups({ metadataCacheSize: 100, metadataCacheBytes: 30_000 })
	try {
		await svc.getGroupMetadata('111@g.us')
		await svc.getGroupMetadata('222@g.us')
		await svc.getGroupMetadata('333@g.us')
		assert.deepEqual(queries, ['111@g.us', '222@g.us', '333@g.us'])

		await svc.getGroupMetadata('333@g.us')
		assert.equal(queries.length, 3, 'the newest entry is retained under the budget')

		await svc.getGroupMetadata('111@g.us')
		assert.equal(queries.length, 4, 'the oldest entry was evicted by the byte budget and refetches')
	} finally {
		svc.dispose()
	}
})

test('fix1401 control: the default budget retains all three; an invalid budget refuses', async () => {
	const { svc, queries } = makeGroups({ metadataCacheSize: 100 })
	try {
		await svc.getGroupMetadata('111@g.us')
		await svc.getGroupMetadata('222@g.us')
		await svc.getGroupMetadata('333@g.us')
		await svc.getGroupMetadata('111@g.us')
		assert.equal(queries.length, 3, 'no eviction under the default 16 MiB budget')
	} finally {
		svc.dispose()
	}

	assert.throws(
		() => new GroupsService({ onNode: () => () => {}, sendNode: () => {}, creds: () => ({ me: { id: '628111@s.whatsapp.net' } }), query: async () => node('iq', { type: 'result' }, []) }, new TypedBus(), { metadataCacheBytes: -1 }),
		(err) => err.code === 'service/invalid-request'
	)
	assert.throws(
		() => new GroupsService({ onNode: () => () => {}, sendNode: () => {}, creds: () => ({ me: { id: '628111@s.whatsapp.net' } }), query: async () => node('iq', { type: 'result' }, []) }, new TypedBus(), { metadataCacheBytes: 300 * 1024 * 1024 }),
		(err) => err.code === 'service/invalid-request',
		'the budget ceiling refuses a memory-sink configuration'
	)
})
