// fix325-coord5-services.test.mjs — batch 3.0.25 COORD5 items
// 313 (HB-631 add. 12), 314 (HB-1069 add. 1), 315 (HB-1069
// add. 2), 316 (HB-795 add. 59). Trials fail without the
// fixes; controls pin the healthy paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { TcTokenManager } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await settle(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const deferred = () => {
	let resolve
	let reject
	const promise = new Promise((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

// ---- item 313: communities dispose/restart epoch -------------------------------------------

const communityResult = (id, subject) =>
	node('iq', { type: 'result' }, [
		node('community', { id, subject }, [node('participant', { jid: '628111@s.whatsapp.net' }), node('parent', {})])
	])

const makeCommunities = (query) => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.upsert', (event) => events.push(['groups.upsert', event]))
	bus.on('group-participants.update', (event) => events.push(['group-participants.update', event]))
	bus.on('groups.update', (event) => events.push(['groups.update', event]))
	const service = new CommunitiesService({ query }, bus)
	service.start()
	return { service, events }
}

test('item 313: a pre-dispose community query publishes nothing into the restarted lifecycle', async () => {
	const gate = deferred()
	let calls = 0
	const { service, events } = makeCommunities(async () => {
		calls += 1
		if (calls === 1) {
			await gate.promise
		}

		return communityResult('120363001@g.us', 'PreDispose')
	})
	const pending = service.communityMetadata('120363001@g.us')
	await waitFor(() => calls === 1, 'query departed')
	service.dispose()
	service.start()
	gate.resolve()
	const metadata = await pending
	assert.equal(metadata.subject, 'PreDispose', 'the caller still receives its result')
	await settle(20)
	assert.deepEqual(events, [], 'no upsert or invalidation crosses the dispose boundary')
	service.dispose()
})

test('item 313 control: without a restart the same query publishes', async () => {
	const { service, events } = makeCommunities(async () => communityResult('120363001@g.us', 'Live'))
	const metadata = await service.communityMetadata('120363001@g.us')
	assert.equal(metadata.subject, 'Live')
	assert.ok(events.some(([name]) => name === 'groups.upsert'), `events ${JSON.stringify(events)}`)
	service.dispose()
})

test('item 313 control: a query resolving while still disposed publishes nothing', async () => {
	const gate = deferred()
	let calls = 0
	const { service, events } = makeCommunities(async () => {
		calls += 1
		await gate.promise
		return communityResult('120363001@g.us', 'Disposed')
	})
	const pending = service.communityMetadata('120363001@g.us')
	await waitFor(() => calls === 1, 'query departed')
	service.dispose()
	gate.resolve()
	await pending
	await settle(20)
	assert.deepEqual(events, [])
})

// ---- item 316: groups in-flight bound --------------------------------------------------------

const groupResult = (id) =>
	node('iq', { type: 'result' }, [
		node('group', { id, subject: 'G', creator: '628111@s.whatsapp.net', creation: '1700000000' }, [
			node('participant', { jid: '628111@s.whatsapp.net', type: 'admin' })
		])
	])

test('item 316: distinct-id metadata fetches are bounded', async () => {
	const gate = deferred()
	let departed = 0
	const service = new GroupsService(
		{
			query: async (stanza) => {
				departed += 1
				await gate.promise
				return groupResult(stanza.attrs.to)
			}
		},
		undefined,
		{ metadataCacheSize: 8 }
	)
	service.start()
	const attempts = []
	for (let i = 0; i < 200; i++) {
		attempts.push(
			service.getGroupMetadata(`120363${String(i).padStart(3, '0')}@g.us`).then(
				() => 'ok',
				(err) => err?.code ?? 'raw'
			)
		)
	}

	await settle(50)
	assert.ok(departed <= 64, `at most the written in-flight cap departed, got ${departed}`)
	gate.resolve()
	const outcomes = await Promise.all(attempts)
	assert.ok(outcomes.some((outcome) => outcome === 'ok'), 'the admitted fetches complete')
	assert.ok(
		outcomes.some((outcome) => outcome === 'service/invalid-request'),
		`over-cap distinct ids refuse structurally, got ${JSON.stringify([...new Set(outcomes)])}`
	)
	service.dispose()
})

test('item 316 control: same-id calls still coalesce into one query', async () => {
	let departed = 0
	const service = new GroupsService({
		query: async (stanza) => {
			departed += 1
			await settle(10)
			return groupResult(stanza.attrs.to)
		}
	})
	service.start()
	const results = await Promise.all(Array.from({ length: 20 }, () => service.getGroupMetadata('120363001@g.us')))
	assert.equal(departed, 1)
	assert.ok(results.every((metadata) => metadata.id === '120363001@g.us'))
	service.dispose()
})

// ---- items 314/315: tc-token -------------------------------------------------------------------

const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER_A = '628111@s.whatsapp.net'
const PEER_B = '628222@s.whatsapp.net'

class SlowStore {
	constructor() {
		this.entries = new Map()
	}

	async get(key) {
		await settle(2)
		return this.entries.get(key)
	}

	async set(key, value) {
		await settle(2)
		this.entries.set(key, value)
	}
}

const issuanceResult = (t, byte = 1) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t), jid: '628999@s.whatsapp.net' }, new Uint8Array([byte]))])])

test('item 314: a far-future tc-token timestamp is not stored and issuance stays due', async () => {
	const store = new SlowStore()
	let queries = 0
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		query: async () => {
			queries += 1
			return issuanceResult(4_102_444_800)
		}
	})
	const stored = await manager.storeTcTokenFromResult(issuanceResult(4_102_444_800), PEER_A)
	assert.equal(stored, false, 'a year-2100 timestamp is refused at the store boundary')
	assert.equal(await manager.readTcToken(PEER_A), undefined)
	const issued = await manager.issueTcTokenIfNeeded(PEER_A)
	assert.equal(queries, 1, 'issuance still runs instead of being suppressed forever')
	assert.equal(issued, false, 'the far-future answer itself stores nothing')
})

test('item 314: a stored far-future token reads as expired and issuance is due', async () => {
	const store = new SlowStore()
	store.entries.set(
		`tctoken:${PEER_A}`,
		JSON.stringify({ token: Buffer.from([9]).toString('base64'), timestamp: 4_102_444_800, senderTimestamp: 4_102_444_800 })
	)
	let queries = 0
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		query: async () => {
			queries += 1
			return issuanceResult(NOW_S)
		}
	})
	assert.equal(await manager.readTcToken(PEER_A), undefined, 'a far-future token never attaches')
	assert.equal(await manager.buildTcTokenNode(PEER_A), undefined)
	assert.equal(await manager.issueTcTokenIfNeeded(PEER_A), true, 'issuance is due again')
	assert.equal(queries, 1)
	const entry = await manager.readTcToken(PEER_A)
	assert.equal(entry.timestamp, NOW_S)
})

test('item 314 control: a current token stores, reads and is not due', async () => {
	const store = new SlowStore()
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => issuanceResult(NOW_S) })
	assert.equal(await manager.issueTcTokenIfNeeded(PEER_A), true)
	assert.equal((await manager.readTcToken(PEER_A)).timestamp, NOW_S)
	assert.equal(await manager.issueTcTokenIfNeeded(PEER_A), false)
})

test('item 315: concurrent stores for different peers both land in the index', async () => {
	const store = new SlowStore()
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => issuanceResult(NOW_S) })
	const [a, b] = await Promise.all([
		manager.storeTcTokenFromResult(issuanceResult(NOW_S, 1), PEER_A),
		manager.storeTcTokenFromResult(issuanceResult(NOW_S, 2), PEER_B)
	])
	assert.equal(a, true)
	assert.equal(b, true)
	const index = JSON.parse(store.entries.get('tctoken:__index'))
	assert.deepEqual([...index].sort(), [PEER_A, PEER_B].sort(), 'no index entry is lost to the race')
	assert.ok(await manager.readTcToken(PEER_A))
	assert.ok(await manager.readTcToken(PEER_B))
})

test('item 315: a concurrent older store never overwrites a newer token', async () => {
	const store = new SlowStore()
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => issuanceResult(NOW_S) })
	const [newer, older] = await Promise.all([
		manager.storeTcTokenFromResult(issuanceResult(NOW_S + 100, 2), PEER_A),
		manager.storeTcTokenFromResult(issuanceResult(NOW_S, 1), PEER_A)
	])
	assert.equal(newer, true)
	const entry = await manager.readTcToken(PEER_A)
	assert.equal(entry.timestamp, NOW_S + 100, 'the newer token wins under concurrency')
	assert.deepEqual([...entry.token], [2])
	assert.equal(typeof older, 'boolean')
})
