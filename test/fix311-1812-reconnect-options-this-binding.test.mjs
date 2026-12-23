// fix1812 (HB-775 addendum 12): ReconnectManager snapshotted the
// host callbacks into a fresh internal options object, so method
// callbacks ran with that snapshot as `this` — state accumulated
// where the host could not see it, and an isLoggedOutClose reading
// its code list from options always answered false. Callbacks are
// bound to the host options object at snapshot time.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('fix1812: reconnect callbacks run with the host options as this', async () => {
	const options = {
		now() {
			this.nows = (this.nows ?? 0) + 1
			return Date.now()
		},
		versionProvider() {
			this.versions = (this.versions ?? 0) + 1
			return Promise.resolve([2, 3000, 1056665813])
		},
		connect() {
			this.connects = (this.connects ?? 0) + 1
			const closeHandlers = new Set()
			return {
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
						handler({ unexpected: true, code: 401 })
					}

					return Promise.resolve()
				},
				end: () => Promise.resolve()
			}
		},
		onSocket() {
			this.sockets = (this.sockets ?? 0) + 1
		},
		isLoggedOutClose(info) {
			this.predicates = (this.predicates ?? 0) + 1
			return (this.codes ??= [401]).includes(info.code)
		},
		sleep() {
			this.sleeps = (this.sleeps ?? 0) + 1
			return Promise.resolve()
		},
		onWaiting() {
			this.waitings = (this.waitings ?? 0) + 1
		},
		onGiveUp() {
			this.giveUps = (this.giveUps ?? 0) + 1
		},
		antiBan: false
	}
	const manager = createReconnectManager(options)
	const started = manager.start()
	started.catch(() => {})
	for (let i = 0; i < 100 && (options.giveUps ?? 0) === 0; i += 1) {
		await tick()
	}

	assert.equal(options.connects, 1)
	assert.equal(options.versions, 1)
	assert.equal(options.sockets, 1)
	assert.equal(options.predicates, 1, 'the predicate read its code list from options')
	assert.equal(options.giveUps, 1, 'the logged-out close gave up instead of reconnecting')
	assert.equal(manager.attempts, 1)
	await manager.dispose()
})
