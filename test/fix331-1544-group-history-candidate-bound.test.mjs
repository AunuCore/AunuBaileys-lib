// fix331-1544 — HB-982 addendum 186: group-history
// candidate materialisation was unbounded (a 200,000-
// candidate array read whole for 100 selected) and a
// throwing index accessor escaped as a raw Error.

import assert from 'node:assert/strict'
import test from 'node:test'

import { selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const NOW = 1_800_000_000_000
const cand = (i, ts = NOW - 1000) => ({
	id: `m${i}`,
	participant: '628111@s.whatsapp.net',
	fromMe: false,
	timestampMs: ts,
	content: { text: 'hi' }
})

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

test('fix1544: a 200,000-candidate array is examined under the bound, not materialised whole', () => {
	const big = Array.from({ length: 200000 }, (_, i) => cand(i))
	const { proxy, reads } = countingArray(big)
	const selected = selectGroupHistoryMessages(proxy, NOW)
	assert.equal(selected.length, 100, 'the selection still answers its recorded cap')
	assert.ok(reads() <= 16384, `index reads stay bounded (got ${reads()})`)
})

test('fix1544: a throwing index accessor takes the structured verdict', () => {
	const evil = [cand(1), cand(2), cand(3)]
	Object.defineProperty(evil, '1', {
		get() {
			throw new Error('boom-index')
		}
	})
	assert.throws(
		() => selectGroupHistoryMessages(evil, NOW),
		(err) => err && err.code === 'group-history/invalid-input',
		'the accessor throw is structured, never a raw Error'
	)
})

test('fix1544 control: an ordinary selection is unchanged', () => {
	const selected = selectGroupHistoryMessages([cand(1), cand(2), cand(3, NOW - 40 * 24 * 3600 * 1000)], NOW)
	assert.deepEqual(
		selected.map((candidate) => candidate.id),
		['m1', 'm2']
	)
})
