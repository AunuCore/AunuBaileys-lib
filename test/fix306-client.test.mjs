// Fix-batch 3.0.6 regression tests — HB-797 (client transport factory).
//
// HB-797: `doConnect` used the transportFactory result with no shape
// validation, and `cleanupFailedAttempt` called `transport.close()` /
// `transport.dispose()` raw. A factory returning null burned the
// attempt budget with a raw TypeError; a factory returning `{}` (or a
// transport missing connect()/dispose()) made the CLEANUP itself throw
// inside doConnect's catch — connect() rejected raw, no attempt-failed
// was charged, no reconnect was scheduled, and the pairing machine
// wedged in `connecting` forever. A factory that was not a function at
// all leaked `this.transportFactory is not a function`.
//
// The fix validates the factory result before any dereference (the
// HB-791 hasSocketShape pattern) and fails the attempt with a
// structured SessionError 'session/invalid-transport' through the
// ordinary attempt-failed path; cleanup/end() guard their close() /
// dispose() calls so teardown can never throw.
//
// Fully offline: fake factory results only, no transport ever opens.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError, SessionError } from '../dist/esm/kernel/errors.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (condition, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error('waitFor timed out')
}

// CI keepalive (Node 20 runner): several library timers on the paths
// exercised here are deliberately unref'd, so while a test awaits only
// such a timer the event loop may hold no ref'd handle and the Node 20
// runner cancels the pending test. This ref'd interval keeps the loop
// alive for this file only and is cleared by the after() hook below.
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const FAST = { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }

const makeClient = (transportFactory, extra = {}) =>
	createClient({ url: 'wss://fake.invalid', reconnect: FAST, transportFactory, ...extra })

/** A transport carrying every member except the ones listed. */
const almostTransport = (omit = [], overrides = {}) => {
	const transport = {
		state: 'idle',
		connectCalls: 0,
		async connect() {
			transport.connectCalls += 1
		},
		send() {},
		async sendTracked() {},
		async close() {},
		dispose() {},
		onData: () => () => {},
		onClose: () => () => {},
		onError: () => () => {},
		...overrides
	}
	for (const key of omit) {
		delete transport[key]
	}

	return transport
}

const assertInvalidTransport = async (client) => {
	const err = await client.connect().then(
		() => {
			throw new Error('connect() must not resolve')
		},
		(e) => e
	)
	assert.ok(err instanceof KernelError, `expected a structured KernelError, got ${err?.constructor?.name}: ${err?.message}`)
	assert.ok(!(err instanceof TypeError), `a raw TypeError must never reach connect()'s caller: ${err.message}`)
	assert.equal(err.code, 'session/invalid-transport')
	// The failure flows through the ordinary attempt path: the budget
	// burns and the machine lands in `failed` — it must NOT wedge in
	// `connecting` the way the raw cleanup throw left it.
	await waitFor(() => client.state() === 'failed')
	await client.end()
	assert.equal(client.state(), 'closed')
}

test('HB-797 A1: factory returning null fails structured and burns the budget to failed', async () => {
	await assertInvalidTransport(makeClient(() => null))
})

test('HB-797 A2: factory returning {} fails structured instead of wedging in connecting', async () => {
	await assertInvalidTransport(makeClient(() => ({})))
})

test('HB-797 A3: factory returning a transport without connect() fails structured', async () => {
	await assertInvalidTransport(
		makeClient(() => ({ onData: () => () => {}, onClose: () => () => {}, onError: () => () => {} }))
	)
})

test('HB-797 A5: factory returning a transport without dispose() is refused before connect is attempted', async () => {
	const transport = almostTransport(['dispose'], {
		async connect() {
			transport.connectCalls += 1
			throw new Error('connect boom')
		}
	})
	await assertInvalidTransport(makeClient(() => transport))
	assert.equal(transport.connectCalls, 0, 'validation must refuse the value before its connect() is ever called')
})

test('HB-797 A4: a transportFactory that is not a function fails structured', async () => {
	// The factory shape is validated at construction
	// (config/bad-client-options), before any connect attempt.
	assert.throws(
		() => makeClient('not-a-function'),
		(err) => err instanceof KernelError && err.code === 'config/bad-client-options'
	)
})

test('HB-797 control: a transport without the optional sendTracked is accepted (documented HB-526 degradation)', async () => {
	const transport = almostTransport(['sendTracked'], {
		async connect() {
			throw new Error('connect boom')
		}
	})
	const client = makeClient(() => transport)
	const err = await client.connect().then(
		() => {
			throw new Error('connect() must not resolve')
		},
		(e) => e
	)
	// The attempt fails with the transport's OWN error — validation
	// passed it, so no 'session/invalid-transport' may appear.
	assert.ok(err.message.includes('connect boom'), err.message)
	await waitFor(() => client.state() === 'failed')
	await client.end()
})

test('HB-797 A0 control: a factory throwing a coded SessionError keeps its code', async () => {
	const client = makeClient(() => {
		throw new SessionError('test/factory-boom', 'factory exploded')
	})
	const err = await client.connect().then(
		() => {
			throw new Error('connect() must not resolve')
		},
		(e) => e
	)
	assert.ok(err instanceof SessionError)
	assert.equal(err.code, 'session/test/factory-boom')
	await client.end()
})

test('HB-797: cleanup never throws — a valid-shaped transport whose close()/dispose() throw cannot abort the failure path', async () => {
	const transport = almostTransport([], {
		async connect() {
			throw new Error('connect boom')
		},
		close() {
			throw new Error('close boom')
		},
		dispose() {
			throw new Error('dispose boom')
		}
	})
	const client = makeClient(() => transport)
	const err = await client.connect().then(
		() => {
			throw new Error('connect() must not resolve')
		},
		(e) => e
	)
	// The caller sees the attempt's own failure, not the cleanup's:
	// before the fix, cleanupFailedAttempt threw `close boom` out of
	// doConnect's catch and the machine wedged in `connecting`.
	assert.ok(err.message.includes('connect boom'), err.message)
	await waitFor(() => client.state() === 'failed')
	await client.end()
})

test('HB-797: end() never throws — a transport whose dispose() throws cannot block shutdown', async () => {
	const transport = almostTransport([], {
		connect: () => new Promise(() => {}),
		dispose() {
			throw new Error('dispose boom')
		}
	})
	const client = makeClient(() => transport, { connectTimeoutMs: 800 })
	const connectOutcome = client.connect().then(
		() => 'resolved',
		(e) => e
	)
	// Let doConnect reach the parked transport.connect() await.
	await sleep(50)
	// Before the fix this rejected with `dispose boom`.
	await client.end()
	assert.equal(client.state(), 'closed')
	const err = await connectOutcome
	assert.ok(err instanceof KernelError, `the parked connect must settle structured, got ${err}`)
})
