// fix323-misc-bulk-eviction.test.mjs — batch 3.0.23 G2b item 25:
// HB-795 addendum 47 (bulk stale guard survives cache eviction).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

function makeBus() {
	const events = []
	return {
		events,
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
}

const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const groupNode = (id, subject) => ({
	tag: 'group',
	attrs: { id, subject },
	content: [{ tag: 'participant', attrs: { jid: '628111@s.whatsapp.net' } }]
})

test('HB-795 addendum 47: a bulk record staled by a fresher fetch stays stale after that entry is evicted', async () => {
	const A = '120363001@g.us'
	const B = '120363002@g.us'
	const C = '120363003@g.us'
	const D = '120363004@g.us'
	let releaseBulk
	const bulkGate = new Promise((resolve) => {
		releaseBulk = resolve
	})
	const subjects = new Map([
		[A, 'NEW-A'],
		[B, 'B'],
		[C, 'C']
	])
	const port = {
		async query(node) {
			const child = node.content?.[0]
			if (child?.tag === 'participating') {
				await bulkGate
				return iqResult([{ tag: 'groups', attrs: {}, content: [groupNode(A, 'OLD-A'), groupNode(D, 'D')] }])
			}

			const id = node.attrs?.to
			return iqResult([groupNode(id, subjects.get(id) ?? 'S')])
		},
		onNode() {
			return () => {}
		},
		sendNode() {},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
	const svc = new GroupsService(port, makeBus(), { metadataCacheSize: 2 })

	// The bulk query departs first; its snapshot predates every
	// single fetch below.
	const bulkPromise = svc.fetchAllParticipating()
	// A fresher single fetch lands for A, then B and C evict A
	// from the size-2 cache. The eviction used to delete A's
	// write sequence with the entry, so the bulk guard read
	// "no sequence" on both sides and let the stale record win.
	assert.equal((await svc.getGroupMetadata(A)).subject, 'NEW-A')
	await svc.getGroupMetadata(B)
	await svc.getGroupMetadata(C)

	releaseBulk()
	const bulk = await bulkPromise
	assert.equal(bulk[A], undefined, 'the stale bulk record for A is refused after eviction')
	assert.equal(bulk[D]?.subject, 'D', 'an unstaled bulk record still lands')
})

test('HB-795 addendum 47: an unstaled bulk record still overwrites nothing and lands whole', async () => {
	const A = '120363001@g.us'
	const port = {
		async query() {
			return iqResult([{ tag: 'groups', attrs: {}, content: [groupNode(A, 'BULK-A')] }])
		},
		onNode() {
			return () => {}
		},
		sendNode() {},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
	const svc = new GroupsService(port, makeBus(), { metadataCacheSize: 2 })
	const bulk = await svc.fetchAllParticipating()
	assert.equal(bulk[A]?.subject, 'BULK-A')
})
