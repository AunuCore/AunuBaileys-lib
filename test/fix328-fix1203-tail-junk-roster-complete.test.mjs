// fix328-fix1203 — HB-897 addendum 14: junk children
// AFTER a provably complete roster (unique participants
// seen equals the stated size) still marked the record
// truncated when they spent the examined budget, so the
// record never cached and every read repeated the full
// query. A budget stop now truncates only a roster that
// is not provably complete; junk ahead of the
// participants (addendum 8) still truncates.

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
const junkChildren = (n) => Array.from({ length: n }, () => ({ tag: 'junk', attrs: {} }))

const makeGroups = (script) => {
	const bus = new TypedBus()
	let queries = 0
	const port = {
		query: async (node) => {
			queries += 1
			return script(node, queries)
		}
	}
	const svc = new GroupsService(port, bus)
	return { svc, queries: () => queries }
}

test('HB-897 add. 14: tail junk after a complete roster caches (one query for two reads)', async () => {
	const G4 = '120363000000000014@g.us'
	const tailJunk = groupNode(G4, 'Tail Junk', [participant('628111@s.whatsapp.net'), participant('628222@s.whatsapp.net'), ...junkChildren(8193)], 2)
	const { svc, queries } = makeGroups(() => iqResult([tailJunk]))
	const first = await svc.getGroupMetadata(G4)
	assert.equal(first.participants.length, 2)
	assert.equal(first.size, 2)
	await svc.getGroupMetadata(G4)
	assert.equal(queries(), 1, 'the second read serves the cached complete roster')
})

test('HB-897 add. 14 control: junk ahead of the participants still truncates (addendum 8)', async () => {
	const G4 = '120363000000000014@g.us'
	const headJunk = groupNode(G4, 'Head Junk', [...junkChildren(8193), participant('628111@s.whatsapp.net'), participant('628222@s.whatsapp.net')], 2)
	const { svc, queries } = makeGroups(() => iqResult([headJunk]))
	const first = await svc.getGroupMetadata(G4)
	assert.equal(first.participants.length, 0)
	await svc.getGroupMetadata(G4)
	assert.equal(queries(), 2, 'the truncated record refetches instead of caching')
})

test('HB-897 add. 14 control: an incomplete roster with tail junk still truncates', async () => {
	const G4 = '120363000000000014@g.us'
	const partial = groupNode(G4, 'Partial', [participant('628111@s.whatsapp.net'), ...junkChildren(8193)], 2)
	const { svc, queries } = makeGroups(() => iqResult([partial]))
	const first = await svc.getGroupMetadata(G4)
	assert.equal(first.participants.length, 1)
	assert.equal(first.size, 2)
	await svc.getGroupMetadata(G4)
	assert.equal(queries(), 2, 'seen below the stated size is not provably complete')
})
