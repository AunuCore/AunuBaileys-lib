// fix327-c2-identity-bounded.test.mjs — batch 3.0.27 cluster C2
// items 24 (HB-759 add. 6, fix1090), 25 (HB-907 add. 4, fix1091)
// and 31 (HB-1027 add. 8, fix1097).
//
// fix1090: BoundedMap clear()+refill inside the eviction hook left
// stale suppression behind — the next eviction was never notified.
// fix1091: MemoryCredsStore.loadPairingWindow returned a far-future
// start verbatim after a clock rollback, unlike its save domain.
// fix1097: USER_PART_PATTERN accepted user part "0", so a poisoned
// mapping rewrote PN-only content to a dead address.
// Trials fail without the fixes; controls pin valid paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap, resolveOutboundAddress } from '../dist/esm/identity/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

test('fix1090 (HB-759 add. 6): clear+refill inside the hook does not suppress the next eviction notice', () => {
	const notices = []
	let map
	map = new BoundedMap({
		maxEntries: 2,
		onEvict: (key) => {
			notices.push(key)
			if (key === 'a') {
				map.clear()
				map.set('x', 10)
				map.set('y', 20)
			}
		}
	})
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	assert.deepEqual(notices, ['a'])
	// Reusing the freed key with its evicted value evicts x; the stale
	// pre-clear batch must not read this as a rescue hop.
	map.set('a', 1)
	assert.deepEqual(notices, ['a', 'x'], 'the eviction of x is notified')
})

test('fix1090 control: a rescue hop after a delivered batch stays suppressed', () => {
	const notices = []
	let map
	map = new BoundedMap({
		maxEntries: 2,
		onEvict: (key, value) => {
			notices.push(key)
			if (key === 'a') {
				map.set('a', value)
			}
		}
	})
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	assert.deepEqual(notices, ['a'], 'the rescue cascade delivers one notice, not a ping-pong')
})

test('fix1091 (HB-907 add. 4): a far-future pairing window start is refused at load after clock rollback', async () => {
	const store = new MemoryCredsStore()
	const realNow = Date.now
	const t0 = 1_700_000_000_000
	try {
		Date.now = () => t0
		await store.savePairingWindow({ attempts: 2, windowStartedAt: t0 })
		assert.deepEqual(await store.loadPairingWindow(), { attempts: 2, windowStartedAt: t0 })
		// The clock rolls back ten minutes: the stored start is now
		// far-future, a shape save refuses — load must refuse it too.
		Date.now = () => t0 - 10 * 60_000
		assert.equal(await codeOf(() => store.loadPairingWindow()), 'session/bad-pairing-window')
	} finally {
		Date.now = realNow
	}
})

test('fix1097 (HB-1027 add. 8): user part "0" is not a linkable address', () => {
	const map = new IdentityMap()
	assert.throws(
		() => map.link('0@s.whatsapp.net', '9001@lid'),
		(err) => err && err.code === 'identity/invalid-link'
	)
	assert.throws(
		() => map.link('628111@s.whatsapp.net', '0@lid'),
		(err) => err && err.code === 'identity/invalid-link'
	)
	assert.equal(map.pnFor('9001@lid'), undefined)
})

test('fix1097 (HB-1027 add. 8): a "0" alt claim cannot divert PN-only content to a dead address', () => {
	const map = new IdentityMap()
	assert.throws(
		() => map.linkAltClaim('0@s.whatsapp.net', '9001@lid'),
		(err) => err && err.code === 'identity/invalid-link'
	)
	const decision = resolveOutboundAddress({ address: '9001@lid', contentKind: 'interactive' })
	assert.equal(decision.held, true, 'PN-only content for an unmapped LID stays held')
})

test('fix1097 control: ordinary user parts still link and resolve', () => {
	const map = new IdentityMap()
	map.link('628111@s.whatsapp.net', '9001@lid')
	assert.equal(map.pnFor('9001@lid'), '628111@s.whatsapp.net')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '9001@lid')
})
