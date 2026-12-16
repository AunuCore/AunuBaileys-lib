// Fix-All 3.0.1 (services batch) regression tests: HB-543, HB-544, HB-545.
//
// Each test pins one verified run-1453 finding; every one was proven to
// fail against the pre-fix code with an offline probe before the fix:
// - HB-543: host input lists were silently truncated at the wire cap
//   (deleteProduct 256, onWhatsApp 256, createGroup / participantsUpdate
//   1024) and the call resolved as if everything had been sent. The
//   tree's own pattern (favoritesPatch) is batching, so the list-shaped
//   methods now batch; createGroup cannot batch (one create stanza is
//   one group) and rejects oversize input with a structured error.
// - HB-544: one malformed product node (no <id>) killed the whole
//   getCatalog / getCollections via a bare .map(parseProductNode); the
//   per-item isolation pattern of fetchAllParticipating now applies.
// - HB-545: participantsUpdate fabricated { jid: '', status: '200' } in
//   its RETURN value for a response entry without a jid, despite the
//   file header promising never a fabricated '200'. Jid-less entries
//   are now dropped from the outcomes; the bus emit is untouched.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'

// ---- fake SessionPort ---------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const childrenOf = (built) => (Array.isArray(built?.content) ? built.content.filter((entry) => entry && typeof entry === 'object') : [])
const childOf = (built, tag) => childrenOf(built).find((entry) => entry.tag === tag)
const childrenNamed = (built, tag) => childrenOf(built).filter((entry) => entry.tag === tag)
const textOf = (built) => {
	if (typeof built?.content === 'string') {
		return built.content
	}

	if (built?.content instanceof Uint8Array) {
		return new TextDecoder().decode(built.content)
	}

	return undefined
}

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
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
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const groupResponse = () =>
	iqResult([
		node('group', { id: '12345@g.us', subject: 'Test Group', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
		])
	])

// ---- HB-543: deleteProduct batches past the 256 wire cap -----------------------

test('HB-543: deleteProduct sends all 300 ids in batches of at most 256 and sums the deleted counts', async () => {
	const port = new FakePort()
	const wireBatches = []
	port.responder = (queried) => {
		const deleteNode = childOf(queried, 'product_catalog_delete')
		const ids = childrenNamed(deleteNode, 'product').map((entry) => textOf(childOf(entry, 'id')))
		wireBatches.push(ids)
		return iqResult([node('product_catalog_delete', { deleted_count: String(ids.length) })])
	}
	const business = new BusinessService(port)
	const ids = Array.from({ length: 300 }, (_, i) => `p${i + 1}`)
	const result = await business.deleteProduct(ids)
	assert.deepEqual(
		wireBatches.map((batch) => batch.length),
		[256, 44],
		'the wire must see two batches, neither above the 256 cap'
	)
	assert.deepEqual(wireBatches.flat(), ids, 'every requested id must reach the wire, in order')
	assert.equal(result.deleted, 300, 'the returned count must cover every batch, not just the first')
})

test('HB-543 control: deleteProduct with 3 ids still sends a single stanza', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('product_catalog_delete', { deleted_count: '3' })])
	const business = new BusinessService(port)
	const result = await business.deleteProduct(['a', 'b', 'c'])
	assert.equal(port.queries.length, 1)
	assert.equal(result.deleted, 3)
})

// ---- HB-543: onWhatsApp batches past the 256 usync cap --------------------------

test('HB-543: onWhatsApp queries all 300 numbers in batches of at most 256 and merges the results', async () => {
	const port = new FakePort()
	const wireBatches = []
	port.responder = (queried) => {
		const usyncNode = childOf(queried, 'usync')
		const listNode = childOf(usyncNode, 'list')
		const users = childrenNamed(listNode, 'user')
		wireBatches.push(users.length)
		return iqResult([
			node('usync', {}, [
				node(
					'list',
					{},
					users.map((user) => {
						const phone = textOf(childOf(user, 'contact'))
						return node('user', { jid: `${phone.replace(/^\+/, '')}@s.whatsapp.net` }, [node('contact', { type: 'in' })])
					})
				)
			])
		])
	}
	const contacts = new ContactsService(port)
	const numbers = Array.from({ length: 300 }, (_, i) => `628${1000 + i}`)
	const results = await contacts.onWhatsApp(numbers)
	assert.deepEqual(wireBatches, [256, 44], 'the wire must see two usync batches, neither above the 256 cap')
	assert.equal(results.length, 300, 'results from every batch must be returned, not just the first 256')
	assert.equal(results[0].jid, '6281000@s.whatsapp.net')
	assert.equal(results[299].jid, '6281299@s.whatsapp.net')
	assert.ok(results.every((entry) => entry.exists))
})

// ---- HB-543: createGroup refuses oversize instead of truncating -----------------

test('HB-543: createGroup with 1025 participants rejects with a structured error and sends nothing', async () => {
	const port = new FakePort()
	port.responder = () => groupResponse()
	const groups = new GroupsService(port)
	const participants = Array.from({ length: 1025 }, (_, i) => `${2000 + i}@s.whatsapp.net`)
	await assert.rejects(
		() => groups.createGroup('Too Big', participants),
		(err) => err.code === 'service/invalid-request',
		'oversize create input must fail loudly, never truncate silently and resolve'
	)
	assert.equal(port.queries.length, 0, 'no stanza may go out for an oversize create')
})

test('HB-543 control: createGroup with exactly 1024 participants still sends one create stanza', async () => {
	const port = new FakePort()
	port.responder = () => groupResponse()
	const groups = new GroupsService(port)
	const participants = Array.from({ length: 1024 }, (_, i) => `${2000 + i}@s.whatsapp.net`)
	const meta = await groups.createGroup('At Cap', participants)
	assert.equal(port.queries.length, 1)
	const createNode = childOf(port.queries[0], 'create')
	assert.equal(childrenNamed(createNode, 'participant').length, 1024)
	assert.equal(meta.id, '12345@g.us')
})

// ---- HB-543: participantsUpdate batches past the 1024 cap ------------------------

test('HB-543: participantsUpdate sends all 1025 participants in batches of at most 1024 and merges outcomes', async () => {
	const port = new FakePort()
	const wireBatches = []
	port.responder = (queried) => {
		const actionNode = childOf(queried, 'add')
		const entries = childrenNamed(actionNode, 'participant')
		wireBatches.push(entries.length)
		return iqResult([node('add', {}, entries.map((entry) => node('participant', { jid: entry.attrs.jid })))])
	}
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	const participants = Array.from({ length: 1025 }, (_, i) => `${3000 + i}@s.whatsapp.net`)
	const outcomes = await groups.participantsUpdate('12345@g.us', participants, 'add')
	assert.deepEqual(wireBatches, [1024, 1], 'the wire must see two stanzas, neither above the 1024 cap')
	assert.equal(outcomes.length, 1025, 'outcomes from every batch must be returned')
	assert.equal(outcomes[1024].jid, '4024@s.whatsapp.net')
	assert.equal(events.length, 2, 'one emit per batch that reached the server, like favoritesPatch')
	assert.equal(events[0].participants.length, 1024)
	assert.deepEqual(events[1].participants, ['4024@s.whatsapp.net'])
})

// ---- HB-544: one malformed product node must not kill the whole read -------------

const goodProduct = (id, name) => node('product', {}, [node('id', {}, id), node('name', {}, name)])
const badProduct = () => node('product', {}, [node('name', {}, 'No Id Here')])

test('HB-544: getCatalog skips a product node without an id and returns the rest', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([node('product_catalog', {}, [goodProduct('p1', 'One'), badProduct(), goodProduct('p2', 'Two')])])
	const business = new BusinessService(port)
	const catalog = await business.getCatalog('628111@s.whatsapp.net')
	assert.deepEqual(
		catalog.products.map((product) => product.id),
		['p1', 'p2'],
		'the malformed node is skipped; the valid products around it survive'
	)
})

test('HB-544 control: getCatalog with only valid products returns all of them', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([node('product_catalog', {}, [goodProduct('p1', 'One'), goodProduct('p2', 'Two'), goodProduct('p3', 'Three')])])
	const business = new BusinessService(port)
	const catalog = await business.getCatalog('628111@s.whatsapp.net')
	assert.equal(catalog.products.length, 3)
})

test('HB-544: getCollections skips a malformed product inside a collection and returns the rest', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('collections', {}, [
				node('collection', {}, [node('id', {}, 'c1'), node('name', {}, 'Col'), goodProduct('p1', 'One'), badProduct(), goodProduct('p2', 'Two')])
			])
		])
	const business = new BusinessService(port)
	const { collections } = await business.getCollections('628111@s.whatsapp.net')
	assert.equal(collections.length, 1)
	assert.deepEqual(
		collections[0].products.map((product) => product.id),
		['p1', 'p2']
	)
})

// ---- HB-545: no fabricated '200' for jid-less outcome entries ----------------------

test('HB-545: participantsUpdate drops a jid-less response entry instead of fabricating status 200 for it', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('add', {}, [node('participant', { jid: '628111@s.whatsapp.net', error: '403' }), node('participant', {})])
		])
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	const outcomes = await groups.participantsUpdate('12345@g.us', ['628111@s.whatsapp.net', '628222@s.whatsapp.net'], 'add')
	// 3.0.21 (G_groups): a requested participant the server did not
	// name earns an explicit 'missing' outcome instead of vanishing
	// — still no fabricated '200', and the jid-less entry itself
	// contributes nothing.
	assert.deepEqual(
		outcomes,
		[
			{ jid: '628111@s.whatsapp.net', status: '403' },
			{ jid: '628222@s.whatsapp.net', status: 'missing' }
		],
		'no fabricated status 200 may appear in the return value'
	)
	// HB-852 add. 2 (3.0.10) supersedes this test's original emit
	// expectation ("server-rejected jids are carried"): the only
	// named participant here was rejected with 403, so nothing was
	// applied and no update event may be emitted at all.
	assert.deepEqual(events, [], 'a batch where the server applied nothing earns no update event (HB-852 add. 2)')
})
