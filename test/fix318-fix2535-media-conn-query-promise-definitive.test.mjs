// fix2535 (HB-609 addendum 169): a lawful media_conn node
// inside a query Promise carrying a definitive refusal field
// installed its auth and hosts into the cache. The query
// answer Promise is judged before adoption (the fix2533 root
// in the iq layer), so the refusal takes the
// iq/invalid-response verdict a definitive node takes and
// nothing is cached. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const node = (tag, attrs = {}, content, extra = {}) => {
	const built = { tag, attrs, ...extra }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const lawfulAnswer = () =>
	node('iq', { type: 'result' }, [
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'seed.example.test' })])
	])
const serviceWithQuery = (query) =>
	new MediaService({ query, onNode: () => () => {}, sendNode: () => {} }, undefined, {})
const hasCode = (code) => (err) => err && err.code === code

test('fix2535 control: a lawful answer Promise with empty refusal fields installs auth and hosts', async () => {
	const media = serviceWithQuery(() => {
		const answer = Promise.resolve(lawfulAnswer())
		answer.error = ''
		answer.errors = []
		answer.acknowledged = true
		return answer
	})
	const info = await media.refreshMediaConn(true)
	assert.equal(info.auth, 'auth-token')
	assert.deepEqual(
		info.hosts.map((entry) => entry.hostname),
		['seed.example.test']
	)
})

test('fix2535: a definitive answer Promise refuses and caches nothing', async () => {
	for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
		let queries = 0
		const media = serviceWithQuery(() => {
			queries += 1
			if (queries === 1) {
				return Object.assign(Promise.resolve(lawfulAnswer()), extra)
			}

			return Promise.resolve(lawfulAnswer())
		})
		await assert.rejects(() => media.refreshMediaConn(true), hasCode('iq/invalid-response'), JSON.stringify(extra))
		const info = await media.refreshMediaConn(false)
		assert.equal(info.auth, 'auth-token', 'nothing refused was cached; the next read refetches')
		assert.equal(queries, 2)
	}
})

test('fix2535 contrast: a definitive answer node refuses the same way', async () => {
	const media = serviceWithQuery(async () => ({ ...lawfulAnswer(), acknowledged: false }))
	await assert.rejects(() => media.refreshMediaConn(true), hasCode('iq/invalid-response'))
})
