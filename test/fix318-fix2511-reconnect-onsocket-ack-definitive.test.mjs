// fix2511 (HB-676 addendum 277): a definitive ack returned
// from the onSocket hook (acknowledged:false or a non-empty
// error/errors, sync or settled async) was discarded and
// the loop ran identical to the control. The ack now takes
// the connect/sleep judgement: a failed attempt, the socket
// never connected, the budget runs out. A throwing or
// rejecting hook stays isolated as before, and a primitive
// return (an arrow body answering push's length) is not an
// ack. Fully offline; fake sockets only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const runHook = async (onSocket) => {
	const counts = { factoryCalls: 0, connectCalls: 0, giveUps: [] }
	const manager = createReconnectManager({
		connect() {
			counts.factoryCalls += 1
			let closeHandler
			return {
				events: {
					on: (_event, handler) => {
						closeHandler = handler
						return () => {}
					}
				},
				connect: async () => {
					counts.connectCalls += 1
					queueMicrotask(() => closeHandler({ unexpected: true, code: 401 }))
				},
				end: async () => {}
			}
		},
		onSocket,
		onGiveUp: (code) => counts.giveUps.push(code),
		sleep: async () => {},
		maxAttempts: 2,
		antiBan: false
	})
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 300 && counts.giveUps.length === 0; i += 1) await tick()
	const result = { ...counts, attempts: manager.attempts, running: manager.running }
	await manager.dispose()
	return result
}

test('fix2511 control: a lawful hook ack keeps the 401 give-up path', async () => {
	for (const onSocket of [() => {}, () => 1, () => ({ acknowledged: true, error: '' })]) {
		assert.deepEqual(await runHook(onSocket), {
			factoryCalls: 1,
			connectCalls: 1,
			giveUps: [401],
			attempts: 1,
			running: false
		})
	}
})

test('fix2511 control: a throwing or rejecting hook stays isolated', async () => {
	for (const onSocket of [
		() => { throw new Error('hook') },
		async () => { throw new Error('hook') }
	]) {
		assert.deepEqual(await runHook(onSocket), {
			factoryCalls: 1,
			connectCalls: 1,
			giveUps: [401],
			attempts: 1,
			running: false
		})
	}
})

for (const [label, onSocket] of [
	['sync acknowledged-false', () => ({ acknowledged: false })],
	['sync error', () => ({ error: 'refused' })],
	['sync errors', () => ({ errors: ['refused'] })],
	['async acknowledged-false', async () => ({ acknowledged: false })],
	['async error', async () => ({ error: 'refused' })]
]) {
	test(`fix2511: onSocket ${label} ack is a failed attempt, never connected`, async () => {
		assert.deepEqual(await runHook(onSocket), {
			factoryCalls: 2,
			connectCalls: 0,
			giveUps: [undefined],
			attempts: 2,
			running: false
		})
	})
}
