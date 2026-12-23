// fix1862 (HB-795 addendum 138): the fresh-copy sync in
// emitCommunityUpdate copied subject/description/ephemeral/
// memberAddMode/joinApprovalMode but not announce/restrict,
// and a replaced subject kept the old author/stamp — a stale
// bulk then revived the pre-setting booleans and paired the
// new subject with an attribution nobody stated for it.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'

const X = '120363000000000001@g.us'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)
const communityNode = (subject, extraChildren = []) =>
	node(
		'community',
		{ id: X.split('@')[0], subject, s_o: '628111@s.whatsapp.net', s_t: '1700000000' },
		[node('parent'), ...extraChildren]
	)

const makeService = () => {
	const pending = []
	const port = {
		query(sent) {
			return new Promise((resolve) => pending.push({ sent, resolve }))
		},
		sendNode() {},
		onNode() {
			return () => {}
		},
		state() {
			return 'registered'
		},
		creds() {
			return undefined
		}
	}
	const communities = new CommunitiesService(port, new TypedBus())
	communities.start()
	const answerNext = (content) => pending.shift().resolve(iqResult(content))
	return { communities, pending, answerNext }
}

test('fix1862: setting + subject writes survive a stale bulk, attribution cleared', async () => {
	const { communities, pending, answerNext } = makeService()
	const base = communities.communityMetadata(X)
	answerNext([communityNode('Old')])
	const first = await base
	assert.equal(first.subjectAuthor, '628111@s.whatsapp.net')
	assert.equal(first.announce, false)

	const bulk = communities.communityFetchAllParticipating()
	const bulkPending = pending.shift()

	const announce = communities.communitySettingUpdate(X, 'announcement')
	answerNext([])
	await announce
	const locked = communities.communitySettingUpdate(X, 'locked')
	answerNext([])
	await locked
	const subject = communities.communityUpdateSubject(X, 'New')
	answerNext([])
	await subject

	bulkPending.resolve(iqResult([node('communities', {}, [communityNode('Old')])]))
	const data = await bulk
	assert.equal(data[X]?.subject, 'New')
	assert.equal(data[X]?.announce, true, 'the announcement setting syncs to the fresh copy')
	assert.equal(data[X]?.restrict, true, 'the locked setting syncs to the fresh copy')
	assert.equal(data[X]?.subjectAuthor, undefined, 'the new subject carries no old author')
	assert.equal(data[X]?.subjectSetAt, undefined, 'the new subject carries no old stamp')
	communities.dispose()
})

test('fix1862: a replaced description clears its old attribution in the fresh copy', async () => {
	const { communities, pending, answerNext } = makeService()
	const descriptionChild = node(
		'description',
		{ id: 'd1', participant: '628111@s.whatsapp.net', t: '1700000000' },
		[node('body', {}, new TextEncoder().encode('Lama'))]
	)
	const base = communities.communityMetadata(X)
	answerNext([communityNode('Old', [descriptionChild])])
	const first = await base
	assert.equal(first.description, 'Lama')
	assert.equal(first.descriptionAuthor, '628111@s.whatsapp.net')

	const bulk = communities.communityFetchAllParticipating()
	const bulkPending = pending.shift()

	// communityUpdateDescription reads metadata first, then writes.
	const update = communities.communityUpdateDescription(X, 'Baru')
	answerNext([communityNode('Old', [descriptionChild])])
	await new Promise((resolve) => setTimeout(resolve, 0))
	answerNext([])
	await update

	bulkPending.resolve(iqResult([node('communities', {}, [communityNode('Old', [descriptionChild])])]))
	const data = await bulk
	assert.equal(data[X]?.description, 'Baru')
	assert.equal(data[X]?.descriptionAuthor, undefined, 'the new description carries no old author')
	assert.equal(data[X]?.descriptionSetAt, undefined, 'the new description carries no old stamp')
	communities.dispose()
})
