// fix307-d-guards.test.mjs — Batch D regression tests: boundary
// guards in the group domain service (src/services/groups.ts).
//
// HB-803: createGroup with a non-array participants value passed
//   the length check and then threw a raw TypeError from .map.
// HB-804: normalizeGroupId had no type guard — a non-string id
//   threw a raw TypeError, for leaveGroup only after its query
//   had already departed.
// HB-805: createGroup(123, ...) resolved while the encoder
//   silently dropped the non-string subject — the group was
//   created without the requested subject.
// HB-847: updateSubject stringified a wrong-typed subject via
//   TextEncoder.encode (42 -> "42", null -> "null", {} ->
//   "[object Object]", undefined -> ""); only a Symbol threw,
//   and that throw was a raw TypeError.
// HB-848: updateDescription stringified a truthy wrong-typed
//   value into the body and silently DELETED the description
//   for a falsy one (0, null), while the emit echoed the raw
//   wrong-typed value.
// HB-849: groupQuery passed the caller's jid raw as the query's
//   `to` — a non-string went out with no valid address, its
//   failure surfacing only in a method's tail call.
// HB-849 add. 1: a bare string id went out raw on write paths
//   (updateSubject('123') -> to '123'; leaveGroup('123') ->
//   <group id='123'>) while the read path normalized it.
// HB-851: createGroup mapped participants with no per-element
//   guard — a non-string element went out as a <participant>
//   whose jid the encoder dropped; the call resolved.
// HB-851 add. 1: an empty-string element went out verbatim as
//   <participant jid="">; the call resolved.
// HB-852: participantsUpdate had the same unguarded batch.map.
// HB-852 add. 1: an empty-string element resolved with no
//   outcome and still emitted group-participants.update with
//   an empty participant list.
//
// Every case must now refuse at the boundary with a structured
// KernelError (service/invalid-request) before anything is
// sent. Fully offline, against a fake SessionPort.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')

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
const textOf = (built) => {
	if (built?.content instanceof Uint8Array) {
		return new TextDecoder().decode(built.content)
	}

	return undefined
}

const GID = '12345@g.us'
const MEMBER = '628111@s.whatsapp.net'

const groupResponse = (subject = 'Original') =>
	iqResult([
		node('group', { id: '12345', subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '2' }, [
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
			node('participant', { jid: '628222@s.whatsapp.net' })
		])
	])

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

/** Default responder: metadata/create reads get a group node, participant actions echo their entries, the rest is an empty result. */
const defaultResponder = (queried) => {
	const child = queried.content?.[0]
	if (!child) {
		return iqResult([])
	}

	if (child.tag === 'create' || child.tag === 'query') {
		return groupResponse()
	}

	if (child.tag === 'invite') {
		return iqResult([node('invite', { code: 'INVITE1' })])
	}

	if (child.tag === 'add' || child.tag === 'remove' || child.tag === 'promote' || child.tag === 'demote') {
		const entries = childrenOf(child)
		return iqResult([node(child.tag, {}, entries.map((entry) => node('participant', { jid: entry.attrs.jid })))])
	}

	return iqResult([])
}

const makeService = (responder = defaultResponder) => {
	const port = new FakePort()
	port.responder = responder
	const bus = new TypedBus()
	const events = []
	for (const name of ['groups.update', 'groups.upsert', 'group-participants.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const groups = new GroupsService(port, bus)
	return { port, bus, events, groups }
}

// ---- HB-803: createGroup participants container --------------------------------

test('HB-803: createGroup refuses a non-array participants value before sending anything', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.createGroup('s', 'not-an-array'), isInvalidRequest)
	await assert.rejects(() => groups.createGroup('s', 42), isInvalidRequest)
	await assert.rejects(() => groups.createGroup('s', null), isInvalidRequest)
	await assert.rejects(() => groups.createGroup('s', undefined), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no stanza may go out for a non-array participant list')
	groups.dispose()
})

// ---- HB-805: createGroup subject ------------------------------------------------

test('HB-805: createGroup refuses a non-string or empty subject before sending anything', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.createGroup(123, [MEMBER]), isInvalidRequest)
	await assert.rejects(() => groups.createGroup(null, [MEMBER]), isInvalidRequest)
	await assert.rejects(() => groups.createGroup('', [MEMBER]), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no stanza may go out for a subject the wire would drop')
	groups.dispose()
})

test('HB-805 control: a valid createGroup still sends the subject and participants verbatim', async () => {
	const { port, groups } = makeService()
	const meta = await groups.createGroup('Grup Baru', [MEMBER])
	assert.equal(meta.id, GID)
	assert.equal(port.queries.length, 1)
	const createNode = childOf(port.queries[0], 'create')
	assert.equal(createNode.attrs.subject, 'Grup Baru')
	assert.deepEqual(
		childrenOf(createNode).map((entry) => entry.attrs.jid),
		[MEMBER]
	)
	groups.dispose()
})

// ---- HB-851 (+ add. 1): createGroup participant elements -------------------------

test('HB-851: createGroup refuses a non-string participant element before sending anything', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.createGroup('s', [123]), isInvalidRequest)
	await assert.rejects(() => groups.createGroup('s', [null]), isInvalidRequest)
	await assert.rejects(() => groups.createGroup('s', [MEMBER, 42]), isInvalidRequest, 'one bad element refuses the whole create')
	assert.equal(port.queries.length, 0, 'no stanza may go out carrying a participant without its jid')
	groups.dispose()
})

test('HB-851 add. 1: createGroup refuses an empty-string participant element', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.createGroup('Subj', ['']), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no <participant jid=""> may go out')
	groups.dispose()
})

// ---- HB-804: normalizeGroupId type guard -----------------------------------------

test('HB-804: a non-string group id is refused with a structured error, never a raw TypeError', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.getGroupMetadata(null), isInvalidRequest)
	await assert.rejects(() => groups.getGroupMetadata(123), isInvalidRequest)
	assert.throws(() => groups.invalidateGroupMetadata(null), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	groups.dispose()
})

test('HB-804: leaveGroup with a non-string id refuses before its query departs', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.leaveGroup(123), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'the leave stanza must not depart ahead of the refusal')
	groups.dispose()
})

test('HB-804 control: a bare string id still normalizes and resolves', async () => {
	const { port, groups } = makeService()
	const meta = await groups.getGroupMetadata('12345')
	assert.equal(meta.id, GID)
	assert.equal(port.queries.length, 1)
	groups.dispose()
})

// ---- HB-847: updateSubject --------------------------------------------------------

test('HB-847: updateSubject refuses a wrong-typed or empty subject before sending anything', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.updateSubject(GID, 42), isInvalidRequest)
	await assert.rejects(() => groups.updateSubject(GID, null), isInvalidRequest)
	await assert.rejects(() => groups.updateSubject(GID, {}), isInvalidRequest)
	await assert.rejects(() => groups.updateSubject(GID, undefined), isInvalidRequest)
	await assert.rejects(() => groups.updateSubject(GID, Symbol('x')), isInvalidRequest, 'a Symbol must refuse structured, not with a raw TypeError')
	await assert.rejects(() => groups.updateSubject(GID, ''), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no stringified subject garbage may reach the wire')
	groups.dispose()
})

test('HB-847 control: a valid updateSubject sends the subject as the stanza body', async () => {
	const { port, groups } = makeService()
	await groups.updateSubject(GID, 'Topik Baru')
	assert.equal(port.queries.length, 1)
	const subjectNode = childOf(port.queries[0], 'subject')
	assert.equal(textOf(subjectNode), 'Topik Baru')
	groups.dispose()
})

// ---- HB-848: updateDescription ------------------------------------------------------

test('HB-848: updateDescription refuses a wrong-typed description before sending anything', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.updateDescription(GID, 5), isInvalidRequest)
	await assert.rejects(() => groups.updateDescription(GID, true), isInvalidRequest)
	await assert.rejects(() => groups.updateDescription(GID, {}), isInvalidRequest)
	await assert.rejects(() => groups.updateDescription(GID, 0), isInvalidRequest, 'a falsy non-string must not silently delete the description')
	await assert.rejects(() => groups.updateDescription(GID, null), isInvalidRequest, 'null is not the explicit delete — undefined is')
	assert.equal(port.queries.length, 0, 'not even the metadata read may go out ahead of the refusal')
	groups.dispose()
})

test('HB-848 control: a string description is set with its body, and the emit carries the string', async () => {
	const { port, events, groups } = makeService()
	await groups.updateDescription(GID, 'hello')
	const descriptionQuery = port.queries.find((queried) => childOf(queried, 'description'))
	assert.ok(descriptionQuery, 'a description stanza went out')
	const descriptionNode = childOf(descriptionQuery, 'description')
	assert.equal(typeof descriptionNode.attrs.id, 'string', 'a set carries a fresh description id')
	assert.equal(descriptionNode.attrs.delete, undefined)
	assert.equal(textOf(childOf(descriptionNode, 'body')), 'hello')
	// The emit carries the same fresh description id the wire
	// stanza carried (descriptionId emit, batch 3.0.20 G49).
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GID, description: 'hello', descriptionId: descriptionNode.attrs.id }] } }])
	groups.dispose()
})

test('HB-848 control: undefined (and the empty string) still delete explicitly', async () => {
	const { port, events, groups } = makeService()
	await groups.updateDescription(GID, undefined)
	const descriptionQuery = port.queries.find((queried) => childOf(queried, 'description'))
	const descriptionNode = childOf(descriptionQuery, 'description')
	assert.equal(descriptionNode.attrs.delete, 'true')
	assert.equal(childOf(descriptionNode, 'body'), undefined, 'a delete carries no body')
	// HB-912 addendum 11 (batch 3.0.23): the delete emit now
	// states description: null — a bare { id } left the deleted
	// body standing in every host store merging the emit.
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GID, description: null }] } }], 'the delete emit states description: null')

	const second = makeService()
	await second.groups.updateDescription(GID, '')
	const secondNode = childOf(second.port.queries.find((queried) => childOf(queried, 'description')), 'description')
	assert.equal(secondNode.attrs.delete, 'true', 'an empty string remains the recorded delete form')
	second.groups.dispose()
	groups.dispose()
})

// ---- HB-849: groupQuery choke point ---------------------------------------------------

test('HB-849: a non-string jid is refused at the groupQuery choke point before any query departs', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.updateSubject(123, 'x'), isInvalidRequest)
	await assert.rejects(() => groups.participantsUpdate(123, [MEMBER], 'add'), isInvalidRequest)
	await assert.rejects(() => groups.inviteCode(123), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no malformed query may depart ahead of a tail failure')
	groups.dispose()
})

// ---- HB-849 add. 1: bare ids normalized on write paths ----------------------------------

test('HB-849 add. 1: write paths address the normalized @g.us jid, like the read path', async () => {
	const { port, groups } = makeService()

	await groups.updateSubject('12345', 'New')
	assert.equal(port.queries.at(-1).attrs.to, GID, 'updateSubject addresses the full group jid')

	await groups.participantsUpdate('12345', [MEMBER], 'add')
	assert.equal(port.queries.at(-1).attrs.to, GID, 'participantsUpdate addresses the full group jid')

	await groups.toggleEphemeral('12345', 60)
	assert.equal(port.queries.at(-1).attrs.to, GID, 'toggleEphemeral addresses the full group jid')

	await groups.inviteCode('12345')
	assert.equal(port.queries.at(-1).attrs.to, GID, 'inviteCode addresses the full group jid')

	const meta = await groups.getGroupMetadata('12345', { fresh: true })
	assert.equal(meta.id, GID)
	assert.equal(port.queries.at(-1).attrs.to, GID, 'the read path keeps addressing the full group jid')
	groups.dispose()
})

test('HB-849 add. 1: leaveGroup carries the normalized id in its <group id> child', async () => {
	const { port, groups } = makeService()
	await groups.leaveGroup('12345')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.to, 'g.us', 'the leave query itself is addressed to the group server')
	const leaveNode = childOf(port.queries[0], 'leave')
	const groupChild = childOf(leaveNode, 'group')
	assert.equal(groupChild.attrs.id, GID, 'the content id is normalized, not the bare caller id')
	groups.dispose()
})

// ---- HB-852 (+ add. 1): participantsUpdate elements ---------------------------------------

test('HB-852: participantsUpdate refuses a non-string participant element before sending anything', async () => {
	const { port, groups } = makeService()
	await assert.rejects(() => groups.participantsUpdate(GID, [123], 'add'), isInvalidRequest)
	await assert.rejects(() => groups.participantsUpdate(GID, [null], 'add'), isInvalidRequest)
	await assert.rejects(() => groups.participantsUpdate(GID, [MEMBER, {}], 'remove'), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no stanza may go out carrying a participant without its jid')
	groups.dispose()
})

test('HB-852 add. 1: participantsUpdate refuses an empty-string element and emits nothing', async () => {
	const { port, events, groups } = makeService()
	await assert.rejects(() => groups.participantsUpdate(GID, [''], 'add'), isInvalidRequest)
	assert.equal(port.queries.length, 0)
	assert.deepEqual(events, [], 'no group-participants.update may fire for a refused call')
	groups.dispose()
})

test('HB-852 add. 1: a server answer naming no participant earns no update event', async () => {
	const { events, groups } = makeService((queried) => {
		const child = queried.content?.[0]
		if (child?.tag === 'add') {
			// The server answers with a jid-less entry only (HB-545's
			// guarded response side drops it from the outcomes).
			return iqResult([node('add', {}, [node('participant', {})])])
		}

		return defaultResponder(queried)
	})
	const outcomes = await groups.participantsUpdate(GID, [MEMBER], 'add')
	// HB-852 add. 3: the unanswered participant earns an explicit
	// 'missing' outcome instead of vanishing from an empty result;
	// the add. 1 emit guard below is unchanged.
	assert.deepEqual(outcomes, [{ jid: MEMBER, status: 'missing' }])
	assert.deepEqual(events, [], 'a batch that changed nobody must not emit group-participants.update')
	groups.dispose()
})

test('HB-852 control: a valid participantsUpdate still resolves outcomes and emits them', async () => {
	const { events, groups } = makeService()
	const outcomes = await groups.participantsUpdate(GID, [MEMBER], 'add')
	assert.deepEqual(outcomes, [{ jid: MEMBER, status: '200' }])
	assert.deepEqual(events, [{ name: 'group-participants.update', payload: { id: GID, participants: [MEMBER], action: 'add' } }])
	groups.dispose()
})
