// fix329-fix1348 — HB-1071 addendum 6: BoundedMap's
// default TTL clock was the wall clock, so a wall
// correction forward expired live entries early and
// one backward kept dead entries alive past their
// TTL. The default clock is now monotonic; an
// injected now keeps its own (epoch-domain) meaning.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('HB-1071 add. 6: a wall jump forward does not expire a live default-clock entry', () => {
	const realNow = Date.now
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 60_000 })
	map.set('a', 1)
	try {
		Date.now = () => realNow() + 3_600_000
		assert.equal(map.get('a'), 1, 'a one-hour wall correction forward leaves the entry live')
	} finally {
		Date.now = realNow
	}
})

test('HB-1071 add. 6: a wall jump backward does not extend a default-clock entry past its TTL', async () => {
	const realNow = Date.now
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 60 })
	map.set('a', 1)
	try {
		Date.now = () => realNow() - 3_600_000
		await sleep(150)
		assert.equal(map.get('a'), undefined, 'real elapsed time past the TTL expires the entry despite the backward jump')
	} finally {
		Date.now = realNow
	}
})

test('HB-1071 add. 6: an injected clock keeps its own meaning', () => {
	let wall = 1_000_000
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 1000, now: () => wall })
	map.set('a', 1)
	wall = 1_000_999
	assert.equal(map.get('a'), 1, 'alive just inside the injected TTL')
	wall = 1_001_000
	assert.equal(map.get('a'), undefined, 'expired at the injected TTL boundary')
})
