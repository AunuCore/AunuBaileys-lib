// fix1943 (HB-676 addendum 198): endQuietly discarded the end
// ack, so a socket answering false/null stayed live under its
// replacement and the once-guard made the refusal permanent.
// The ack is judged, retried once, and a persistent refusal
// unmarks the socket. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const until = async (cond) => {
	for (let i = 0; i < 300 && !cond(); i += 1) await tick()
	assert.ok(cond(), 'condition reached')
}

const makeManager = (endAcks) => {
	const sockets = []
	const manager = createReconnectManager({
		connect() {
			const socket = {
				live: true,
				endCalls: 0,
				handlers: new Set(),
				events: {
					on: (_tag, handler) => {
						socket.handlers.add(handler)
						return () => socket.handlers.delete(handler)
					}
				},
				connect: async () => {},
				end: async () => {
					socket.endCalls += 1
					const ack = sockets.length === 1 ? endAcks[socket.endCalls - 1] : undefined
					if (ack === undefined) socket.live = false
					return ack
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

for (const ack of [false, null, 0, 'ERR', []]) {
	test(`fix1943: a refused end ack (${String(ack)}) is retried before the replacement`, async () => {
		const { manager, sockets } = makeManager([ack, undefined])
		await manager.start()
		sockets[0].close()
		await until(() => sockets.length === 2)
		assert.equal(sockets[0].endCalls, 2, 'the refused end was retried once')
		assert.equal(sockets[0].live, false, 'the first socket ended before its replacement')
		await manager.dispose()
	})
}

test('fix1943: a persistent refusal retries once, then the loop still moves', async () => {
	const { manager, sockets } = makeManager([false, false])
	await manager.start()
	sockets[0].close()
	await until(() => sockets.length === 2)
	assert.equal(sockets[0].endCalls, 2)
	await manager.dispose()
})

test('fix1943 control: a void end ack ends exactly once', async () => {
	const { manager, sockets } = makeManager([undefined])
	await manager.start()
	sockets[0].close()
	await until(() => sockets.length === 2)
	assert.equal(sockets[0].endCalls, 1)
	assert.equal(sockets[0].live, false)
	await manager.dispose()
})
