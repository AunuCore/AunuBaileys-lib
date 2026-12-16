// fix325-coord12-group-join-request.test.mjs — batch 3.0.25
// COORD12 item 373 (HB-1081 GAP): notifications emit
// group.join-request and GroupsService can switch
// joinApprovalMode on, but the host had no group surface to
// list or answer the requests — requestParticipantsList /
// Update and acceptInviteV4 / revokeInviteV4 existed only on
// the community service. They are now allocated on
// GroupsService over the shared parsers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode)
	}

	sendNode() {}
	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return undefined
	}
}

const GROUP = '120363000000000001@g.us'
const REQUESTER = '628111@s.whatsapp.net'
const OTHER = '628222@s.whatsapp.net'

const makeService = (responder) => {
	const port = new FakePort()
	port.responder = responder
	const bus = new TypedBus()
	const events = []
	bus.on('group-participants.update', (payload) => events.push(payload))
	return { port, events, service: new GroupsService(port, bus) }
}

test('item 373: requestParticipantsList reads the approval requests for a group', async () => {
	const { port, service } = makeService(() =>
		iqResult([
			node('membership_approval_requests', {}, [
				node('membership_approval_request', { jid: REQUESTER, request_time: '1700000000' }),
				node('membership_approval_request', { jid: OTHER })
			])
		])
	)
	const records = await service.requestParticipantsList(GROUP)
	assert.equal(port.queries[0].content[0].tag, 'membership_approval_requests')
	assert.deepEqual(
		records.map((record) => record.jid),
		[REQUESTER, OTHER]
	)
})

test('item 373: requestParticipantsUpdate approve sends membership_requests_action and emits the applied subset', async () => {
	const { port, events, service } = makeService(() =>
		iqResult([
			node('membership_requests_action', {}, [
				node('approve', {}, [
					node('participant', { jid: REQUESTER }),
					node('participant', { jid: OTHER, error: '403' })
				])
			])
		])
	)
	const outcomes = await service.requestParticipantsUpdate(GROUP, [REQUESTER, OTHER], 'approve')
	const sent = port.queries[0].content[0]
	assert.equal(sent.tag, 'membership_requests_action')
	assert.equal(sent.content[0].tag, 'approve')
	assert.deepEqual(
		outcomes.map((outcome) => [outcome.jid, outcome.status]),
		[
			[REQUESTER, '200'],
			[OTHER, '403']
		]
	)
	assert.equal(events.length, 1)
	assert.equal(events[0].id, GROUP)
	assert.deepEqual(events[0].participants, [REQUESTER])
	assert.equal(events[0].action, 'approve')
})

test('item 373: requestParticipantsUpdate reject earns outcomes but no roster event', async () => {
	const { events, service } = makeService(() =>
		iqResult([
			node('membership_requests_action', {}, [node('reject', {}, [node('participant', { jid: REQUESTER })])])
		])
	)
	const outcomes = await service.requestParticipantsUpdate(GROUP, [REQUESTER], 'reject')
	assert.deepEqual(outcomes, [{ jid: REQUESTER, status: '200' }])
	assert.deepEqual(events, [])
})

test('item 373 control: an unanswered participant earns a missing outcome, never a fabricated 200', async () => {
	const { service } = makeService(() =>
		iqResult([
			node('membership_requests_action', {}, [node('approve', {}, [node('participant', { jid: REQUESTER })])])
		])
	)
	const outcomes = await service.requestParticipantsUpdate(GROUP, [REQUESTER, OTHER], 'approve')
	assert.equal(outcomes.find((outcome) => outcome.jid === OTHER)?.status, 'missing')
})

test('item 373: acceptInviteV4 joins through the accept stanza and binds the answer sender', async () => {
	const { port, service } = makeService(() => iqResult([], { from: GROUP }))
	const joined = await service.acceptInviteV4(
		{ chat: REQUESTER },
		{ groupJid: GROUP, inviteCode: 'AbC123_-x', inviteExpiration: 1700000000 }
	)
	assert.equal(joined, GROUP)
	const accept = port.queries[0].content[0]
	assert.equal(accept.tag, 'accept')
	assert.equal(accept.attrs.code, 'AbC123_-x')
	assert.equal(accept.attrs.admin, REQUESTER)
	assert.equal(accept.attrs.expiration, '1700000000')
})

test('item 373 control: acceptInviteV4 refuses an answer naming another group with the recovery route', async () => {
	const { service } = makeService(() => iqResult([], { from: '120363000000000777@g.us' }))
	await assert.rejects(
		() => service.acceptInviteV4({ chat: REQUESTER }, { groupJid: GROUP, inviteCode: 'AbC123' }),
		(error) => error?.code === 'groups/invalid-response' && error?.context?.recovery === 'fetchAllParticipating'
	)
})

test('item 373: revokeInviteV4 sends the revoke stanza with the canonical invited jid', async () => {
	const { port, service } = makeService(() => iqResult([]))
	const result = await service.revokeInviteV4(GROUP, '628111:4@s.whatsapp.net')
	assert.equal(result, true)
	const revoke = port.queries[0].content[0]
	assert.equal(revoke.tag, 'revoke')
	assert.equal(revoke.content[0].attrs.jid, REQUESTER)
})

test('item 373 control: an unrecorded action refuses before any query departs', async () => {
	const { port, service } = makeService(() => iqResult([]))
	await assert.rejects(
		() => service.requestParticipantsUpdate(GROUP, [REQUESTER], 'bogus'),
		(error) => error?.code === 'service/invalid-request'
	)
	assert.equal(port.queries.length, 0)
})
