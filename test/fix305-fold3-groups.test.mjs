// Fix batch 3.0.5, fold-in #3 — group metadata cache regressions.
// HB-793: the cache is keyed by the normalized @g.us id, so bare caller
//   ids must hit, coalesce and invalidate under the same key.
// HB-794: getGroupMetadata never returns the cached object itself —
//   host mutation of a returned metadata must not poison the cache.
// HB-795: a stale fetch resolving after a fresher one must not
//   overwrite the fresher cache entry.
// Fully offline, against a fake SessionPort.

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
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.identity = new IdentityMap()
		this.signal = undefined
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}
}

// The server answers with a BARE group id; parseGroupNode normalizes
// it to '12345@g.us'.
const groupResponse = (subject = 'Original') =>
	iqResult([
		node('group', { id: '12345', subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '2' }, [
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
			node('participant', { jid: '628222@s.whatsapp.net' })
		])
	])

// ---- HB-793 -------------------------------------------------------------------

test('HB-793: a bare group id hits the cache and invalidates the normalized entry', async () => {
	const port = new FakePort()
	port.responder = () => groupResponse()
	const groups = new GroupsService(port)

	const first = await groups.getGroupMetadata('12345')
	assert.equal(first.id, '12345@g.us')
	assert.equal(port.queries.length, 1)

	const second = await groups.getGroupMetadata('12345')
	assert.equal(second.subject, 'Original')
	assert.equal(port.queries.length, 1, 'the second bare fetch is served from the cache')

	const third = await groups.getGroupMetadata('12345@g.us')
	assert.equal(third.subject, 'Original')
	assert.equal(port.queries.length, 1, 'the bare and full forms share one cache entry')

	groups.invalidateGroupMetadata('12345')
	const fourth = await groups.getGroupMetadata('12345@g.us')
	assert.equal(fourth.subject, 'Original')
	assert.equal(port.queries.length, 2, 'invalidating by the bare id drops the normalized entry')
	groups.dispose()
})

test('HB-793: concurrent bare and full fetches coalesce onto one query', async () => {
	const port = new FakePort()
	const pending = []
	port.responder = () => new Promise((resolve) => pending.push(resolve))
	const groups = new GroupsService(port)

	const a = groups.getGroupMetadata('12345')
	const b = groups.getGroupMetadata('12345@g.us')
	await flush()
	assert.equal(port.queries.length, 1, 'both id forms coalesce onto a single in-flight query')
	for (const resolve of pending) {
		resolve(groupResponse())
	}

	const [metaA, metaB] = await Promise.all([a, b])
	assert.equal(metaA.id, '12345@g.us')
	assert.equal(metaB.id, '12345@g.us')
	groups.dispose()
})

// ---- HB-794 -------------------------------------------------------------------

test('HB-794: mutating a returned metadata does not poison the cache', async () => {
	const port = new FakePort()
	port.responder = () => groupResponse()
	const groups = new GroupsService(port)

	const first = await groups.getGroupMetadata('12345@g.us')
	first.subject = 'MUTATED'
	first.participants.push({ id: '628999@s.whatsapp.net' })
	first.participants[0].admin = 'MUTATED'

	const second = await groups.getGroupMetadata('12345@g.us')
	assert.equal(port.queries.length, 1, 'the second fetch is still served from the cache')
	assert.equal(second.subject, 'Original')
	assert.equal(second.participants.length, 2)
	assert.equal(second.participants[0].admin, 'superadmin')

	second.subject = 'MUTATED AGAIN'
	const third = await groups.getGroupMetadata('12345@g.us')
	assert.equal(third.subject, 'Original', 'a mutated cache-hit copy does not leak into later hits')
	groups.dispose()
})

test('HB-794: mutating a fresh fetch result does not poison the cache either', async () => {
	const port = new FakePort()
	port.responder = () => groupResponse()
	const groups = new GroupsService(port)

	const fresh = await groups.getGroupMetadata('12345@g.us', { fresh: true })
	fresh.subject = 'MUTATED'
	const cached = await groups.getGroupMetadata('12345@g.us')
	assert.equal(cached.subject, 'Original')
	groups.dispose()
})

// ---- HB-795 -------------------------------------------------------------------

test('HB-795: a slow stale fetch resolving after a fresh fetch does not overwrite the cache', async () => {
	const port = new FakePort()
	const pending = []
	port.responder = () => new Promise((resolve) => pending.push(resolve))
	const groups = new GroupsService(port)

	const slow = groups.getGroupMetadata('12345@g.us')
	const fresh = groups.getGroupMetadata('12345@g.us', { fresh: true })
	await flush()
	assert.equal(port.queries.length, 2)

	// The fresh fetch resolves first with NEW data and wins the cache.
	pending[1](groupResponse('NEW'))
	const freshMeta = await fresh
	assert.equal(freshMeta.subject, 'NEW')

	// The slow fetch resolves later with OLD data; its own caller still
	// receives it, but the cache must keep the fresher entry.
	pending[0](groupResponse('OLD'))
	const slowMeta = await slow
	assert.equal(slowMeta.subject, 'OLD')

	const cached = await groups.getGroupMetadata('12345@g.us')
	assert.equal(port.queries.length, 2, 'the next fetch is served from the cache')
	assert.equal(cached.subject, 'NEW', 'the stale late resolver did not overwrite the fresher entry')
	groups.dispose()
})
