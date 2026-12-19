// fix1388 (HB-795 addendum 81): the WsTransport handler
// registries had no cap — 5.000 handlers registered
// without a refusal and every inbound frame paid 5.000
// invocations. Each registry now caps at 256 like the
// bus per-event registry; a repeat registration of a
// handler already present is not new and stays legal,
// and dispose still returns the registries to zero.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TransportError } from '../dist/esm/kernel/errors.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'

const isHandlerLimit = (err) => err instanceof TransportError && err.code === 'transport/handler-limit'

test('fix1388: the 257th distinct handler refuses structured on every registry', () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:9' })
	try {
		const offs = []
		for (let i = 0; i < 256; i += 1) {
			offs.push(transport.onData(() => {}))
		}

		assert.equal(transport.handlerCount, 256)
		assert.throws(() => transport.onData(() => {}), isHandlerLimit)
		assert.equal(transport.handlerCount, 256, 'the refused registration registered nothing')

		// The registries cap independently.
		transport.onClose(() => {})
		transport.onError(() => {})
		assert.equal(transport.handlerCount, 258)

		// Freeing one slot admits exactly one more.
		offs[0]()
		transport.onData(() => {})
		assert.throws(() => transport.onData(() => {}), isHandlerLimit)
	} finally {
		transport.dispose()
	}

	assert.equal(transport.handlerCount, 0, 'dispose returns every registry to zero')
})

test('fix1388 control: re-registering a handler already present stays legal at the cap', () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:9' })
	try {
		const shared = () => {}
		transport.onData(shared)
		for (let i = 0; i < 255; i += 1) {
			transport.onData(() => {})
		}

		assert.equal(transport.handlerCount, 256)
		transport.onData(shared)
		assert.equal(transport.handlerCount, 256, 'a repeat registration is not a new one')
	} finally {
		transport.dispose()
	}
})
