// fix1945 (HB-676 addendum 200): teardownSocket discarded the
// unsubscribe ack and dropped the only handle, so a refused
// release leaked the close handler past dispose. The ack is
// judged, retried once, and retained for the next teardown.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const until = async (cond) => {
	for (let i = 0; i < 300 && !cond(); i += 1) await tick()
	assert.ok(cond(), 'condition reached')
}

const makeManager = (unsubAcks) => {
	const sockets = []
	let unsubCalls = 0
	const manager = createReconnectManager({
		connect() {
			const socket = {
				handlers: new Set(),
				events: {
					on: (_tag, handler) => {
						socket.handlers.add(handler)
						return () => {
							unsubCalls += 1
							const ack = sockets.length === 1 ? unsubAcks[unsubCalls - 1] : undefined
							if (ack === undefined) socket.handlers.delete(handler)
							return ack
						}
					}
				},
				connect: async () => {},
				end: async () => {},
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
	return { manager, sockets, unsubCalls: () => unsubCalls }
}

for (const ack of [false, null, 0, []]) {
	test(`fix1945: a refused unsubscribe ack (${String(ack)}) is retried and releases`, async () => {
		const { manager, sockets, unsubCalls } = makeManager([ack, undefined])
		await manager.start()
		sockets[0].close()
		await until(() => sockets.length === 2)
		assert.equal(unsubCalls(), 2, 'the refused release was retried once')
		assert.equal(sockets[0].handlers.size, 0, 'the handler detached')
		await manager.dispose()
	})
}

test('fix1945: a persistent refusal retains the handle for dispose', async () => {
	const { manager, sockets, unsubCalls } = makeManager([false, false, undefined])
	await manager.start()
	sockets[0].close()
	await until(() => sockets.length === 2)
	assert.equal(sockets[0].handlers.size, 1, 'still registered after two refusals')
	await manager.dispose()
	assert.ok(unsubCalls() >= 3, 'dispose retried the retained handle')
	assert.equal(sockets[0].handlers.size, 0)
})

test('fix1945 control: a void unsubscribe ack releases once', async () => {
	const { manager, sockets, unsubCalls } = makeManager([undefined])
	await manager.start()
	sockets[0].close()
	await until(() => sockets.length === 2)
	assert.equal(unsubCalls(), 1)
	assert.equal(sockets[0].handlers.size, 0)
	await manager.dispose()
})
