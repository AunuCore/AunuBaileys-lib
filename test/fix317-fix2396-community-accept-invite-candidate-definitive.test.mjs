// fix2396 (HB-851 addendum 10): communityAcceptInvite took
// its joined verdict from a candidate carrying a
// definitive refusal field. The candidate now skips like
// an unrecorded one, so the recovery
// communities/invalid-response answers when none remains.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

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

const invalidResponse = (err) => err && err.code === 'communities/invalid-response'
const serviceWith = (children) => new CommunitiesService(new FakePort(() => iqResult(children)))

test('fix2396 control: a lawful candidate states the joined community', async () => {
	const communities = serviceWith([node('community', { jid: '12345@g.us' }, undefined, { error: '' })])
	assert.equal(await communities.communityAcceptInvite('AbC123'), '12345@g.us')
	communities.dispose()
})

test('fix2396: a definitive candidate states no join', async () => {
	for (const extra of [{ error: 'not joined' }, { acknowledged: false }]) {
		const communities = serviceWith([node('community', { jid: '12345@g.us' }, undefined, extra)])
		await assert.rejects(communities.communityAcceptInvite('AbC123'), invalidResponse, JSON.stringify(extra))
		communities.dispose()
	}
})

test('fix2396 contrast: an error-only candidate states no join', async () => {
	const communities = serviceWith([node('community', {}, undefined, { error: 'not joined' })])
	await assert.rejects(communities.communityAcceptInvite('AbC123'), invalidResponse)
	communities.dispose()
})

test('fix2396: a lawful candidate behind a definitive one still answers', async () => {
	const communities = serviceWith([
		node('community', { jid: '99999@g.us' }, undefined, { acknowledged: false }),
		node('community', { jid: '12345@g.us' })
	])
	assert.equal(await communities.communityAcceptInvite('AbC123'), '12345@g.us')
	communities.dispose()
})
