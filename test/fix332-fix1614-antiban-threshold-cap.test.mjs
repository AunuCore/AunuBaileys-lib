// fix332-fix1614 — batch 3.0.32 item 46 (HB-992 addendum 6,
// run-3073): antiBan.threshold accepted any positive safe
// integer — 1e15 silently disabled anti-ban for the life of
// the process, the one anti-ban numeric domain with no ceiling
// beside the codes cap. The threshold now caps at
// RECONNECT_ANTI_BAN_THRESHOLD_MAX.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RECONNECT_ANTI_BAN_THRESHOLD_MAX, createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const socket = () => ({
	events: { on: () => () => {} },
	connect: async () => {},
	end: async () => {}
})
const hasCode = (code) => (err) => err && err.code === code

test('fix1614: a threshold past the cap refuses structured at construction', () => {
	assert.throws(
		() => createReconnectManager({ connect: socket, antiBan: { threshold: 1e15 } }),
		hasCode('runtime/reconnect-invalid-options')
	)
	assert.throws(
		() => createReconnectManager({ connect: socket, antiBan: { threshold: RECONNECT_ANTI_BAN_THRESHOLD_MAX + 1 } }),
		hasCode('runtime/reconnect-invalid-options')
	)
})

test('fix1614: thresholds at and below the cap still construct', async () => {
	for (const threshold of [1, 3, RECONNECT_ANTI_BAN_THRESHOLD_MAX]) {
		const manager = createReconnectManager({ connect: socket, antiBan: { threshold } })
		await manager.dispose()
	}
})

test('fix1614: the codes cap control still refuses', () => {
	assert.throws(
		() => createReconnectManager({ connect: socket, antiBan: { codes: Array.from({ length: 33 }, (_, i) => 500 + i) } }),
		hasCode('runtime/reconnect-invalid-options')
	)
})
