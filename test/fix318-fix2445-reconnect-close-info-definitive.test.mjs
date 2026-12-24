// fix2445 (HB-791 addendum 5): a lawful close info carrying
// definitive failure fields (acknowledged:false or a
// non-empty error/errors) beside code 401 still gave up
// terminal identical to the control. The info is now
// ignored on the same path the error-only info already
// took: no code, no give-up, the loop retries inside its
// budget. Fully offline; fake sockets only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const runClose = async (info) => {
	const giveUps = []
	const manager = createReconnectManager({
		connect() {
			let closeHandler
			return {
				events: {
					on: (_event, handler) => {
						closeHandler = handler
						return () => {}
					}
				},
				connect: async () => {
					queueMicrotask(() => closeHandler(info))
				},
				end: async () => {}
			}
		},
		onGiveUp: (code) => giveUps.push(code),
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && giveUps.length === 0; i += 1) await tick()
	const result = { attempts: manager.attempts, running: manager.running, giveUps: [...giveUps] }
	await manager.dispose()
	return result
}

test('fix2445 control: a lawful 401 close gives up terminal at once', async () => {
	assert.deepEqual(await runClose({ unexpected: true, code: 401 }), {
		attempts: 1,
		running: false,
		giveUps: [401]
	})
})

for (const [label, info] of [
	['401 + error', { unexpected: true, code: 401, error: 'refused' }],
	['401 + acknowledged-false', { unexpected: true, code: 401, acknowledged: false }],
	['401 + errors', { unexpected: true, code: 401, errors: ['refused'] }],
	['deliberate close + error', { unexpected: false, code: 401, error: 'refused' }],
	['error-only contrast', { error: 'refused' }]
]) {
	test(`fix2445: ${label} info is ignored, the loop retries to budget`, async () => {
		assert.deepEqual(await runClose(info), {
			attempts: 2,
			running: false,
			giveUps: [undefined]
		})
	})
}
