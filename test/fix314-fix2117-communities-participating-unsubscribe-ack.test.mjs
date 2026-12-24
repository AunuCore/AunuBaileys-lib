// fix2117 (HB-676 addendum 249): CommunitiesService.dispose
// emptied the participating-sync handle and settled the
// unsubscribe without judging its ack, so even a false/null
// (or definitive-record) refusal dropped the handle and a
// restart stacked a second handler over the leaked one. The
// ack is now judged: the handle is retained and start retries
// the release before subscribing fresh. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { CommunitiesService } from '../dist/esm/services/communities.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeCommunities = (ackRef) => {
	const participating = new Set()
	const port = {
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onParticipatingSync: (handler) => {
			participating.add(handler)
			return () => {
				const ack = ackRef.current
				if (ack === undefined) participating.delete(handler)
				return ack
			}
		}
	}
	return { communities: new CommunitiesService(port), participating }
}

for (const [label, ack] of [['false', false], ['null', null], ['acknowledged-false record', { acknowledged: false }], ['error record', { error: 'not released' }]]) {
	test(`fix2117: a participating unsubscribe ${label} ack retains the handle`, () => {
		const ackRef = { current: ack }
		const { communities, participating } = makeCommunities(ackRef)
		assert.equal(participating.size, 1)
		communities.dispose()
		assert.throws(() => communities.start(), (err) => err.code === 'service/invalid-request')
		assert.equal(participating.size, 1, 'no second participating handler stacked')
		ackRef.current = undefined
		communities.start()
		assert.equal(participating.size, 1, 'the retained handle released and one fresh handler stands')
		communities.dispose()
		assert.equal(participating.size, 0)
	})
}

test('fix2117: an async false ack retains the handle after settlement', async () => {
	const ackRef = { current: Promise.resolve(false) }
	const { communities, participating } = makeCommunities(ackRef)
	communities.dispose()
	await tick()
	assert.throws(() => communities.start(), (err) => err.code === 'service/invalid-request')
	assert.equal(participating.size, 1)
	await tick()
	ackRef.current = undefined
	communities.start()
	communities.dispose()
	assert.equal(participating.size, 0)
})

test('fix2117 control: a void ack releases and restart is clean', () => {
	const ackRef = { current: undefined }
	const { communities, participating } = makeCommunities(ackRef)
	communities.dispose()
	assert.equal(participating.size, 0)
	communities.start()
	assert.equal(participating.size, 1)
	communities.dispose()
	assert.equal(participating.size, 0)
})
