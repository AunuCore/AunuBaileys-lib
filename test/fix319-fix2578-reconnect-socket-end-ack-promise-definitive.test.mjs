// fix2578 (HB-676 addendum 287): a lawful ack inside a
// socket.end Promise carrying a definitive refusal field
// on the Promise object itself read as a landed end, so
// no retry ran — the settled ack was judged (fix1943),
// the carrier was not. It now retries once, like the
// error-only ack already did. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const until = async (cond) => {
	for (let i = 0; i < 300 && !cond(); i += 1) await tick()
	assert.ok(cond(), 'condition reached')
}

// endAcks[i] is what the first socket's (i+1)-th end()
// answers; the replacement socket ends lawfully.
const makeManager = (endAcks) => {
	const sockets = []
	const manager = createReconnectManager({
		connect() {
			const socket = {
				endCalls: 0,
				handlers: new Set(),
				events: {
					on: (_tag, handler) => {
						socket.handlers.add(handler)
						return () => socket.handlers.delete(handler)
					}
				},
				connect: async () => {},
				end: () => {
					socket.endCalls += 1
					return sockets.length === 1 ? endAcks[socket.endCalls - 1] : undefined
				},
				close() {
					for (const handler of [...socket.handlers]) handler({ unexpected: true, code: 500 })
				}
			}
			sockets.push(socket)
			return socket
		},
		sleep: async () => {},
		maxAttempts: 5,
		antiBan: false
	})
	return { manager, sockets }
}

const runClose = async (endAcks) => {
	const { manager, sockets } = makeManager(endAcks)
	await manager.start()
	sockets[0].close()
	await until(() => sockets.length === 2)
	const endCalls = sockets[0].endCalls
	await manager.dispose()
	return endCalls
}

for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
	test(`fix2578: a definitive end ack Promise (${JSON.stringify(extra)}) is retried before the replacement`, async () => {
		assert.equal(await runClose([definitive(undefined, extra), undefined]), 2)
	})
}

test('fix2578 contrast: an error-only end ack is retried before the replacement', async () => {
	assert.equal(await runClose([Promise.resolve({ error: 'refused' }), undefined]), 2)
})

test('fix2578 control: an end ack Promise with empty error spellings ends exactly once', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		assert.equal(await runClose([definitive(undefined, extra)]), 1)
	}
})
