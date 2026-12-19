// fix330-fix1438 — HB-795 addendum 92 (batch 3.0.30 item 71):
// the community bulk pass pinned only the lifecycle epoch,
// so a mutator landing after the bulk query was sent was
// overwritten on the bus (and in the return) by the bulk's
// pre-mutation snapshot — a bus-following host regressed
// to the old subject. CommunitiesService now keeps a
// per-id write sequence driven by mutators and single
// reads, snapshotted at bulk send; a record whose sequence
// moved is withheld from the emit and replaced in the
// return by its fresh copy or absence.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const GID = '120363000000000001@g.us'
const communityNode = (subject) =>
	node('community', { id: GID, subject }, [node('participant', { jid: '628111@s.whatsapp.net' })])

const makeService = () => {
	let resolveBulk
	const bulkGate = new Promise((resolve) => {
		resolveBulk = resolve
	})
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		query: async (queried) => {
			const tags = (queried.content ?? []).map((child) => child.tag)
			if (tags.includes('participating')) {
				return bulkGate
			}

			if (tags.includes('query')) {
				return iqResult([communityNode('New Subject')])
			}

			return iqResult([])
		}
	}
	const bus = new TypedBus()
	const subjects = []
	bus.on('groups.update', (payload) => {
		for (const group of payload.groups ?? []) {
			if (group.subject !== undefined) {
				subjects.push(group.subject)
			}
		}
	})
	bus.on('groups.upsert', (payload) => {
		for (const group of payload.groups ?? []) {
			if (group.subject !== undefined) {
				subjects.push(group.subject)
			}
		}
	})
	const svc = new CommunitiesService(port, bus)
	const landBulk = () => resolveBulk(iqResult([node('communities', {}, [communityNode('Old Subject')])]))
	return { svc, subjects, landBulk }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('fix1438: a subject mutator landing mid-bulk is not overwritten by the stale bulk record', async () => {
	const { svc, subjects, landBulk } = makeService()
	const bulk = svc.communityFetchAllParticipating()
	await tick()
	await svc.communityUpdateSubject(GID, 'New Subject')
	assert.deepEqual(subjects, ['New Subject'], 'the mutator published first')
	landBulk()
	const data = await bulk
	assert.deepEqual(subjects, ['New Subject'], 'the stale bulk record does not re-emit the old subject')
	assert.equal(data[GID], undefined, 'no fresh copy held, so the stale record is absent from the return')
	svc.dispose()
})

test('fix1438: with a prior single read held, the stale bulk return carries the fresh copy', async () => {
	const { svc, subjects, landBulk } = makeService()
	await svc.communityMetadata(GID)
	subjects.length = 0
	const bulk = svc.communityFetchAllParticipating()
	await tick()
	await svc.communityUpdateSubject(GID, 'New Subject')
	landBulk()
	const data = await bulk
	assert.equal(data[GID]?.subject, 'New Subject', 'the return carries the fresh copy, not the pre-mutation snapshot')
	assert.deepEqual(subjects, ['New Subject'], 'the old subject never re-emits')
	svc.dispose()
})

test('fix1438: a single read landing mid-bulk supersedes the bulk record', async () => {
	const { svc, subjects, landBulk } = makeService()
	const bulk = svc.communityFetchAllParticipating()
	await tick()
	const fresh = await svc.communityMetadata(GID)
	assert.equal(fresh.subject, 'New Subject')
	landBulk()
	const data = await bulk
	assert.equal(data[GID]?.subject, 'New Subject', 'the return carries the single read, not the older bulk snapshot')
	assert.ok(!subjects.slice(1).includes('Old Subject'), 'the bulk emit does not regress the host store')
	svc.dispose()
})

test('fix1438 control: a bulk with no mid-flight write returns and emits its record', async () => {
	const { svc, subjects, landBulk } = makeService()
	const bulk = svc.communityFetchAllParticipating()
	await tick()
	landBulk()
	const data = await bulk
	assert.equal(data[GID]?.subject, 'Old Subject')
	assert.deepEqual(subjects, ['Old Subject'])
	svc.dispose()
})
