// fix1510 (HB-631 addendum 28): RecentMessageStore.get reads the host
// clock between taking its snapshot and acting on it, and the clock
// can reenter the store. Pre-fix, the stale snapshot was refreshed
// back into the map after a dispose-in-clock (resurrecting a
// credential the dispose meant to destroy), overwrote a replacement
// remembered during the reading, and dropped that fresh replacement
// under the stale entry's expiry verdict.
import assert from 'node:assert/strict'
import test from 'node:test'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const CHAT = '1234567890@s.whatsapp.net'
const msg = (marker) => ({ id: 'M1', chatId: CHAT, content: { marker } })

test('control: a plain clock returns the entry and keeps it', () => {
	const store = new RecentMessageStore({ capacity: 10, ttlMs: 60_000, now: () => 1_000_000 })
	store.remember(msg('old'))
	assert.equal(store.get(CHAT, 'M1')?.content?.marker, 'old')
	assert.equal(store.size, 1)
})

test('a dispose inside the clock reading leaves nothing to resurrect', () => {
	let store
	let armed = false
	store = new RecentMessageStore({
		capacity: 10,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				store.dispose()
			}

			return 1_000_000
		}
	})
	store.remember(msg('old'))
	armed = true
	assert.equal(store.get(CHAT, 'M1'), undefined)
	assert.equal(store.size, 0)
	store.start()
	assert.equal(store.size, 0)
	assert.equal(store.get(CHAT, 'M1'), undefined)
})

test('a replacement remembered during the clock reading wins', () => {
	let store
	let armed = false
	store = new RecentMessageStore({
		capacity: 10,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				store.remember(msg('new'))
			}

			return 1_000_000
		}
	})
	store.remember(msg('old'))
	armed = true
	assert.equal(store.get(CHAT, 'M1')?.content?.marker, 'new')
	assert.equal(store.get(CHAT, 'M1')?.content?.marker, 'new')
})

test('a clear inside the clock reading leaves the slot empty', () => {
	let store
	let armed = false
	store = new RecentMessageStore({
		capacity: 10,
		ttlMs: 60_000,
		now: () => {
			if (armed) {
				armed = false
				store.clear()
			}

			return 1_000_000
		}
	})
	store.remember(msg('old'))
	armed = true
	assert.equal(store.get(CHAT, 'M1'), undefined)
	assert.equal(store.size, 0)
})

test('an expired snapshot does not drop a fresh replacement', () => {
	let store
	let armed = false
	let clockValue = 1_000_000
	store = new RecentMessageStore({
		capacity: 10,
		ttlMs: 500,
		now: () => {
			if (armed) {
				armed = false
				store.remember(msg('new'))
			}

			return clockValue
		}
	})
	store.remember(msg('old'))
	clockValue = 1_001_000
	armed = true
	assert.equal(store.get(CHAT, 'M1'), undefined)
	assert.equal(store.get(CHAT, 'M1')?.content?.marker, 'new')
	assert.equal(store.size, 1)
})
