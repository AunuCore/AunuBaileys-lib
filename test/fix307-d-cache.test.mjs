// fix307-d-cache.test.mjs — Batch D regression tests for the
// group metadata cache (src/services/groups.ts).
//
// HB-795 add. 1: fetchAllParticipating deleted the single-fetch
// ticket of every group it returned, under a comment claiming
// the bulk result is newer than any in-flight single fetch.
// That claim is false for a single fetch that started AFTER the
// bulk query was sent: when the bulk result landed first and the
// (fresher) single fetch resolved afterwards, its cache write
// was skipped because its ticket was gone, so the cache kept
// the bulk's older data while the single caller had seen the
// newer data. The bulk pass now snapshots the tickets as its
// query is sent and only retires a ticket that was already in
// that snapshot (and is still the current one).
//
// The interleaves are driven with deferred port answers, so the
// resolution order is exact. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

const GID = '12345@g.us'

const groupNode = (subject) =>
	node('group', { id: '12345', subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
	])

const deferred = () => {
	let resolve
	const promise = new Promise((settle) => {
		resolve = settle
	})
	return { promise, resolve }
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

class DeferredPort {
	constructor() {
		this.queries = []
		this.identity = new IdentityMap()
		this.signal = undefined
		this.bulk = deferred()
		this.single = deferred()
	}

	sendNode() {}

	query(queriedNode) {
		this.queries.push(queriedNode)
		const child = queriedNode.content?.[0]
		return child?.tag === 'participating' ? this.bulk.promise : this.single.promise
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}
}

test('HB-795 add. 1: a single fetch started after the bulk query keeps its cache write when it resolves last', async () => {
	const port = new DeferredPort()
	const groups = new GroupsService(port)
	const bulkPromise = groups.fetchAllParticipating()
	const singlePromise = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(port.queries.length, 2, 'both queries are in flight')

	// The bulk result (older server state) lands first.
	port.bulk.resolve(iqResult([node('groups', {}, [groupNode('OLD')])]))
	const bulk = await bulkPromise
	assert.equal(bulk[GID].subject, 'OLD')

	// The single fetch — started after the bulk query was sent —
	// resolves with newer data and must still write the cache.
	port.single.resolve(iqResult([groupNode('NEW')]))
	const single = await singlePromise
	assert.equal(single.subject, 'NEW')

	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'NEW', 'the cache holds the fresher single-fetch data, not the bulk data')
	assert.equal(port.queries.length, 2, 'the cached read sent no further query')
	groups.dispose()
})

test('HB-795 control: a single fetch started before the bulk query still loses the cache to the bulk result', async () => {
	const port = new DeferredPort()
	const groups = new GroupsService(port)
	const singlePromise = groups.getGroupMetadata(GID)
	const bulkPromise = groups.fetchAllParticipating()
	await flush()
	assert.equal(port.queries.length, 2, 'both queries are in flight')

	port.bulk.resolve(iqResult([node('groups', {}, [groupNode('BULK')])]))
	const bulk = await bulkPromise
	assert.equal(bulk[GID].subject, 'BULK')

	// The pre-bulk fetch resolves afterwards: its caller still
	// receives its own result, but the bulk data (newer than that
	// fetch) keeps the cache — the original HB-795 behaviour.
	port.single.resolve(iqResult([groupNode('SINGLE')]))
	const single = await singlePromise
	assert.equal(single.subject, 'SINGLE')

	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'BULK')
	assert.equal(port.queries.length, 2, 'the cached read sent no further query')
	groups.dispose()
})

test('HB-795 add. 1 control: a plain bulk fetch still populates the cache', async () => {
	const port = new DeferredPort()
	const groups = new GroupsService(port)
	const bulkPromise = groups.fetchAllParticipating()
	await flush()
	port.bulk.resolve(iqResult([node('groups', {}, [groupNode('BULK')])]))
	const bulk = await bulkPromise
	assert.equal(bulk[GID].subject, 'BULK')

	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'BULK')
	assert.equal(port.queries.length, 1, 'the cached read sent no further query')
	groups.dispose()
})
