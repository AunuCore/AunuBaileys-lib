// fix1965 (HB-988 addendum 9): the exported terminal-code set
// was the live set isTerminalClose read, so mutating it
// rewrote the logout verdict process-wide. The export is now
// a defensive copy. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RECONNECT_TERMINAL_CLOSE_CODES, createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const runClose = async (code) => {
	let factoryCalls = 0
	let giveUps = 0
	const manager = createReconnectManager({
		connect() {
			factoryCalls += 1
			const handlers = new Set()
			return {
				events: {
					on: (_tag, handler) => {
						handlers.add(handler)
						queueMicrotask(() => {
							for (const h of [...handlers]) h({ unexpected: true, code })
						})
						return () => handlers.delete(handler)
					}
				},
				connect: async () => {},
				end: async () => {}
			}
		},
		onGiveUp() { giveUps += 1 },
		sleep: async () => {},
		maxAttempts: 3,
		antiBan: false
	})
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && giveUps === 0; i += 1) await tick()
	const result = { factoryCalls, giveUps, running: manager.running }
	await manager.dispose()
	return result
}

test('fix1965: mutating the exported set does not rewrite the verdict', async () => {
	assert.deepEqual([...RECONNECT_TERMINAL_CLOSE_CODES].sort((a, b) => a - b), [401, 403, 411, 440])
	RECONNECT_TERMINAL_CLOSE_CODES.delete(401)
	RECONNECT_TERMINAL_CLOSE_CODES.add(515)
	try {
		const terminal = await runClose(401)
		assert.equal(terminal.factoryCalls, 1, '401 still gives up at once')
		assert.equal(terminal.giveUps, 1)
	} finally {
		RECONNECT_TERMINAL_CLOSE_CODES.add(401)
		RECONNECT_TERMINAL_CLOSE_CODES.delete(515)
	}
})

test('fix1965 control: a transient close still reconnects within budget', async () => {
	const result = await runClose(500)
	assert.equal(result.factoryCalls, 3)
	assert.equal(result.giveUps, 1)
})
