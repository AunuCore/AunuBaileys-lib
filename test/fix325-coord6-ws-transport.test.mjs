// fix325-coord6-ws-transport.test.mjs — batch 3.0.25
// COORD6 item 336 (HB-1018 add. 107): the WsTransport
// diagnostic URL kept the URL path, so a token carried in
// the path of a signed URL rode verbatim into connect /
// send / socket error messages. The diagnostic form is
// protocol//host only now.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

test('item 336: a path token never reaches the connect error', async () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:9/secret-path-token?also=secret', connectTimeoutMs: 5000 })
	const errors = []
	transport.onError((err) => errors.push(err))
	try {
		const failure = await transport.connect().then(
			() => undefined,
			(err) => err
		)
		assert.ok(failure !== undefined, 'connecting to a dead port fails')
		assert.equal(failure.code, 'transport/connect-failed')
		assert.ok(!failure.message.includes('secret-path-token'), `the path token stays out of the error, got: ${failure.message}`)
		assert.ok(!failure.message.includes('also=secret'), `the query stays out of the error, got: ${failure.message}`)
		assert.ok(failure.message.includes('ws://127.0.0.1:9'), `the host still names the endpoint, got: ${failure.message}`)
		for (const err of errors) {
			assert.ok(!String(err.message).includes('secret-path-token'), `onError carries no path token, got: ${err.message}`)
		}
	} finally {
		transport.dispose()
	}
})

test('item 336 control: a plain URL still names its host in the connect error', async () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:9', connectTimeoutMs: 5000 })
	try {
		const failure = await transport.connect().then(
			() => undefined,
			(err) => err
		)
		assert.ok(failure !== undefined, 'connecting to a dead port fails')
		assert.ok(failure.message.includes('ws://127.0.0.1:9'), `the host names the endpoint, got: ${failure.message}`)
	} finally {
		transport.dispose()
	}
})
