// fix331-1545 — HB-1004 addendum 359: the retry
// authorization enumerated the alternates answer
// unbounded (500,000 yields for one verdict). The
// snapshot now examines a bounded count by guarded
// index.

import assert from 'node:assert/strict'
import test from 'node:test'

import { authorizeGroupHistoryRetry } from '../dist/esm/services/group-history.js'

const countingArray = (arr) => {
	let reads = 0
	const proxy = new Proxy(arr, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
			return Reflect.get(target, prop, receiver)
		}
	})
	return { proxy, reads: () => reads }
}

test('fix1545: a 500,000-entry alternates array is examined under the bound', () => {
	const huge = Array.from({ length: 500000 }, (_, i) => `628${i}@s.whatsapp.net`)
	const { proxy, reads } = countingArray(huge)
	const verdict = authorizeGroupHistoryRetry({
		requester: '628999@s.whatsapp.net',
		bundleRecipient: '628111@s.whatsapp.net',
		alternatesOf: () => proxy
	})
	assert.equal(verdict, false, 'the requester matches no examined alternate')
	assert.ok(reads() <= 64, `index reads stay bounded (got ${reads()})`)
})

test('fix1545: a matching alternate inside the bound still authorizes', () => {
	const verdict = authorizeGroupHistoryRetry({
		requester: '999@lid',
		bundleRecipient: '628111@s.whatsapp.net',
		alternatesOf: () => ['999@lid']
	})
	assert.equal(verdict, true)
})

test('fix1545 control: the recipient itself still authorizes with no alternates', () => {
	const verdict = authorizeGroupHistoryRetry({
		requester: '628111@s.whatsapp.net',
		bundleRecipient: '628111@s.whatsapp.net',
		alternatesOf: () => []
	})
	assert.equal(verdict, true)
})
