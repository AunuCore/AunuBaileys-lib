// fix1863 (HB-795 addendum 139): communityLeave removed
// the fresh copy and emitted the remove, but left the id in
// seenCommunityIds — the next complete bulk treated the
// already-left id as a fresh departure and emitted the same
// remove a second time. Fully offline.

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

const makeService = () => {
	const bus = new TypedBus()
	const removes = []
	bus.on('group-participants.update', (event) => {
		if (event.action === 'remove') removes.push(event.id)
	})
	const port = {
		async query(sent) {
			const childTag = sent.content?.[0]?.tag
			if (childTag === 'participating') {
				return node('iq', { type: 'result' }, [node('communities', {}, [])])
			}
			if (childTag === 'leave') {
				return node('iq', { type: 'result' }, [])
			}
			return node('iq', { type: 'result' }, [
				node('community', { id: X.split('@')[0], subject: 'Halo' }, [node('parent')])
			])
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
	const communities = new CommunitiesService(port, bus)
	communities.start()
	return { communities, removes }
}

test('fix1863: leave then an absent bulk announces the departure once', async () => {
	const { communities, removes } = makeService()
	await communities.communityMetadata(X)
	await communities.communityLeave(X)
	assert.deepEqual(removes, [X], 'the leave announces the remove')
	await communities.communityFetchAllParticipating()
	assert.deepEqual(removes, [X], 'the absent bulk does not announce it again')
	await communities.communityFetchAllParticipating()
	assert.deepEqual(removes, [X])
	communities.dispose()
})

test('fix1863 control: without a leave, an absent bulk announces the departure once', async () => {
	const { communities, removes } = makeService()
	await communities.communityMetadata(X)
	await communities.communityFetchAllParticipating()
	assert.deepEqual(removes, [X])
	await communities.communityFetchAllParticipating()
	assert.deepEqual(removes, [X], 'the second absent bulk stays silent')
	communities.dispose()
})
