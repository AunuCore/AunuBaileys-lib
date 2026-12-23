// fix1966 (HB-795 addendum 142): WsTransport registries were
// plain Sets, so two owners of one handler shared a slot and
// the first unsubscribe (or a stale handle) detached both.
// Registries now refcount per handler. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

const makeTransport = () => new WsTransport({ url: 'wss://example.invalid/ws', reconnect: false })

test('fix1966: one owner unsubscribing keeps the second registration', () => {
	const transport = makeTransport()
	const handler = () => {}
	const off1 = transport.onData(handler)
	const off2 = transport.onData(handler)
	assert.equal(transport.handlerCount, 1, 'one distinct handler')
	off1()
	assert.equal(transport.handlerCount, 1, 'second owner still registered')
	off2()
	assert.equal(transport.handlerCount, 0)
	transport.dispose()
})

test('fix1966: a stale handle cannot kill a newer registration', () => {
	const transport = makeTransport()
	const handler = () => {}
	const stale = transport.onClose(handler)
	stale()
	const fresh = transport.onClose(handler)
	stale()
	assert.equal(transport.handlerCount, 1, 'newer registration survives the stale handle')
	fresh()
	assert.equal(transport.handlerCount, 0)
	transport.dispose()
})

test('fix1966: all three registries refcount', () => {
	const transport = makeTransport()
	const handler = () => {}
	const offs = [transport.onData(handler), transport.onData(handler), transport.onError(handler), transport.onError(handler)]
	assert.equal(transport.handlerCount, 2)
	offs[0]()
	offs[2]()
	assert.equal(transport.handlerCount, 2, 'one ref remains in each registry')
	offs[1]()
	offs[3]()
	assert.equal(transport.handlerCount, 0)
	transport.dispose()
})

test('fix1966 control: distinct handlers register and release independently', () => {
	const transport = makeTransport()
	const off1 = transport.onData(() => {})
	transport.onData(() => {})
	assert.equal(transport.handlerCount, 2)
	off1()
	assert.equal(transport.handlerCount, 1)
	transport.dispose()
	assert.equal(transport.handlerCount, 0)
})
