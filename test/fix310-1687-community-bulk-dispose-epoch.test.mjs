// fix310-1687-community-bulk-dispose-epoch.test.mjs —
// HB-795 addendum 120 (batch 3.1.0 G3 item 19): a
// community bulk sent before dispose resolved after the
// restart and stored its pre-dispose records as the new
// lifecycle's fresh copies, so the post-restart bulk
// served the stale snapshot as its own answer. The
// stale guard now carries the lifecycle epoch and
// dispose clears the seen/seq/fresh state. Fully
// offline.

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
const communityNode = (subject) => node('community', { id: X.split('@')[0], subject }, [node('parent')])
const bulkAnswer = (subject) => iqResult([node('communities', {}, [communityNode(subject)])])

const makeRig = () => {
	const pending = []
	const port = {
		query(sent) {
			return new Promise((resolve) => pending.push({ sent, resolve }))
		},
		sendNode() {},
		onNode() { return () => {} },
		state() { return 'registered' },
		creds() { return undefined }
	}
	return { pending, communities: new CommunitiesService(port, new TypedBus()) }
}

test('fix1687: a pre-dispose bulk resolving after restart cannot stale the post-restart bulk', async () => {
	const { pending, communities } = makeRig()
	communities.start()
	const first = communities.communityFetchAllParticipating()
	const firstPending = pending.shift()
	communities.dispose()
	communities.start()
	const second = communities.communityFetchAllParticipating()
	const secondPending = pending.shift()
	firstPending.resolve(bulkAnswer('OLD'))
	const firstData = await first
	assert.equal(firstData[X], undefined, 'the pre-dispose record is stale in the new lifecycle and leaves the return')
	secondPending.resolve(bulkAnswer('NEW'))
	const secondData = await second
	assert.equal(secondData[X]?.subject, 'NEW', 'the post-restart bulk answers its own server record')
	communities.dispose()
})

test('fix1687: control — a bulk completing before the next is sent still wins in order', async () => {
	const { pending, communities } = makeRig()
	communities.start()
	const first = communities.communityFetchAllParticipating()
	pending.shift().resolve(bulkAnswer('OLD'))
	await first
	const second = communities.communityFetchAllParticipating()
	pending.shift().resolve(bulkAnswer('NEW'))
	const data = await second
	assert.equal(data[X]?.subject, 'NEW')
	communities.dispose()
})
