// fix326-b8-send-buffer-shadow.test.mjs — HB-1004 addendum
// 318 (batch 3.0.26 item 170): the WsTransport send-buffer
// cap read the raw `data.byteLength` — a Buffer with an
// own-property byteLength shadowed to 0 passed the cap
// while the socket queued its real bytes. The cap now
// measures through the intrinsic TypedArray getter and
// fails closed on an unmeasurable view. Fails when the fix
// is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { WebSocketServer } from 'ws'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const CAP = 16 * 1024 * 1024

const connectedTransport = async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const transport = new WsTransport({ url: `ws://127.0.0.1:${wss.address().port}` })
	await transport.connect()
	return { wss, transport }
}

test('HB-1004 add.318: a shadowed byteLength cannot pass the send-buffer cap', async () => {
	const { wss, transport } = await connectedTransport()
	try {
		// Park the socket's reported backlog just under the cap,
		// so only an honestly-measured send can trip it.
		Object.defineProperty(transport.socket, 'bufferedAmount', { value: CAP - 100, configurable: true })
		const shadowed = Buffer.alloc(1024, 0x61)
		Object.defineProperty(shadowed, 'byteLength', { value: 0, configurable: true })
		assert.equal(shadowed.byteLength, 0)
		assert.equal(shadowed.length, 1024)
		assert.throws(
			() => transport.send(shadowed),
			(error) => error?.code === 'transport/send-buffer-full'
		)
	} finally {
		transport.dispose()
		wss.close()
	}
})

test('HB-1004 add.318 control: an honest send under the cap passes', async () => {
	const { wss, transport } = await connectedTransport()
	Object.defineProperty(transport.socket, 'bufferedAmount', { value: CAP - 100, configurable: true })
	transport.send(Buffer.alloc(50, 0x61))
	transport.dispose()
	wss.close()
})
