// fix321-groups-fresh-coalesce.test.mjs — 3.0.21 regression test
// (item 9, HB-795 addendum 41): a fresh getGroupMetadata fetch was
// never registered in metadataInFlight, so a normal caller arriving
// after the fresh fetch started still attached to the superseded
// older fetch and received its stale snapshot while the cache went
// on to hold the fresh one. Fully offline; deferred fake port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

const GID = '12345@g.us'

const groupNode = (subject) =>
	node('group', { id: '12345', subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
	])

const deferred = () => {
	let resolve
	const promise = new Promise((settle) => {
		resolve = settle
	})
	return { promise, resolve }
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

test('HB-795 add. 41: a caller arriving after a fresh fetch starts coalesces onto the fresh fetch', async () => {
	const answers = []
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: () => {
			const answer = deferred()
			answers.push(answer)
			return answer.promise
		}
	}
	const groups = new GroupsService(port)

	const staleCaller = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(answers.length, 1, 'the first fetch is in flight')

	const freshCaller = groups.getGroupMetadata(GID, { fresh: true })
	await flush()
	assert.equal(answers.length, 2, 'the fresh fetch sent its own query')

	// This caller arrives after the fresh fetch started: it must
	// attach to the fresh fetch, not the superseded one.
	const lateCaller = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(answers.length, 2, 'the late caller coalesced instead of querying')

	answers[1].resolve(iqResult([groupNode('FRESH')]))
	answers[0].resolve(iqResult([groupNode('STALE')]))

	assert.equal((await freshCaller).subject, 'FRESH')
	assert.equal((await lateCaller).subject, 'FRESH', 'the late caller received the fresh snapshot, not the superseded one')
	assert.equal((await staleCaller).subject, 'STALE', 'the superseded fetch keeps its own result for its caller')

	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'FRESH', 'the cache and the late caller agree')
	assert.equal(answers.length, 2, 'the cached read sent no further query')
	groups.dispose()
})
