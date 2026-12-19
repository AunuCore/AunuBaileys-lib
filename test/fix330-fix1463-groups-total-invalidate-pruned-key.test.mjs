// fix330-fix1463 — HB-795 addendum 98 (batch 3.0.30 item 96):
// total invalidation bumped only cache/seq/ticket/in-flight
// keys, so a key whose sequence had been pruned (known only
// through its prune mark) kept the same absent sequence and
// the same mark across the invalidation — a bulk sent
// before it refilled cache, return and emit afterwards.
// The total bump now includes the prune-mark keys.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const groupNode = (id, subject) => node('group', { id, subject }, [node('participant', { jid: '628111@s.whatsapp.net' })])
const K = '120363000000000001@g.us'
const FRESH = '120363000000000002@g.us'

const makeService = () => {
	let resolveBulk
	const bulkGate = new Promise((resolve) => {
		resolveBulk = resolve
	})
	const queries = []
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (queried) => {
			queries.push(queried)
			if (queried.content?.[0]?.tag === 'participating') {
				return bulkGate
			}

			return iqResult([groupNode(K, 'Refetched')])
		}
	}
	const bus = new TypedBus()
	const emits = []
	bus.on('groups.update', (payload) => emits.push(payload))
	const svc = new GroupsService(port, bus)
	const landBulk = () =>
		resolveBulk(iqResult([node('groups', {}, [groupNode(K, 'Stale'), groupNode(FRESH, 'Fresh')])]))
	return { svc, queries, emits, landBulk }
}

const pruneKeyK = (svc) => {
	// K's sequence is the oldest tombstone; 4096 further
	// invalidations push it past the tombstone budget into
	// a prune mark (MAX_SEQ_TOMBSTONES).
	svc.invalidateGroupMetadata(K)
	for (let i = 0; i < 4096; i += 1) {
		svc.invalidateGroupMetadata(`121${1000000 + i}@g.us`)
	}
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('fix1463: a total invalidation stales a pruned key against an in-flight bulk', async () => {
	const { svc, queries, emits, landBulk } = makeService()
	pruneKeyK(svc)
	const bulk = svc.fetchAllParticipating()
	await tick()
	svc.invalidateGroupMetadata()
	landBulk()
	const data = await bulk
	assert.equal(data[K], undefined, 'the stale bulk record for the pruned key does not return')
	assert.equal(data[FRESH]?.subject, 'Fresh', 'a key the invalidation never knew still lands')
	const emitted = emits.flatMap((payload) => payload.groups ?? [])
	assert.deepEqual(emitted.map((group) => group.id), [FRESH], 'the stale record does not emit')
	const queriesBefore = queries.length
	const refetched = await svc.getGroupMetadata(K)
	assert.equal(refetched.subject, 'Refetched', 'the bulk did not refill the cache for the pruned key')
	assert.equal(queries.length, queriesBefore + 1, 'the read refetched instead of serving the stale bulk record')
	svc.dispose()
})

test('fix1463 control: a per-key invalidation stales the same pruned key', async () => {
	const { svc, landBulk } = makeService()
	pruneKeyK(svc)
	const bulk = svc.fetchAllParticipating()
	await tick()
	svc.invalidateGroupMetadata(K)
	landBulk()
	const data = await bulk
	assert.equal(data[K], undefined)
	assert.equal(data[FRESH]?.subject, 'Fresh')
	svc.dispose()
})

test('fix1463 control: without an invalidation the bulk record for the pruned key lands', async () => {
	const { svc, landBulk } = makeService()
	pruneKeyK(svc)
	const bulk = svc.fetchAllParticipating()
	await tick()
	landBulk()
	const data = await bulk
	assert.equal(data[K]?.subject, 'Stale', 'the record itself is fine — only the invalidation stales it')
	svc.dispose()
})
