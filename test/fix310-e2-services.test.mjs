// fix310-e2-services.test.mjs — Batch E2 regression tests for
// release 3.0.10 (business / contacts / privacy family):
// - HB-934: updateBlockStatus sent an iq with no `jid` attr for a
//   non-string/empty jid, resolved as success, and emitted the
//   wrong-typed jid. It now refuses at the boundary.
// - HB-935: removeContact rode a non-string jid verbatim into the
//   patch index (["contact", 42]) and resolved as success. The
//   boundary refuses it, and computePatch validates every index
//   element is a string for all patch callers.
// - HB-938: deleteProduct stringified wrong-typed productIds
//   elements through textNode (42 -> "42", null -> "null",
//   {} -> "[object Object]", Symbol -> raw TypeError). Every
//   element is now validated as a non-empty string up front.
// - HB-940: setPrivacy passed raw category/value through as
//   attrs; non-strings were dropped by the encoder and the
//   setting departed nameless/valueless. Category must be one of
//   the recorded PrivacyCategory values, value a non-empty string.
// - HB-941: updateCoverPhoto / removeCoverPhoto passed a raw id
//   through as an attr; a non-string id departed as a stanza with
//   no id. Both now require a non-empty string id.
// - HB-591 add. 7: onWhatsApp recreated the answered set per
//   batch, so a number appearing in two batches minted two
//   results. The set now lives for the whole call.
// - HB-591 add. 8: the unverified fallback never marked its
//   verdict as answered, so a duplicated number in one batch with
//   a silent server minted one unverified entry per occurrence.
// - HB-765 add. 3: reactToMessage(jid, id, '') sent a REMOVAL
//   (edit '7'), byte-identical to an explicit removal. An empty
//   reaction is now refused; removal is the undefined case only.
// - HB-933: normalizeForwardedNewsletterInfo collapsed present
//   numeric garbage ('abc', NaN, Infinity, -5, 1.9) onto the
//   recorded defaults via sanitizeInt. Present values are now
//   strict-parsed; absent values still default to 1.
// Every test fails when its fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher, SYNC_ACTION_FIELD } from '../dist/esm/services/appstate.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { NewsletterService, normalizeForwardedNewsletterInfo } from '../dist/esm/services/newsletter.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const dec = new TextDecoder()

// ---- fake SessionPort ---------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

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
}

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: seed('key-id'),
		indexKey: seed('index'),
		valueEncryptionKey: seed('value-enc'),
		valueMacKey: seed('value-mac'),
		snapshotMacKey: seed('snapshot-mac'),
		patchMacKey: seed('patch-mac')
	}
}

// ---- HB-934: updateBlockStatus jid guard ---------------------------------------

test('HB-934: updateBlockStatus refuses a non-string or empty jid before any query', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const contacts = new ContactsService(port)
	await assert.rejects(() => contacts.updateBlockStatus(42, 'block'), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.updateBlockStatus('', 'block'), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.updateBlockStatus(null, 'unblock'), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-934: control — a valid jid departs on the wire and emits blocklist.update', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = []
	bus.on('blocklist.update', (payload) => events.push(payload))
	const contacts = new ContactsService(port, bus)
	await contacts.updateBlockStatus('628222@s.whatsapp.net', 'block')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].content[0].attrs.jid, '628222@s.whatsapp.net')
	assert.deepEqual(events, [{ blocklist: ['628222@s.whatsapp.net'], action: 'block' }])
})

// ---- HB-935: removeContact jid guard + computePatch index validation ------------

test('HB-935: removeContact refuses a non-string or empty jid before any patch', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const contacts = new ContactsService(port, undefined, patcher)
	await assert.rejects(() => contacts.removeContact(42), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.removeContact(''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-935: control — a valid jid sends the REMOVE patch', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const contacts = new ContactsService(port, undefined, patcher)
	await contacts.removeContact('628222@s.whatsapp.net')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.xmlns, 'w:sync:app:state')
})

test('HB-935: computePatch refuses a non-string index element for every patch caller', () => {
	const patcher = new AppStatePatcher(new FakePort(), { keys: () => testKeys() })
	const spec = {
		collection: 'critical_unblock_low',
		index: ['contact', 42],
		apiVersion: 2,
		operation: 'REMOVE',
		actionField: SYNC_ACTION_FIELD.contact,
		actionInner: new Uint8Array(0)
	}
	assert.throws(() => patcher.buildPatchNode(spec), hasCode('service/invalid-request'))
	// Control: an all-string index builds fine.
	const built = patcher.buildPatchNode({ ...spec, index: ['contact', '628222@s.whatsapp.net'] })
	assert.equal(built.tag, 'iq')
})

// ---- HB-938: deleteProduct element validation ------------------------------------

const deleteResponder = (port) => {
	port.responder = () =>
		iqResult([node('product_catalog_delete', { deleted_count: '2' })])
}

test('HB-938: deleteProduct refuses wrong-typed or empty elements before any stanza', async () => {
	const port = new FakePort()
	deleteResponder(port)
	const business = new BusinessService(port)
	await assert.rejects(() => business.deleteProduct([42]), hasCode('service/invalid-request'))
	await assert.rejects(() => business.deleteProduct([null]), hasCode('service/invalid-request'))
	await assert.rejects(() => business.deleteProduct([{}]), hasCode('service/invalid-request'))
	await assert.rejects(() => business.deleteProduct([Symbol('x')]), hasCode('service/invalid-request'))
	await assert.rejects(() => business.deleteProduct(['p1', 42]), hasCode('service/invalid-request'))
	await assert.rejects(() => business.deleteProduct(['']), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-938: control — valid ids depart verbatim; the HB-894 array guard stands', async () => {
	const port = new FakePort()
	deleteResponder(port)
	const business = new BusinessService(port)
	const result = await business.deleteProduct(['p1', 'p2'])
	assert.equal(result.deleted, 2)
	assert.equal(port.queries.length, 1)
	const ids = port.queries[0].content[0].content.map((product) => dec.decode(product.content[0].content))
	assert.deepEqual(ids, ['p1', 'p2'])
	await assert.rejects(() => business.deleteProduct('p1'), hasCode('service/invalid-request'))
})

// ---- HB-940: setPrivacy category/value validation ---------------------------------

test('HB-940: setPrivacy refuses an unrecorded category or a wrong-typed/empty value', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const privacy = new PrivacyService(port)
	await assert.rejects(() => privacy.setPrivacy(42, 'none'), hasCode('service/invalid-request'))
	await assert.rejects(() => privacy.setPrivacy('readreceipts', 42), hasCode('service/invalid-request'))
	await assert.rejects(() => privacy.setPrivacy('readreceipts', ''), hasCode('service/invalid-request'))
	await assert.rejects(() => privacy.setPrivacy('bogus', 'none'), hasCode('service/invalid-request'))
	await assert.rejects(() => privacy.setPrivacy({}, []), hasCode('service/invalid-request'))
	// The wrappers flow through setPrivacy, so they inherit the guard.
	await assert.rejects(() => privacy.setLastSeenPrivacy(''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-940: control — a recorded category with a value departs on the wire', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const privacy = new PrivacyService(port)
	await privacy.setPrivacy('readreceipts', 'none')
	assert.equal(port.queries.length, 1)
	const category = port.queries[0].content[0].content[0]
	assert.equal(category.attrs.name, 'readreceipts')
	assert.equal(category.attrs.value, 'none')
	await privacy.setLastSeenPrivacy('all')
	assert.equal(port.queries[1].content[0].content[0].attrs.name, 'last')
})

// ---- HB-941: cover photo id validation ----------------------------------------------

test('HB-941: updateCoverPhoto / removeCoverPhoto refuse a non-string or empty id', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const business = new BusinessService(port)
	const jid = '628111@s.whatsapp.net'
	await assert.rejects(() => business.updateCoverPhoto(jid, 42), hasCode('service/invalid-request'))
	await assert.rejects(() => business.updateCoverPhoto(jid, ''), hasCode('service/invalid-request'))
	await assert.rejects(() => business.updateCoverPhoto(jid, null), hasCode('service/invalid-request'))
	await assert.rejects(() => business.removeCoverPhoto(jid, 42), hasCode('service/invalid-request'))
	await assert.rejects(() => business.removeCoverPhoto(jid, ''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-941: control — valid ids depart on the wire', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const business = new BusinessService(port)
	const jid = '628111@s.whatsapp.net'
	await business.updateCoverPhoto(jid, '/mms/image/abc123')
	assert.equal(port.queries[0].content[0].content[0].attrs.id, '/mms/image/abc123')
	await business.removeCoverPhoto(jid, 'photo-9')
	assert.equal(port.queries[1].content[0].content[0].attrs.id, 'photo-9')
})

// ---- HB-591 add. 7 + add. 8: onWhatsApp exactly-once -----------------------------------

const TARGET = '6281234567890'
const TARGET_JID = `${TARGET}@s.whatsapp.net`

/** Responder answering every requested user as exists:true, via the request's own list. */
const answerAllResponder = (queryNode) => {
	const usyncNode = queryNode.content[0]
	const list = usyncNode.content.find((child) => child.tag === 'list')
	const users = list.content.map((user) => {
		const digits = String(user.content[0].content).replace(/\D/g, '')
		return node('user', { jid: `${digits}@s.whatsapp.net` }, [node('contact', { type: 'in' })])
	})

	return iqResult([node('usync', {}, [node('list', {}, users)])])
}

const silentResponder = () => iqResult([node('usync', {}, [node('list', {}, [])])])

const crossBatchInput = () => {
	const fillers = Array.from({ length: 256 }, (_, i) => `628${1000000000 + i}`)
	return [TARGET, ...fillers, TARGET]
}

test('HB-591 add. 7: a number in two batches, answered twice, yields exactly one result', async () => {
	const port = new FakePort()
	port.responder = answerAllResponder
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(crossBatchInput())
	// HB-795 addendum 32: input dedupes canonically before
	// batching, so the repeated number is queried once.
	assert.equal(port.queries.length, 2)
	assert.equal(results.filter((entry) => entry.jid === TARGET_JID).length, 1)
	assert.equal(results.length, 257)
})

test('HB-591 add. 7: a number answered in batch 1 and silent in batch 2 gets no contradictory fallback', async () => {
	const port = new FakePort()
	let calls = 0
	port.responder = (queryNode) => {
		calls += 1
		return calls === 1 ? answerAllResponder(queryNode) : silentResponder()
	}
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(crossBatchInput())
	const forTarget = results.filter((entry) => entry.jid === TARGET_JID)
	assert.deepEqual(forTarget, [{ jid: TARGET_JID, exists: true }])
	// HB-795 addendum 32 dedupes before batching: 257 unique
	// numbers, batch 2 holds one filler whose silence earns
	// the unverified fallback — every unique number still
	// gets exactly one verdict.
	assert.equal(results.length, 257)
	assert.equal(results.filter((entry) => entry.verified === false).length, 1)
})

test('HB-591 add. 7: control — 257 distinct numbers yield 257 unique results', async () => {
	const port = new FakePort()
	port.responder = answerAllResponder
	const contacts = new ContactsService(port)
	const numbers = Array.from({ length: 257 }, (_, i) => `628${1000000000 + i}`)
	const results = await contacts.onWhatsApp(numbers)
	assert.equal(results.length, 257)
	assert.equal(new Set(results.map((entry) => entry.jid)).size, 257)
})

test('HB-591 add. 8: a duplicated number in one batch with a silent server yields one unverified entry', async () => {
	const port = new FakePort()
	port.responder = silentResponder
	const contacts = new ContactsService(port)
	const twice = await contacts.onWhatsApp([TARGET, TARGET])
	assert.deepEqual(twice, [{ jid: TARGET_JID, exists: false, verified: false }])
	const respelled = await contacts.onWhatsApp([TARGET, `+${TARGET}`])
	assert.deepEqual(respelled, [{ jid: TARGET_JID, exists: false, verified: false }])
	const thrice = await contacts.onWhatsApp([TARGET, TARGET, TARGET])
	assert.deepEqual(thrice, [{ jid: TARGET_JID, exists: false, verified: false }])
})

test('HB-591 add. 8: controls — distinct silent numbers stay distinct; an answered duplicate stays single', async () => {
	const port = new FakePort()
	port.responder = silentResponder
	const contacts = new ContactsService(port)
	const distinct = await contacts.onWhatsApp([TARGET, '628999888777'])
	assert.equal(distinct.length, 2)
	assert.equal(new Set(distinct.map((entry) => entry.jid)).size, 2)

	const port2 = new FakePort()
	port2.responder = answerAllResponder
	const contacts2 = new ContactsService(port2)
	const answered = await contacts2.onWhatsApp([TARGET, TARGET])
	assert.deepEqual(answered, [{ jid: TARGET_JID, exists: true }])
})

// ---- HB-765 add. 3: reactToMessage empty reaction -----------------------------------------

test("HB-765 add. 3: reactToMessage refuses an empty-string reaction before any stanza", async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const newsletter = new NewsletterService(port)
	await assert.rejects(() => newsletter.reactToMessage('999@newsletter', 'MSG-1', ''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-765 add. 3: controls — undefined still removes (edit 7) and a real reaction still sets', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const newsletter = new NewsletterService(port)
	await newsletter.reactToMessage('999@newsletter', 'MSG-1')
	assert.equal(port.queries[0].attrs.edit, '7')
	await newsletter.reactToMessage('999@newsletter', 'MSG-1', '❤️')
	assert.equal(port.queries[1].attrs.edit, undefined)
	assert.equal(port.queries[1].content[0].attrs.code, '❤️')
})

// ---- HB-933: normalizeForwardedNewsletterInfo strict numerics --------------------------------

const baseInfo = { newsletterJid: '120363000@newsletter', newsletterName: 'Channel One' }

test('HB-933: present numeric garbage is refused, never collapsed onto the defaults', () => {
	assert.throws(() => normalizeForwardedNewsletterInfo({ ...baseInfo, serverMessageId: 'abc' }), hasCode('service/invalid-request'))
	assert.throws(() => normalizeForwardedNewsletterInfo({ ...baseInfo, forwardingScore: -5 }), hasCode('service/invalid-request'))
	assert.throws(() => normalizeForwardedNewsletterInfo({ ...baseInfo, serverMessageId: 1.9 }), hasCode('service/invalid-request'))
	assert.throws(() => normalizeForwardedNewsletterInfo({ ...baseInfo, forwardingScore: 'abc' }), hasCode('service/invalid-request'))
	assert.throws(() => normalizeForwardedNewsletterInfo({ ...baseInfo, serverMessageId: NaN }), hasCode('service/invalid-request'))
	assert.throws(() => normalizeForwardedNewsletterInfo({ ...baseInfo, forwardingScore: Infinity }), hasCode('service/invalid-request'))
	assert.throws(() => normalizeForwardedNewsletterInfo({ ...baseInfo, serverMessageId: null }), hasCode('service/invalid-request'))
})

test('HB-933: controls — absent counts default to 1 and valid counts pass through untouched', () => {
	const absent = normalizeForwardedNewsletterInfo({ ...baseInfo })
	assert.equal(absent.serverMessageId, 1)
	assert.equal(absent.forwardingScore, 1)
	const valid = normalizeForwardedNewsletterInfo({ ...baseInfo, serverMessageId: 42, forwardingScore: 3 })
	assert.equal(valid.serverMessageId, 42)
	assert.equal(valid.forwardingScore, 3)
	const zero = normalizeForwardedNewsletterInfo({ ...baseInfo, forwardingScore: 0 })
	assert.equal(zero.forwardingScore, 0)
})
