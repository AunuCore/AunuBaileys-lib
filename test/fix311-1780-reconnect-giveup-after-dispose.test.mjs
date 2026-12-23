// fix1780 (HB-698 addendum 60): a connected cycle whose budget
// verdict waits for the backoff wait fired onGiveUp after dispose()
// won the wait race — the running/generation check sat after the
// verdict. The check now runs immediately after the wait.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('fix1780: dispose during the backoff wait suppresses the budget give-up', async () => {
	let giveUps = 0
	let releaseSleep
	let sleepStarted = false
	const manager = createReconnectManager({
		connect: () => {
			const closeHandlers = new Set()
			const socket = {
				events: {
					on: (event, handler) => {
						if (event === 'close') {
							closeHandlers.add(handler)
						}

						return () => closeHandlers.delete(handler)
					}
				},
				connect: () => {
					for (const handler of [...closeHandlers]) {
						handler({ unexpected: true, code: 408 })
					}

					return Promise.resolve()
				},
				end: () => Promise.resolve()
			}
			return socket
		},
		sleep: () => {
			sleepStarted = true
			return new Promise((resolve) => {
				releaseSleep = resolve
			})
		},
		maxAttempts: 1,
		antiBan: false,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 50 && !sleepStarted; i += 1) {
		await tick()
	}

	assert.equal(sleepStarted, true, 'the cycle reached the backoff wait')
	await manager.dispose()
	await tick()
	await tick()
	assert.equal(giveUps, 0, 'onGiveUp must not fire from a disposed manager')
	releaseSleep?.()
})
