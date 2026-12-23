// fix311-1787 — HB-795 addendum 128: the metadata in-flight
// cap counted distinct ids, so repeated fresh fetches for
// one id departed without bound behind a hung port. The cap
// now counts flights actually running. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const X = '120363000000000001@g.us'

test('fix1787: repeated fresh fetches for one id stop at the in-flight cap', async () => {
	let queries = 0
	const port = {
		query() {
			queries += 1
			return new Promise(() => {})
		},
		sendNode() {},
		onNode() { return () => {} },
		state() { return 'registered' },
		creds() { return undefined }
	}
	const groups = new GroupsService(port, new TypedBus())
	groups.start()
	let rejected = 0
	const pending = []
	for (let i = 0; i < 200; i += 1) {
		pending.push(groups.getGroupMetadata(X, { fresh: true }).catch(() => {
			rejected += 1
		}))
	}

	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(queries, 64, 'only the capped number of flights depart')
	assert.equal(rejected, 136, 'the rest refuse structurally')
	groups.dispose()
	void pending
})
