// fix2393 (HB-939 addendum 2): an invite code read from an
// <invite> child carrying a definitive refusal field was
// returned and emitted on revoke. The child now skips like
// an unrecorded one, so the callers take their
// groups/invalid-response verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content, extra = {}) => ({
	tag,
	attrs,
	...(content !== undefined ? { content } : {}),
	...extra
})
const iqResult = (content) => node('iq', { type: 'result' }, content)
const inviteChild = (code, extra = {}) => node('invite', { code }, undefined, extra)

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

test('fix2393 control: a lawful invite child answers its code', async () => {
	const groups = new GroupsService(new FakePort(() => iqResult([inviteChild('AbC123', { error: '' })])))
	assert.equal(await groups.inviteCode('12345@g.us'), 'AbC123')
	groups.dispose()
})

test('fix2393: a definitive invite child states no code', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const groups = new GroupsService(new FakePort(() => iqResult([inviteChild('AbC123', extra)])))
		await assert.rejects(groups.inviteCode('12345@g.us'), invalidResponse, JSON.stringify(extra))
		groups.dispose()
	}
})

test('fix2393: a definitive invite child is not emitted on revoke', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const groups = new GroupsService(new FakePort(() => iqResult([inviteChild('AbC123', { error: 'not issued' })])), bus)
	await assert.rejects(groups.revokeInviteCode('12345@g.us'), invalidResponse)
	assert.ok(!JSON.stringify(events).includes('AbC123'))
	groups.dispose()
	bus.dispose()
})

test('fix2393 contrast: an error-only child states no code', async () => {
	const groups = new GroupsService(new FakePort(() => iqResult([node('invite', {}, undefined, { error: 'not issued' })])))
	await assert.rejects(groups.inviteCode('12345@g.us'), invalidResponse)
	groups.dispose()
})

test('fix2393: a lawful invite behind a definitive one still answers', async () => {
	const groups = new GroupsService(
		new FakePort(() => iqResult([inviteChild('Bad123', { acknowledged: false }), inviteChild('Good123')]))
	)
	assert.equal(await groups.inviteCode('12345@g.us'), 'Good123')
	groups.dispose()
})
