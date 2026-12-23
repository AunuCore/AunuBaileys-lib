// fix310-1690-community-mutator-epoch-state-gate.test.mjs
// — HB-795 addendum 121 (batch 3.1.0 G3 item 22): a
// community mutator resolving after a dispose -> start
// cycle executed its state effects (sequence bump,
// fresh-copy mutation) in the new lifecycle while its
// emit was correctly dropped, so the next bulk served
// the pre-dispose values as current. The state effects
// now take the emit's epoch gate. Fully offline.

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

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

const runScenario = async (mutatorResolvesBeforeBulk) => {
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
	const communities = new CommunitiesService(port, new TypedBus())
	communities.start()
	const base = communities.communityMetadata(X)
	pending.shift().resolve(iqResult([communityNode('BASE')]))
	await base
	const mutator = settle(communities.communityUpdateSubject(X, 'OLD'))
	const mutatorPending = pending.shift()
	communities.dispose()
	communities.start()
	const fresh = communities.communityMetadata(X)
	pending.shift().resolve(iqResult([communityNode('NEW')]))
	await fresh
	if (mutatorResolvesBeforeBulk) {
		mutatorPending.resolve(iqResult([]))
		await mutator
	}
	const bulk = communities.communityFetchAllParticipating()
	const bulkPending = pending.shift()
	if (!mutatorResolvesBeforeBulk) {
		mutatorPending.resolve(iqResult([]))
		await mutator
	}
	bulkPending.resolve(iqResult([node('communities', {}, [communityNode('NEW2')])]))
	const data = await bulk
	communities.dispose()
	return data[X]?.subject
}

test('fix1690: a pre-dispose mutator resolving after the bulk is sent cannot regress the bulk answer', async () => {
	assert.equal(await runScenario(false), 'NEW2', 'the bulk serves its own server record, not the pre-dispose mutation')
})

test('fix1690: control — the mutator resolving before the bulk is sent is equally inert', async () => {
	assert.equal(await runScenario(true), 'NEW2')
})
