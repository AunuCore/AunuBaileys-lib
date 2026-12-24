// fix2395 (HB-851 addendum 9): acceptInvite and
// acceptInviteWithStatus took their joined/pending verdict
// and JID from a candidate carrying a definitive refusal
// field. The candidate now skips like an unrecorded one,
// so the recovery groups/invalid-response answers when
// none remains. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})
const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor(responder) {
		this.responder = responder
		this.queries = []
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
}

const invalidResponse = (err) => err && err.code === 'groups/invalid-response'
const serviceWith = (children) => new GroupsService(new FakePort(() => iqResult(children)))

test('fix2395 control: lawful candidates state joined and pending', async () => {
	const joined = serviceWith([node('group', { jid: '12345@g.us' }, undefined, { error: '' })])
	assert.equal(await joined.acceptInvite('AbC123'), '12345@g.us')
	assert.deepEqual(await joined.acceptInviteWithStatus('AbC123'), { status: 'joined', jid: '12345@g.us' })
	joined.dispose()

	const pending = serviceWith([node('membership_approval_request', { jid: '12345@g.us' })])
	assert.deepEqual(await pending.acceptInviteWithStatus('AbC123'), { status: 'pending', jid: '12345@g.us' })
	pending.dispose()
})

test('fix2395: a definitive group candidate states no join', async () => {
	for (const extra of [{ error: 'not joined' }, { acknowledged: false }]) {
		const groups = serviceWith([node('group', { jid: '12345@g.us' }, undefined, extra)])
		await assert.rejects(groups.acceptInvite('AbC123'), invalidResponse, JSON.stringify(extra))
		await assert.rejects(groups.acceptInviteWithStatus('AbC123'), invalidResponse, JSON.stringify(extra))
		groups.dispose()
	}
})

test('fix2395: a definitive jid-less candidate states no verdict', async () => {
	const joined = serviceWith([node('group', {}, undefined, { error: 'not joined' })])
	await assert.rejects(joined.acceptInviteWithStatus('AbC123'), invalidResponse)
	joined.dispose()

	const pending = serviceWith([node('membership_approval_request', {}, undefined, { acknowledged: false })])
	await assert.rejects(pending.acceptInviteWithStatus('AbC123'), invalidResponse)
	pending.dispose()
})

test('fix2395: a definitive approval candidate states no pending verdict', async () => {
	const groups = serviceWith([node('membership_approval_request', { jid: '12345@g.us' }, undefined, { error: 'not pending' })])
	await assert.rejects(groups.acceptInviteWithStatus('AbC123'), invalidResponse)
	groups.dispose()
})

test('fix2395 contrast: an error-only candidate states no join', async () => {
	const groups = serviceWith([node('group', {}, undefined, { error: 'not joined' })])
	await assert.rejects(groups.acceptInvite('AbC123'), invalidResponse)
	groups.dispose()
})

test('fix2395: a lawful candidate behind a definitive one still answers', async () => {
	const groups = serviceWith([
		node('group', { jid: '99999@g.us' }, undefined, { acknowledged: false }),
		node('group', { jid: '12345@g.us' })
	])
	assert.equal(await groups.acceptInvite('AbC123'), '12345@g.us')
	groups.dispose()
})
