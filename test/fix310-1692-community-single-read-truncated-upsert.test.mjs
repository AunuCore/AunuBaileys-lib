// fix310-1692-community-single-read-truncated-upsert.test.mjs
// — HB-897 addendum 18 (batch 3.1.0 G3 item 24): a
// single community read discarded the truncation
// verdict, upserting and fresh-storing a roster the
// storage cap had cut as a complete record. The read
// (and the create paths) now withhold the upsert and
// the fresh copy when truncated; the return value
// keeps the record. Fully offline.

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
const participantsOf = (count) =>
	Array.from({ length: count }, (_, i) => node('participant', { jid: `628${100000 + i}@s.whatsapp.net` }))

const makeRig = (answer) => {
	const port = {
		async query() {
			return answer()
		},
		sendNode() {},
		onNode() { return () => {} },
		state() { return 'registered' },
		creds() { return undefined }
	}
	const bus = new TypedBus()
	const seen = { upserts: [], invalidations: 0 }
	bus.on('groups.upsert', (payload) => {
		seen.upserts.push(payload.groups[0])
	})
	bus.on('group-participants.update', () => {
		seen.invalidations += 1
	})
	return { seen, communities: new CommunitiesService(port, bus) }
}

test('fix1692: a truncated single read returns the record but earns no upsert', async () => {
	const { seen, communities } = makeRig(() =>
		iqResult([node('community', { id: X.split('@')[0], subject: 'S', size: '2000' }, [node('parent'), ...participantsOf(2000)])])
	)
	communities.start()
	const data = await communities.communityMetadata(X)
	assert.equal(data.participants.length, 1024, 'the caller still receives the best answer')
	assert.equal(data.size, 2000)
	assert.equal(seen.upserts.length, 0, 'the partial roster is not upserted as a complete record')
	assert.ok(seen.invalidations > 0, 'the invalidation still names the id so the next read refetches whole')
	communities.dispose()
})

test('fix1692: control — a complete single read still upserts', async () => {
	const { seen, communities } = makeRig(() =>
		iqResult([node('community', { id: X.split('@')[0], subject: 'S', size: '2' }, [node('parent'), ...participantsOf(2)])])
	)
	communities.start()
	const data = await communities.communityMetadata(X)
	assert.equal(data.participants.length, 2)
	assert.equal(seen.upserts.length, 1, 'a whole roster publishes as before')
	assert.equal(seen.upserts[0].participants.length, 2)
	communities.dispose()
})

test('fix1692: a truncated create roster earns no upsert either', async () => {
	const { seen, communities } = makeRig(() =>
		iqResult([node('group', { id: X.split('@')[0], subject: 'S', size: '2000' }, participantsOf(2000))])
	)
	communities.start()
	const data = await communities.communityCreate('S')
	assert.equal(data.participants.length, 1024, 'the create still returns its record')
	assert.equal(seen.upserts.length, 0, 'the truncated create roster is withheld from the upsert')
	communities.dispose()
})
