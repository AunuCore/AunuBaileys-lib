// fix330-fix1464 — HB-795 addendum 99 (batch 3.0.30 item 97):
// at metadataCacheSize 0 the cache writer returned before
// moving the per-key write sequence, so no write left the
// freshness trace the bulk guard consults — an older bulk
// landing after a newer bulk or single fetch won the
// return and the emit. The sequence now moves at size 0;
// only storage is skipped.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const groupNode = (subject) => node('group', { id: '111@g.us', subject }, [node('participant', { jid: '628111@s.whatsapp.net' })])
const K = '111@g.us'

const makeService = (options) => {
	const gates = []
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (queried) => {
			if (queried.content?.[0]?.tag === 'participating') {
				return new Promise((resolve) => gates.push(resolve))
			}

			return iqResult([groupNode('New')])
		}
	}
	const bus = new TypedBus()
	const subjects = []
	bus.on('groups.update', (payload) => {
		for (const group of payload.groups ?? []) {
			subjects.push(group.subject)
		}
	})
	const svc = new GroupsService(port, bus, options)
	const landBulk = (index, subject) => gates[index](iqResult([node('groups', {}, [groupNode(subject)])]))
	return { svc, subjects, landBulk }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('fix1464: at cache size 0 a single fetch landing first stales the older bulk', async () => {
	const { svc, subjects, landBulk } = makeService({ metadataCacheSize: 0 })
	const bulk = svc.fetchAllParticipating()
	await tick()
	const single = await svc.getGroupMetadata(K)
	assert.equal(single.subject, 'New')
	landBulk(0, 'Old')
	const data = await bulk
	assert.equal(data[K], undefined, 'the older bulk record does not win the return at size 0')
	assert.ok(!subjects.includes('Old'), 'the older bulk record does not emit after the newer write')
	svc.dispose()
})

test('fix1464: at cache size 0 a newer bulk landing first stales the older bulk', async () => {
	const { svc, subjects, landBulk } = makeService({ metadataCacheSize: 0 })
	const older = svc.fetchAllParticipating()
	await tick()
	const newer = svc.fetchAllParticipating()
	await tick()
	landBulk(1, 'New')
	const newerData = await newer
	assert.equal(newerData[K]?.subject, 'New')
	landBulk(0, 'Old')
	const olderData = await older
	assert.equal(olderData[K], undefined, 'the older bulk does not win the return')
	assert.deepEqual(subjects, ['New'], 'the old subject never emits after the new one')
	svc.dispose()
})

test('fix1464 control: with the cache enabled the stale bulk return carries the fresh copy', async () => {
	const { svc, subjects, landBulk } = makeService(undefined)
	const bulk = svc.fetchAllParticipating()
	await tick()
	await svc.getGroupMetadata(K)
	landBulk(0, 'Old')
	const data = await bulk
	assert.equal(data[K]?.subject, 'New', 'the cached fresh copy answers, as before')
	assert.ok(!subjects.includes('Old'))
	svc.dispose()
})

test('fix1464 control: at cache size 0 an uncontested bulk still returns and emits', async () => {
	const { svc, subjects, landBulk } = makeService({ metadataCacheSize: 0 })
	const bulk = svc.fetchAllParticipating()
	await tick()
	landBulk(0, 'Old')
	const data = await bulk
	assert.equal(data[K]?.subject, 'Old')
	assert.deepEqual(subjects, ['Old'])
	svc.dispose()
})
