// fix2394 (HB-939 addendum 3): a community invite code read
// from an <invite> child carrying a definitive refusal
// field was returned and emitted on revoke. The child now
// skips like an unrecorded one, so the callers take their
// communities/invalid-response verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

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

const invalidResponse = (err) => err && err.code === 'communities/invalid-response'

test('fix2394 control: a lawful invite child answers its code', async () => {
	const communities = new CommunitiesService(new FakePort(() => iqResult([inviteChild('AbC123', { error: 0 })])))
	assert.equal(await communities.communityInviteCode('12345@g.us'), 'AbC123')
	communities.dispose()
})

test('fix2394: a definitive invite child states no code', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }]) {
		const communities = new CommunitiesService(new FakePort(() => iqResult([inviteChild('AbC123', extra)])))
		await assert.rejects(communities.communityInviteCode('12345@g.us'), invalidResponse, JSON.stringify(extra))
		communities.dispose()
	}
})

test('fix2394: a definitive invite child is not emitted on revoke', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const communities = new CommunitiesService(new FakePort(() => iqResult([inviteChild('AbC123', { error: 'not issued' })])), bus)
	await assert.rejects(communities.communityRevokeInvite('12345@g.us'), invalidResponse)
	assert.ok(!JSON.stringify(events).includes('AbC123'))
	communities.dispose()
	bus.dispose()
})

test('fix2394 contrast: an error-only child states no code', async () => {
	const communities = new CommunitiesService(new FakePort(() => iqResult([node('invite', {}, undefined, { error: 'not issued' })])))
	await assert.rejects(communities.communityInviteCode('12345@g.us'), invalidResponse)
	communities.dispose()
})

test('fix2394: a lawful invite behind a definitive one still answers', async () => {
	const communities = new CommunitiesService(
		new FakePort(() => iqResult([inviteChild('Bad123', { acknowledged: false }), inviteChild('Good123')]))
	)
	assert.equal(await communities.communityInviteCode('12345@g.us'), 'Good123')
	communities.dispose()
})
