// fix313-e-services.test.mjs — Batch E regression tests for
// release 3.0.13 (domain-service boundary validation family):
// - HB-943: four USync ContactsService methods passed a raw jid
//   into the <user> element; a non-string jid was dropped by the
//   encoder, an empty one departed verbatim, and the query
//   resolved as if the target had been asked about. All four now
//   refuse a non-string/empty jid at the boundary.
// - HB-934 add. 1: updateBlockStatus guarded its jid (HB-934) but
//   not its action — a non-string action was dropped by the
//   encoder and an unrecorded string departed verbatim, while the
//   emit carried the wrong action. Only 'block'/'unblock' depart.
// - HB-951: addOrEditContact validated only fullName, so an
//   empty-string jid sent a patch indexed ["contact", ""] and
//   resolved as success. The jid is guarded like removeContact.
// - HB-952: getCatalog / getCollections / getOrderDetails passed
//   a raw jid/orderId into attrs; non-strings were dropped by the
//   encoder and the queries resolved targetless. All three refuse
//   a non-string/empty identifier at the boundary.
// - HB-954: participantsUpdate never guarded its action, which is
//   used verbatim as the stanza tag — an unrecorded string
//   departed as a bogus tag and resolved. Only the four recorded
//   actions depart.
// - HB-961: nine NewsletterService Mex methods passed raw values
//   into queryMex; undefined was dropped by JSON.stringify, so
//   queries departed targetless, resolved, and emitted false
//   success events. Jids, the create name, and update values are
//   guarded at the boundary (updates at the shared choke point).
// - HB-947: a notification with `from` but no `id` was parsed and
//   emitted yet could never be acked, so every redelivery
//   re-emitted the same events without bound. Such a stanza is
//   now skipped entirely — not applied, not acked.
// - HB-950: registerPoll validated nothing — bad shapes surfaced
//   as raw TypeErrors and a wrong-typed optionHashes poisoned
//   later getResults() calls. The whole shape is validated with
//   messages/invalid-poll before anything is stored.
// - HB-795 add. 6: fetchAllParticipating's seq guard skipped the
//   cache write for a stale bulk record but still emitted it, so
//   a host merging the emit regressed newer data. The emit now
//   filters the records the guard rejected.
// - HB-982: participantsUpdate (groups) and
//   parseParticipantOutcomes (communities) parsed responses with
//   no cap, so an anomalous response grew outcomes and the emit
//   without bound. Both loops slice to MAX_PARTICIPANTS (1024).
// Every test fails when its fix is neutralized (toggle-verified).
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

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

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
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

const JID = '628222@s.whatsapp.net'
const GID = '12345@g.us'
const CHANNEL = '999@newsletter'

// ---- HB-943: USync jid guards ---------------------------------------------------

const usyncStatusResponder = () =>
	iqResult([
		node('usync', {}, [
			node('list', {}, [node('user', { jid: JID }, [node('status', { t: '1700000000' }, 'busy right now')])])
		])
	])

test('HB-943: the four USync methods refuse a non-string or empty jid before any query', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const contacts = new ContactsService(port)
	await assert.rejects(() => contacts.fetchStatus(42), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.fetchStatus(''), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.fetchBusinessInfo(''), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.fetchBusinessInfo(42), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.fetchSidelistInfo(null), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.fetchSidelistInfo(''), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.fetchDeviceFeatures(42), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.fetchDeviceFeatures(undefined), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-943: control — a valid jid still fetches the status', async () => {
	const port = new FakePort()
	port.responder = usyncStatusResponder
	const contacts = new ContactsService(port)
	const status = await contacts.fetchStatus(JID)
	assert.equal(status.status, 'busy right now')
	assert.equal(port.queries.length, 1)
	const user = port.queries[0].content[0].content[1].content[0]
	assert.equal(user.attrs.jid, JID)
})

// ---- HB-934 add. 1: updateBlockStatus action guard --------------------------------

test('HB-934 add. 1: updateBlockStatus refuses a non-string or unrecorded action before any query', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = []
	bus.on('blocklist.update', (payload) => events.push(payload))
	const contacts = new ContactsService(port, bus)
	await assert.rejects(() => contacts.updateBlockStatus(JID, 42), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.updateBlockStatus(JID, 'mute'), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.updateBlockStatus(JID, ''), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.updateBlockStatus(JID, undefined), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	assert.deepEqual(events, [])
})

test('HB-934 add. 1: control — block and unblock still depart and emit', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = []
	bus.on('blocklist.update', (payload) => events.push(payload))
	const contacts = new ContactsService(port, bus)
	await contacts.updateBlockStatus(JID, 'block')
	await contacts.updateBlockStatus(JID, 'unblock')
	assert.equal(port.queries.length, 2)
	assert.equal(port.queries[0].content[0].attrs.action, 'block')
	assert.deepEqual(events, [
		{ blocklist: [JID], action: 'block' },
		{ blocklist: [JID], action: 'unblock' }
	])
})

// ---- HB-951: addOrEditContact empty jid --------------------------------------------

test('HB-951: addOrEditContact refuses an empty or non-string jid before any patch', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const contacts = new ContactsService(port, undefined, patcher)
	await assert.rejects(() => contacts.addOrEditContact('', { fullName: 'X' }), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.addOrEditContact(42, { fullName: 'X' }), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.addOrEditContact(null, { fullName: 'X' }), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-951: control — a valid jid still sends the SET patch and emits contacts.upsert', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = []
	bus.on('contacts.upsert', (payload) => events.push(payload))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const contacts = new ContactsService(port, bus, patcher)
	await contacts.addOrEditContact(JID, { fullName: 'X' })
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.xmlns, 'w:sync:app:state')
	assert.deepEqual(events, [{ contacts: [{ jid: JID, name: 'X' }] }])
})

// ---- HB-952: BusinessService identifier guards ---------------------------------------

test('HB-952: getCatalog / getCollections / getOrderDetails refuse a non-string or empty identifier', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const business = new BusinessService(port)
	await assert.rejects(() => business.getCatalog(42), hasCode('service/invalid-request'))
	await assert.rejects(() => business.getCatalog(''), hasCode('service/invalid-request'))
	await assert.rejects(() => business.getCollections(42), hasCode('service/invalid-request'))
	await assert.rejects(() => business.getCollections(''), hasCode('service/invalid-request'))
	await assert.rejects(() => business.getOrderDetails(42), hasCode('service/invalid-request'))
	await assert.rejects(() => business.getOrderDetails(''), hasCode('service/invalid-request'))
	await assert.rejects(() => business.getOrderDetails(null), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

test('HB-952: controls — valid identifiers still depart and parse', async () => {
	const port = new FakePort()
	port.responder = (queryNode) => {
		if (queryNode.attrs.xmlns === 'w:biz:catalog') {
			return iqResult([
				node('product_catalog', {}, [node('product', {}, [node('id', {}, 'p1'), node('name', {}, 'Shoes')])])
			])
		}

		return iqResult([node('order', {}, [node('price', {}, [node('total', {}, '100'), node('currency', {}, 'USD')])])])
	}
	const business = new BusinessService(port)
	const catalog = await business.getCatalog(JID)
	assert.equal(catalog.products.length, 1)
	// HB-1072: the recorded Mex catalog read departs first; this
	// responder does not answer it, so the iq read answers as
	// the fallback.
	assert.equal(port.queries[0].attrs.xmlns, 'w:mex')
	assert.equal(port.queries[1].content[0].attrs.jid, JID)
	const order = await business.getOrderDetails('ord-1')
	assert.equal(order.price.total, 100)
	assert.equal(port.queries[2].content[0].attrs.id, 'ord-1')
})

// ---- HB-954: participantsUpdate action guard ------------------------------------------

test('HB-954: participantsUpdate refuses an unrecorded or non-string action before any stanza', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const groups = new GroupsService(port)
	await assert.rejects(() => groups.participantsUpdate(GID, [JID], 'bogus'), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.participantsUpdate(GID, [JID], 'adds'), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.participantsUpdate(GID, [JID], 42), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.participantsUpdate(GID, [JID], ''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	groups.dispose()
})

test('HB-954: control — a recorded action still departs as the stanza tag', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('add', {}, [node('participant', { jid: JID })])])
	const groups = new GroupsService(port)
	const outcomes = await groups.participantsUpdate(GID, [JID], 'add')
	assert.deepEqual(outcomes, [{ jid: JID, status: '200' }])
	assert.equal(port.queries[0].content[0].tag, 'add')
	groups.dispose()
})

// ---- HB-982: response caps --------------------------------------------------------------

test('HB-982: participantsUpdate caps a 5000-entry response at 1024 outcomes and emit entries', async () => {
	const port = new FakePort()
	// HB-1007 filters outcomes to the requested batch and
	// HB-1007 add. 2 keeps only the first outcome per jid, so the
	// oversize response names 1024 unique requested jids first and
	// then repeats them — the cap assertion itself is unchanged.
	const requested = Array.from({ length: 1024 }, (_, i) => `${1000 + i}@s.whatsapp.net`)
	const many = Array.from({ length: 5000 }, (_, i) => node('participant', { jid: requested[i % 1024] }))
	port.responder = () => iqResult([node('add', {}, many)])
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	const outcomes = await groups.participantsUpdate(GID, requested, 'add')
	assert.equal(outcomes.length, 1024)
	assert.equal(events.length, 1)
	assert.equal(events[0].participants.length, 1024)
	groups.dispose()
})

test('HB-982: communityParticipantsUpdate caps a 5000-entry response at 1024 outcomes', async () => {
	const port = new FakePort()
	// HB-1007 add. 1 filters outcomes to the requested batch and
	// HB-1007 add. 2 keeps only the first outcome per jid, so the
	// oversize response names 1024 unique requested jids first and
	// then repeats them — the cap assertion itself is unchanged.
	const requested = Array.from({ length: 1024 }, (_, i) => `${1000 + i}@s.whatsapp.net`)
	const many = Array.from({ length: 5000 }, (_, i) => node('participant', { jid: requested[i % 1024] }))
	port.responder = () => iqResult([node('add', {}, many)])
	const communities = new CommunitiesService(port)
	const outcomes = await communities.communityParticipantsUpdate(GID, requested, 'add')
	assert.equal(outcomes.length, 1024)
})

test('HB-982: control — a small response is parsed in full', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([node('add', {}, [node('participant', { jid: JID }), node('participant', { jid: '628333@s.whatsapp.net', error: '403' })])])
	const groups = new GroupsService(port)
	const outcomes = await groups.participantsUpdate(GID, [JID, '628333@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [
		{ jid: JID, status: '200' },
		{ jid: '628333@s.whatsapp.net', status: '403' }
	])
	groups.dispose()
})

// ---- HB-961: NewsletterService Mex guards --------------------------------------------------

const mexResponder = (payloadByQueryId) => (queryNode) => {
	const queryChild = queryNode.content[0]
	const queryId = queryChild.attrs.query_id
	return iqResult([node('result', {}, JSON.stringify({ data: payloadByQueryId[queryId] }))])
}

test('HB-961: the Mex methods refuse an undefined/empty/wrong-typed target before any query', async () => {
	const port = new FakePort()
	port.responder = mexResponder({})
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter-participants.update', (payload) => events.push(payload))
	bus.on('newsletter-settings.update', (payload) => events.push(payload))
	bus.on('newsletter.status', (payload) => events.push(payload))
	const newsletter = new NewsletterService(port, bus)
	await assert.rejects(() => newsletter.followNewsletter(undefined), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.followNewsletter(''), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.unfollowNewsletter(undefined), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.muteNewsletter(42), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.unmuteNewsletter(''), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.deleteNewsletter(undefined), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.getSubscribers(undefined), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.getNewsletterMetadata(undefined), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.createNewsletter(undefined), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.createNewsletter(''), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.createNewsletter('Name', 42), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.updateNewsletterName(CHANNEL, undefined), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.updateNewsletterDescription(undefined, 'x'), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.updateNewsletterName(undefined, 'Nama'), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.updateNewsletterPicture(undefined, new Uint8Array([1, 2, 3])), hasCode('service/invalid-request'))
	await assert.rejects(() => newsletter.removeNewsletterPicture(''), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	assert.deepEqual(events, [])
})

test('HB-961: controls — valid calls still depart, resolve and emit', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		'24404358912487870': { xwa2_newsletter_join_v2: { id: CHANNEL } },
		'8823471724422422': {
			xwa2_newsletter_create: { id: CHANNEL, thread_metadata: { name: { text: 'Kanal' } } }
		},
		'24250201037901610': { xwa2_newsletter_update: {} },
		// HB-888 addendum 4 (fix1194): getSubscribers reads
		// the count through the metadata binding — the old
		// subscribers query id is the pending-admin-invites
		// query in the current bundle.
		'6563316087068696': {
			xwa2_newsletter: { id: CHANNEL, thread_metadata: { name: { text: 'Kanal' }, subscribers_count: '42' } }
		}
	})
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter-participants.update', (payload) => events.push(payload))
	const newsletter = new NewsletterService(port, bus)
	await newsletter.followNewsletter(CHANNEL)
	assert.deepEqual(events, [{ jid: CHANNEL, action: 'follow' }])
	const body = JSON.parse(Buffer.from(port.queries[0].content[0].content).toString('utf-8'))
	assert.equal(body.variables.newsletter_id, CHANNEL)
	const created = await newsletter.createNewsletter('Kanal')
	assert.equal(created.id, CHANNEL)
	await newsletter.updateNewsletterName(CHANNEL, 'Nama Baru')
	const subs = await newsletter.getSubscribers(CHANNEL)
	assert.deepEqual(subs, { subscribers: 42 })
	assert.equal(port.queries.length, 4)
})

// ---- HB-947: id-less notification is skipped -------------------------------------------------

const GROUP = '120363012345678901@g.us'
const ACTOR = '6281111111111@s.whatsapp.net'
const ADDED = '6289999999999@s.whatsapp.net'

const makeNotifications = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['group-participants.update', 'groups.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

// HB-1035 add. 1 (F3): the client core owns the notification ack
// and acks after the handlers ran; NotificationsService sends no
// ack of its own, so ack counts below assert 0 where they once
// counted the service's own ack per stanza.
const acksOf = (port) => port.sent.filter((entry) => entry.tag === 'ack')

test('HB-947: a notification with from but no id is neither applied nor acked, even on redelivery', async () => {
	const { port, events, service } = makeNotifications()
	const stanza = node('notification', { from: GROUP, t: '1793000000', type: 'w:gp2', participant: ACTOR }, [
		node('add', {}, [node('participant', { jid: ADDED })])
	])
	port.emitNode('notification', stanza)
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0)
	// Simulated redelivery: still no duplicate event, still no ack.
	port.emitNode('notification', stanza)
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0)
	service.dispose()
})

test('HB-947: controls — from+id is applied and the service sends no ack; no-from stays untouched', async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode(
		'notification',
		node('notification', { from: GROUP, id: 'N-1', t: '1793000000', type: 'w:gp2', participant: ACTOR }, [
			node('add', {}, [node('participant', { jid: ADDED })])
		])
	)
	port.emitNode('notification', node('notification', { type: 'w:gp2' }, [node('add', {}, [node('participant', { jid: ADDED })])]))
	await flush()
	assert.equal(events.length, 1)
	assert.equal(events[0].name, 'group-participants.update')
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
	service.dispose()
})

// ---- HB-950: registerPoll validation ------------------------------------------------------------

test('HB-950: registerPoll refuses bad shapes with messages/invalid-poll, never a raw TypeError', () => {
	const polls = new PollManager({})
	assert.throws(() => polls.registerPoll(null), hasCode('messages/invalid-poll'))
	assert.throws(() => polls.registerPoll({ id: 'P1', chatId: GID, name: 'N', options: 'A' }), hasCode('messages/invalid-poll'))
	assert.throws(() => polls.registerPoll({ id: 'P1', chatId: GID, name: 'N', options: ['A', 42] }), hasCode('messages/invalid-poll'))
	assert.throws(() => polls.registerPoll({ id: 'P1', chatId: GID, name: 'N' }), hasCode('messages/invalid-poll'))
	assert.throws(() => polls.registerPoll({ id: 'P1', chatId: GID, name: 'N', options: [] }), hasCode('messages/invalid-poll'))
	assert.throws(() => polls.registerPoll({ id: '', chatId: GID, name: 'N', options: ['A'] }), hasCode('messages/invalid-poll'))
	assert.equal(polls.getPoll('P1'), undefined)
})

test('HB-950: a wrong-typed optionHashes is refused and cannot poison getResults', () => {
	const polls = new PollManager({})
	assert.throws(
		() => polls.registerPoll({ id: 'P2', chatId: GID, name: 'N', options: ['A', 'B'], optionHashes: 42 }),
		hasCode('messages/invalid-poll')
	)
	assert.throws(
		() => polls.registerPoll({ id: 'P2', chatId: GID, name: 'N', options: ['A', 'B'], optionHashes: ['a'.repeat(64)] }),
		hasCode('messages/invalid-poll')
	)
	assert.throws(
		() => polls.registerPoll({ id: 'P2', chatId: GID, name: 'N', options: ['A', 'B'], optionHashes: [42, 'b'.repeat(64)] }),
		hasCode('messages/invalid-poll')
	)
	assert.equal(polls.getPoll('P2'), undefined)
	// Control: a valid registration aggregates normally afterwards.
	const stored = polls.registerPoll({ id: 'P2', chatId: GID, name: 'N', options: ['A', 'B'] })
	assert.equal(stored.optionHashes.length, 2)
	polls.ingestDecodedVote({ pollId: 'P2', voter: JID, selectedHashes: [sha256HexOf('A')] })
	const results = polls.getResults('P2')
	assert.equal(results.counts.A, 1)
	assert.equal(results.counts.B, 0)
})

// ---- HB-795 add. 6: stale bulk record stays out of the emit -----------------------------------------

const deferred = () => {
	let resolve
	const promise = new Promise((settle) => {
		resolve = settle
	})
	return { promise, resolve }
}

class DeferredPort extends FakePort {
	constructor() {
		super()
		this.bulk = deferred()
		this.single = deferred()
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		const child = queriedNode.content?.[0]
		return child?.tag === 'participating' ? this.bulk.promise : this.single.promise
	}
}

const groupNode = (subject) =>
	node('group', { id: '12345', subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
	])

test('HB-795 add. 6: a bulk record the seq guard proves stale is not carried by the groups.update emit', async () => {
	const port = new DeferredPort()
	const bus = new TypedBus()
	const emits = []
	bus.on('groups.update', (payload) => emits.push(payload))
	const groups = new GroupsService(port, bus)
	const bulkPromise = groups.fetchAllParticipating()
	const singlePromise = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(port.queries.length, 2)

	port.single.resolve(iqResult([groupNode('NEW')]))
	const single = await singlePromise
	assert.equal(single.subject, 'NEW')

	port.bulk.resolve(iqResult([node('groups', {}, [groupNode('OLD')])]))
	await bulkPromise

	const emittedSubjects = emits.flatMap((payload) => payload.groups.map((group) => group.subject))
	assert.ok(!emittedSubjects.includes('OLD'), 'the stale bulk record never reaches hosts through the emit')
	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'NEW')
	assert.equal(port.queries.length, 2)
	groups.dispose()
})

test('HB-795 add. 6: control — a fresh bulk record is still emitted', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('groups', {}, [groupNode('FRESH')])])
	const bus = new TypedBus()
	const emits = []
	bus.on('groups.update', (payload) => emits.push(payload))
	const groups = new GroupsService(port, bus)
	await groups.fetchAllParticipating()
	const emittedSubjects = emits.flatMap((payload) => payload.groups.map((group) => group.subject))
	assert.ok(emittedSubjects.includes('FRESH'))
	groups.dispose()
})
