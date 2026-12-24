// fix2450 (HB-527 addendum 12): lawful send bytes carrying
// a definitive refusal field were really delivered to the
// peer by WsTransport.send and sendTracked. Both now refuse
// transport/bad-data before the socket is touched, like
// the error-only contrast. Loopback server only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

const FIELDS = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]

const isBadData = (err) => err instanceof KernelError && err.code === 'transport/bad-data'
const withField = (bytes, field, value) => Object.assign(Buffer.from(bytes), { [field]: value })

const makePair = async () => {
	const received = []
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	wss.on('connection', (socket) => {
		socket.on('message', (data) => received.push(Buffer.from(data)))
	})
	const transport = new WsTransport({ url: `ws://127.0.0.1:${wss.address().port}` })
	await transport.connect()
	return {
		transport,
		received,
		close: async () => {
			await transport.dispose()
			await new Promise((resolve) => wss.close(resolve))
		}
	}
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

test('fix2450 control: plain bytes send and sendTracked deliver', async () => {
	const { transport, received, close } = await makePair()
	try {
		transport.send(Buffer.from('plain-send'))
		await transport.sendTracked(Buffer.from('plain-tracked'))
		// Legacy no-data fields stay lawful in this domain.
		transport.send(withField(Buffer.from('legacy'), 'error', 0))
		await settle()
		assert.deepEqual(
			received.map((data) => data.toString()),
			['plain-send', 'plain-tracked', 'legacy']
		)
	} finally {
		await close()
	}
})

for (const [field, value] of FIELDS) {
	test(`fix2450: send bytes with definitive ${field} refuse bad-data and deliver nothing`, async () => {
		const { transport, received, close } = await makePair()
		try {
			assert.throws(() => transport.send(withField(Buffer.from('refused'), field, value)), isBadData)
			await assert.rejects(transport.sendTracked(withField(Buffer.from('refused'), field, value)), isBadData)
			await settle()
			assert.equal(received.length, 0)
		} finally {
			await close()
		}
	})
}

test('fix2450 contrast: error-only data keeps bad-data', async () => {
	const { transport, received, close } = await makePair()
	try {
		assert.throws(() => transport.send({ error: 'read failed' }), isBadData)
		await assert.rejects(transport.sendTracked({ error: 'read failed' }), isBadData)
		await settle()
		assert.equal(received.length, 0)
	} finally {
		await close()
	}
})
