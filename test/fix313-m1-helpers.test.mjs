// fix313-m1-helpers.test.mjs — ergonomic helper layer (fix313 M1)
// for the groups/chats/contacts/presence/business/payment/
// username/usync-protocols group:
// - ContactsService.deleteSidelistEntry composes the recorded
//   sidelist query element + delete user element over USync (the
//   builder existed with no service method riding it).
// - BusinessService.getAllCatalogProducts walks getCatalog's
//   cursor chain with a bounded page count and a repeating-cursor
//   stop, reporting truncation honestly.
// - ChatsService.muteChatFor takes a relative duration and does
//   the end-timestamp arithmetic itself, with bounded inputs.
// - buildEqualSplitPayment computes exact thousandths shares that
//   always sum to the total, delegating all other validation to
//   buildSplitPayment.
//
// Fully offline, against a fake SessionPort / stub patcher /
// plain inputs.
import assert from 'node:assert/strict'
import test from 'node:test'

import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { buildEqualSplitPayment, money } from '../dist/esm/services/payment.js'

const textEncoder = new TextEncoder()
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const textNode = (tag, value) => node(tag, {}, textEncoder.encode(value))
const iqResult = (content) => node('iq', { type: 'result' }, content)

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

	get appState() {
		return undefined
	}
}

// ---- ContactsService.deleteSidelistEntry ------------------------------------

const usyncListResult = () =>
	iqResult([node('usync', {}, [node('list', {}, [node('user', { jid: '628222@s.whatsapp.net' }, [])])])])

test('deleteSidelistEntry: refuses a bad jid before any query', async () => {
	const port = new FakePort()
	port.responder = () => usyncListResult()
	const contacts = new ContactsService(port)
	await assert.rejects(() => contacts.deleteSidelistEntry(''), (err) => err.code === 'service/invalid-request')
	await assert.rejects(() => contacts.deleteSidelistEntry(42), (err) => err.code === 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

test('deleteSidelistEntry: sends the recorded sidelist delete user element over usync', async () => {
	const port = new FakePort()
	port.responder = () => usyncListResult()
	const contacts = new ContactsService(port)
	await contacts.deleteSidelistEntry('628222@s.whatsapp.net')
	assert.equal(port.queries.length, 1)
	const usyncNode = port.queries[0].content[0]
	assert.equal(usyncNode.tag, 'usync')
	const queryElement = usyncNode.content[0].content[0]
	assert.equal(queryElement.tag, 'sidelist')
	assert.equal(queryElement.attrs.addressing_mode, 'lid')
	const user = usyncNode.content[1].content[0]
	assert.equal(user.tag, 'user')
	assert.equal(user.attrs.jid, '628222@s.whatsapp.net')
	assert.equal(user.content[0].tag, 'sidelist')
	assert.equal(user.content[0].attrs.type, 'delete')
})

// ---- BusinessService.getAllCatalogProducts ------------------------------------

const catalogPage = (ids, nextCursor) =>
	iqResult([
		node('product_catalog', {}, [
			...ids.map((id) => node('product', {}, [textNode('id', id)])),
			...(nextCursor !== undefined ? [node('paging', {}, [textNode('after', nextCursor)])] : [])
		])
	])

test('getAllCatalogProducts: walks the cursor chain and merges pages', async () => {
	const port = new FakePort()
	// Batch 3.0.25 amendment (HB-1072, item 100): getCatalog
	// now answers through the recorded Mex read first and
	// only falls back to the iq read when Mex does not
	// answer. This walk judges the iq fallback chain, so
	// the Mex query is refused and the iq pages answer.
	let call = 0
	port.responder = (queriedNode) => {
		if (queriedNode.attrs.xmlns === 'w:mex') {
			throw new Error('mex surface unavailable')
		}

		call += 1
		return call === 1 ? catalogPage(['p1'], 'c2') : catalogPage(['p2'], undefined)
	}
	const business = new BusinessService(port)
	const out = await business.getAllCatalogProducts('628333@s.whatsapp.net')
	assert.deepEqual(
		out.products.map((p) => p.id),
		['p1', 'p2']
	)
	assert.equal(out.pagesFetched, 2)
	assert.equal(out.truncated, false)
	// The second iq query carried the first page's cursor.
	const iqQueries = port.queries.filter((queriedNode) => queriedNode.attrs.xmlns === 'w:biz:catalog')
	assert.equal(iqQueries.length, 2)
	const params = iqQueries[1].content[0].content
	const after = params.find((entry) => entry.tag === 'after')
	assert.equal(new TextDecoder().decode(after.content), 'c2')
})

test('getAllCatalogProducts: stops at maxPages and at a repeating cursor, reporting truncation', async () => {
	const port = new FakePort()
	let call = 0
	port.responder = () => {
		call += 1
		return catalogPage([`p${call}`], `c${call + 1}`)
	}
	const business = new BusinessService(port)
	const bounded = await business.getAllCatalogProducts('628333@s.whatsapp.net', { maxPages: 2 })
	assert.equal(bounded.pagesFetched, 2)
	assert.equal(bounded.truncated, true)

	const port2 = new FakePort()
	port2.responder = () => catalogPage(['px'], 'same')
	const business2 = new BusinessService(port2)
	const repeated = await business2.getAllCatalogProducts('628333@s.whatsapp.net')
	assert.equal(repeated.pagesFetched, 2)
	assert.equal(repeated.truncated, true)
})

test('getAllCatalogProducts: a bad jid is refused by the underlying getCatalog guard', async () => {
	const port = new FakePort()
	port.responder = () => catalogPage([], undefined)
	const business = new BusinessService(port)
	await assert.rejects(() => business.getAllCatalogProducts(''), (err) => err.code === 'service/invalid-request')
	assert.equal(port.queries.length, 0)
})

// ---- ChatsService.muteChatFor ---------------------------------------------------

test('muteChatFor: refuses non-positive, fractional, oversize and wrong-typed durations', async () => {
	const specs = []
	const chats = new ChatsService(new FakePort(), undefined, { applyPatch: async (spec) => { specs.push(spec) } }) // fix1994: void ack; push() number is a refused primitive ack
	for (const bad of [0, -5, 1.5, Number.NaN, 31_622_401, '3600', null]) {
		await assert.rejects(() => chats.muteChatFor('628222@s.whatsapp.net', bad, 1_700_000_000), (err) => err.code === 'service/invalid-request')
	}

	await assert.rejects(() => chats.muteChatFor('628222@s.whatsapp.net', 60, -1), (err) => err.code === 'service/invalid-request')
	assert.equal(specs.length, 0)
})

test('muteChatFor: composes muteChat with end = now + duration', async () => {
	const specs = []
	const chats = new ChatsService(new FakePort(), undefined, { applyPatch: async (spec) => { specs.push(spec) } }) // fix1994: void ack; push() number is a refused primitive ack
	await chats.muteChatFor('628222@s.whatsapp.net', 3600, 1_700_000_000)
	assert.equal(specs.length, 1)
	assert.deepEqual(specs[0].index, ['mute', '628222@s.whatsapp.net'])
	const fields = readProtoFields(specs[0].actionInner)
	assert.equal(fields.find((f) => f.field === 1)?.varint, 1n)
	assert.equal(fields.find((f) => f.field === 2)?.varint, 1_700_003_600n)
})

// ---- buildEqualSplitPayment -------------------------------------------------------

test('buildEqualSplitPayment: shares are exact and sum to the total, remainder first', () => {
	const { payload } = buildEqualSplitPayment({
		requestId: 'req-1',
		total: money(100, 'IDR'),
		participants: ['a@s.whatsapp.net', 'b@s.whatsapp.net', 'c@s.whatsapp.net']
	})
	// 100000 thousandths over 3: 33334 + 33333 + 33333.
	assert.deepEqual(
		payload.participants.map((entry) => entry.amount.amount1000),
		[33334, 33333, 33333]
	)
	assert.equal(
		payload.participants.reduce((sum, entry) => sum + entry.amount.amount1000, 0),
		payload.total.amount1000
	)
})

test('buildEqualSplitPayment: refuses empty/non-array participants and a total too small to share', () => {
	assert.throws(
		() => buildEqualSplitPayment({ requestId: 'r', total: money(10, 'IDR'), participants: [] }),
		(err) => err.code === 'payment/invalid-split-payment'
	)
	assert.throws(
		() => buildEqualSplitPayment({ requestId: 'r', total: money(10, 'IDR'), participants: 'a@s.whatsapp.net' }),
		(err) => err.code === 'payment/invalid-split-payment'
	)
	// 2 thousandths over 3 participants leaves a zero share, which
	// buildSplitPayment's positive-share guard refuses.
	assert.throws(
		() => buildEqualSplitPayment({ requestId: 'r', total: { currencyCode: 'IDR', amount1000: 2 }, participants: ['a', 'b', 'c'] }),
		(err) => err.code === 'payment/invalid-split-payment'
	)
	// Duplicate participants are refused by the shared builder.
	assert.throws(
		() => buildEqualSplitPayment({ requestId: 'r', total: money(10, 'IDR'), participants: ['a', 'a'] }),
		(err) => err.code === 'payment/invalid-split-payment'
	)
})
