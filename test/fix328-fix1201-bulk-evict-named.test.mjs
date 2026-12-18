// fix328-fix1201 — HB-795 addendum 69: a complete bulk
// participating answer evicted cached groups it did not
// name, but the only emit carried the records present —
// a bus-following host kept the departed group forever.
// Each evicted key now takes the recorded departure
// announcement (group-participants.update remove, the
// leaveGroup pattern) under the same freshness snapshot
// as the eviction itself.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const participant = (jid) => ({ tag: 'participant', attrs: { jid } })
const groupNode = (id, subject, children, size) => ({
	tag: 'group',
	attrs: { id, subject, ...(size !== undefined ? { size: String(size) } : {}) },
	content: children
})
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const childTagOf = (node) => node.content?.[0]?.tag

const makeGroups = (script) => {
	const events = []
	const bus = new TypedBus()
	bus.on('groups.update', (p) => events.push({ name: 'groups.update', groups: p.groups.map((g) => g.id) }))
	bus.on('groups.upsert', (p) => events.push({ name: 'groups.upsert', groups: p.groups.map((g) => g.id) }))
	bus.on('group-participants.update', (p) => events.push({ name: 'group-participants.update', id: p.id, action: p.action }))
	let queries = 0
	const port = {
		query: async (node) => {
			queries += 1
			return script(node, queries)
		}
	}
	const svc = new GroupsService(port, bus)
	return { svc, bus, events, queries: () => queries }
}

test('HB-795 add. 69: a group absent from a complete bulk is named as departed on the bus', async () => {
	const G1 = '120363000000000011@g.us'
	const { svc, events, queries } = makeGroups((node) => {
		if (childTagOf(node) === 'participating') {
			return iqResult([{ tag: 'groups', attrs: {}, content: [] }])
		}

		return iqResult([groupNode(G1, 'Cached Subject', [participant('628111@s.whatsapp.net')], 1)])
	})
	await svc.getGroupMetadata(G1)
	events.length = 0
	const bulk = await svc.fetchAllParticipating()
	assert.deepEqual(Object.keys(bulk), [])
	const departures = events.filter((e) => e.name === 'group-participants.update' && e.id === G1 && e.action === 'remove')
	assert.equal(departures.length, 1, 'the evicted group is named as departed exactly once')
	const before = queries()
	await svc.getGroupMetadata(G1)
	assert.equal(queries() - before, 1, 'the cache eviction itself still stands')
})

test('HB-795 add. 69 control: a group present in the bulk draws no departure', async () => {
	const G1 = '120363000000000011@g.us'
	const { svc, events } = makeGroups((node) => {
		if (childTagOf(node) === 'participating') {
			return iqResult([{ tag: 'groups', attrs: {}, content: [groupNode(G1, 'Cached Subject', [participant('628111@s.whatsapp.net')], 1)] }])
		}

		return iqResult([groupNode(G1, 'Cached Subject', [participant('628111@s.whatsapp.net')], 1)])
	})
	await svc.getGroupMetadata(G1)
	events.length = 0
	await svc.fetchAllParticipating()
	assert.equal(events.filter((e) => e.name === 'group-participants.update').length, 0)
	assert.ok(events.some((e) => e.name === 'groups.update' && e.groups.includes(G1)), 'the present record still emits')
})
