// fix325-g1-groups-mutator-emit-epoch.test.mjs — batch 3.0.25 G1
// item 67 (HB-631 addendum 9): group mutators emitted and invalidated after their await without an epoch pin — a pre-dispose subject regressed the post-restart subject
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const groupResult = (subject) =>
	node('iq', { type: 'result' }, [node('group', { id: '120363000000000111', subject, size: '1' }, [node('participant', { jid: '628111@s.whatsapp.net' })])])

test('item 67: a pre-dispose subject emit does not cross into the new lifecycle', async () => {
	const pending = []
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: (stanza) =>
			new Promise((resolve) => {
				pending.push({ stanza, resolve })
			})
	}
	const bus = new TypedBus()
	const subjects = []
	bus.on('groups.update', (payload) => subjects.push(payload.groups[0].subject))
	const groups = new GroupsService(port, bus)

	const first = groups.updateSubject(GROUP, 'First')
	groups.dispose()
	groups.start()
	const second = groups.updateSubject(GROUP, 'Second')
	pending[1].resolve(node('iq', { type: 'result' }, []))
	await second
	pending[0].resolve(node('iq', { type: 'result' }, []))
	await first
	assert.deepEqual(subjects, ['Second'], 'the stale pre-dispose subject never emits after the restart')
	groups.dispose()
})

test('item 67 control: sequential subjects emit in order', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => node('iq', { type: 'result' }, [])
	}
	const bus = new TypedBus()
	const subjects = []
	bus.on('groups.update', (payload) => subjects.push(payload.groups[0].subject))
	const groups = new GroupsService(port, bus)
	await groups.updateSubject(GROUP, 'First')
	await groups.updateSubject(GROUP, 'Second')
	assert.deepEqual(subjects, ['First', 'Second'])
	groups.dispose()
})

test('item 67: a pre-dispose create publishes no upsert into the new lifecycle', async () => {
	const pending = []
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: () =>
			new Promise((resolve) => {
				pending.push(resolve)
			})
	}
	const bus = new TypedBus()
	const upserts = []
	bus.on('groups.upsert', (payload) => upserts.push(payload))
	const groups = new GroupsService(port, bus)
	const creating = groups.createGroup('Grup Baru', ['628111@s.whatsapp.net'])
	groups.dispose()
	groups.start()
	pending[0](groupResult('Grup Baru'))
	const metadata = await creating
	assert.equal(metadata.subject, 'Grup Baru', 'the caller keeps its result')
	assert.equal(upserts.length, 0, 'no upsert crosses the dispose boundary')
	groups.dispose()
})
