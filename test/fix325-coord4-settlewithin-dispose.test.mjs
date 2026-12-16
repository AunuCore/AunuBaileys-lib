// fix325-coord4-settlewithin-dispose.test.mjs — batch 3.0.25
// COORD4 item 292 (HB-798 addendum 3).
//
// settleWithin's bound timer survived dispose(): a
// never-settling version provider kept a ref'd timer armed
// until the full bound elapsed, so the host process could
// not exit after dispose() returned. Disposal must cut the
// bound race short and clear its timer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const timeoutCount = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length

const fakeSocket = () => ({
	events: { on: () => () => {} },
	connect: async () => {},
	end: async () => {}
})

test('item 292 / HB-798 add. 3: dispose clears the settleWithin bound timer of a never-settling provider', async () => {
	// Baseline is the minimum over two samples: a transient
	// runner timer expiring mid-test must not mask the
	// bound timer this test counts.
	await sleep(30)
	const baseline = Math.min(timeoutCount(), timeoutCount())
	let providerCalled = false
	const manager = createReconnectManager({
		connect: () => fakeSocket(),
		versionProvider: () => {
			providerCalled = true
			return new Promise(() => {})
		},
		versionTimeoutMs: 60_000,
		maxAttempts: 1
	})
	const started = manager.start()
	await sleep(30)
	assert.ok(providerCalled, 'the loop is parked on the never-settling provider bound')
	await manager.dispose()
	await started
	await sleep(30)
	assert.ok(timeoutCount() <= baseline, `no ref'd bound timer survives dispose (baseline ${baseline}, now ${timeoutCount()})`)
})

test('item 292 control: a settling provider leaves no timer either', async () => {
	await sleep(30)
	const baseline = Math.min(timeoutCount(), timeoutCount())
	const manager = createReconnectManager({
		connect: () => fakeSocket(),
		versionProvider: async () => [2, 3000, 1056665813],
		versionTimeoutMs: 60_000,
		maxAttempts: 1
	})
	const started = manager.start()
	await sleep(30)
	await manager.dispose()
	await started
	await sleep(30)
	assert.ok(timeoutCount() <= baseline, `no timer survives dispose (baseline ${baseline}, now ${timeoutCount()})`)
})
