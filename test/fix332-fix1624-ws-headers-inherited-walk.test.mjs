// fix332-fix1624 — batch 3.0.32 item 56 (HB-982 addendum 194,
// run-3073): snapshotWsHeaders walked headers with for...in,
// enumerating inherited keys without bound — the 64-header cap
// counted only own keys, so a prototype carrying 5,000 keys was
// traversed whole. The snapshot now enumerates own keys only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { snapshotWsHeaders } from '../dist/esm/kernel/transport/ws-transport.js'

test('fix1624: inherited keys are not enumerated', () => {
	let descriptorCalls = 0
	const proto = new Proxy(
		{},
		{
			ownKeys: () => Array.from({ length: 5000 }, (_, i) => `x-inherited-${i}`),
			getOwnPropertyDescriptor: () => {
				descriptorCalls += 1
				return { enumerable: true, configurable: true }
			}
		}
	)
	const headers = Object.create(proto)
	headers['x-own'] = '1'
	const snapshot = snapshotWsHeaders(headers)
	assert.deepEqual(snapshot, { 'x-own': '1' }, 'only the own header is snapshotted')
	assert.ok(descriptorCalls < 10, `the inherited walk is bounded, saw ${descriptorCalls} descriptor calls`)
})

test('fix1624: inherited values are never copied', () => {
	const proto = { 'x-inherited': 'nope' }
	const headers = Object.create(proto)
	headers['x-own'] = 'yes'
	assert.deepEqual(snapshotWsHeaders(headers), { 'x-own': 'yes' })
})
