// fix328-fix1202 — HB-897 addendum 13: a roster the
// examined budget truncated was refused by the cache
// writers (addendum 8) but still published whole — the
// bulk groups.update and the create groups.upsert
// carried participants: [] beside size: 2, so a host
// applying the emit replaced a whole roster with the
// partial one while the cache refetched. Truncated
// records now take the cache judgement on the emit
// paths too; the direct return value stands.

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
const junkChildren = (n) => Array.from({ length: n }, () => ({ tag: 'junk', attrs: {} }))

const makeGroups = (script) => {
	const events = []
	const bus = new TypedBus()
	bus.on('groups.update', (p) => events.push({ name: 'groups.update', groups: p.groups.map((g) => ({ id: g.id, size: g.size, participants: g.participants?.length })) }))
	bus.on('groups.upsert', (p) => events.push({ name: 'groups.upsert', groups: p.groups.map((g) => ({ id: g.id, size: g.size, participants: g.participants?.length })) }))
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

test('HB-897 add. 13: a truncated bulk record is not emitted as a whole roster', async () => {
	const G2 = '120363000000000012@g.us'
	const truncated = groupNode(G2, 'Truncated', [...junkChildren(8193), participant('628111@s.whatsapp.net'), participant('628222@s.whatsapp.net')], 2)
	const { svc, events, queries } = makeGroups((node) => {
		if (childTagOf(node) === 'participating') {
			return iqResult([{ tag: 'groups', attrs: {}, content: [truncated] }])
		}

		return iqResult([groupNode(G2, 'Whole', [participant('628111@s.whatsapp.net'), participant('628222@s.whatsapp.net')], 2)])
	})
	const bulk = await svc.fetchAllParticipating()
	assert.equal(bulk[G2].size, 2, 'the direct return still carries the record')
	assert.equal(bulk[G2].participants.length, 0)
	const emitted = events.flatMap((e) => e.groups)
	assert.ok(!emitted.some((g) => g.id === G2), 'the truncated record is not published on the bus')
	const before = queries()
	const reread = await svc.getGroupMetadata(G2)
	assert.equal(reread.participants.length, 2, 'the next read refetches the whole roster')
	assert.equal(queries() - before, 1)
})

test('HB-897 add. 13: a truncated create record is not upserted whole', async () => {
	const G3 = '120363000000000013@g.us'
	const truncated = groupNode(G3, 'Created Truncated', [...junkChildren(8193), participant('628111@s.whatsapp.net')], 1)
	const { svc, events } = makeGroups((node) => {
		if (childTagOf(node) === 'create') {
			return iqResult([truncated])
		}

		return iqResult([groupNode(G3, 'Whole', [participant('628111@s.whatsapp.net')], 1)])
	})
	const created = await svc.createGroup('Created Truncated', ['628111@s.whatsapp.net'])
	assert.equal(created.size, 1, 'the create return still carries the record')
	assert.equal(created.participants.length, 0)
	const upserts = events.filter((e) => e.name === 'groups.upsert').flatMap((e) => e.groups)
	assert.ok(!upserts.some((g) => g.id === G3), 'the truncated create record is not published as an upsert')
})

test('HB-897 add. 13 control: a whole bulk record still emits and caches', async () => {
	const G2 = '120363000000000012@g.us'
	const clean = groupNode(G2, 'Clean', [participant('628111@s.whatsapp.net'), participant('628222@s.whatsapp.net')], 2)
	const { svc, events, queries } = makeGroups((node) => {
		if (childTagOf(node) === 'participating') {
			return iqResult([{ tag: 'groups', attrs: {}, content: [clean] }])
		}

		return iqResult([clean])
	})
	await svc.fetchAllParticipating()
	const emitted = events.flatMap((e) => e.groups)
	assert.ok(emitted.some((g) => g.id === G2 && g.participants === 2), 'the whole record emits')
	const before = queries()
	await svc.getGroupMetadata(G2)
	assert.equal(queries() - before, 0, 'the whole record caches')
})
