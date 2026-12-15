// fix321-send-queue-port-timeout.test.mjs — 3.0.21 regression
// tests (batch 321, item 98): HB-676 addendum 99 — neither
// SendQueue nor BroadcastRelay bounded its send port, so one
// port call that never settled froze the queue / fan-out
// forever, and SendQueue.idle() never resolved even after
// dispose(). Both surfaces now accept a port timeout (the
// entry / recipient rejects structurally and the queue /
// fan-out moves on), and dispose() settles idle waiters.
// Without a timeout the port contract is must-settle, as
// documented on the options.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const CHAT = '628123@s.whatsapp.net'
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Resolve 'settled' when the promise settles within ms, else 'pending'. */
const within = async (promise, ms) =>
	Promise.race([
		promise.then(
			() => 'settled',
			() => 'settled'
		),
		tick(ms).then(() => 'pending')
	])

test('HB-676 add. 99: a never-settling port times out structurally and the queue moves on', async () => {
	// Superseded by HB-676 addendum 117 (batch 3.0.24): the
	// timed-out call keeps its chat's serial slot until it
	// settles, so the same-chat next entry waits for the
	// zombie instead of racing it; idle() waits too. Other
	// chats still proceed (fix324-send-queue-zombie-pacing).
	let releaseHang
	const queue = new SendQueue(
		async (chatId, content) => {
			if (content.text === 'hang') {
				return new Promise((resolve) => {
					releaseHang = resolve
				})
			}

			return content.text
		},
		{ portTimeoutMs: 30 }
	)
	const hanging = queue.send(CHAT, { text: 'hang' })
	const next = queue.send(CHAT, { text: 'next' })
	await assert.rejects(
		hanging,
		(error) => error.code === 'runtime/send-queue-port-timeout' && error.context?.mayStillDeliver === true
	)
	assert.equal(await within(next, 100), 'pending', 'the same-chat entry waits for the zombie to settle')
	assert.equal(await within(queue.idle(), 100), 'pending', 'idle waits for the zombie too')
	releaseHang('delivered-late')
	assert.equal(await next, 'next')
	assert.equal(await within(queue.idle(), 500), 'settled')
	queue.dispose()
})

test('HB-676 add. 99: dispose() settles idle waiters even while a port call is still in flight', async () => {
	let release
	const queue = new SendQueue(async () => {
		await new Promise((resolve) => {
			release = resolve
		})
		return 'done'
	})
	const inflight = queue.send(CHAT, { text: 'first' })
	await tick(10)
	const waiting = queue.send(CHAT, { text: 'second' })
	const idle = queue.idle()
	queue.dispose()
	assert.equal(await within(idle, 500), 'settled')
	assert.equal(await within(queue.idle(), 500), 'settled')
	await assert.rejects(waiting, (error) => error.code === 'runtime/send-queue-disposed')
	// Without a port timeout the in-flight send still settles on
	// its own (the documented must-settle port contract).
	release()
	assert.equal(await inflight, 'done')
})

test('HB-676 add. 99: dispose() cuts an armed port timeout short instead of leaving its timer behind', async () => {
	const queue = new SendQueue(async () => new Promise(() => {}), { portTimeoutMs: 60_000 })
	const inflight = queue.send(CHAT, { text: 'hang' })
	await tick(10)
	queue.dispose()
	assert.equal(await within(inflight, 500), 'settled')
	await assert.rejects(inflight, (error) => error.code === 'runtime/send-queue-disposed')
})

test('HB-676 add. 99 control: a settling port is untouched by the timeout', async () => {
	const queue = new SendQueue(async (chatId, content) => content.text, { portTimeoutMs: 5_000 })
	assert.equal(await queue.send(CHAT, { text: 'ok' }), 'ok')
	assert.equal(await within(queue.idle(), 500), 'settled')
	queue.dispose()
})

test('HB-676 add. 99: a malformed portTimeoutMs is refused at construction', () => {
	for (const portTimeoutMs of [0, -1, 1.5, '30', Number.NaN]) {
		assert.throws(
			() => new SendQueue(async () => 'ok', { portTimeoutMs }),
			(error) => error.code === 'runtime/send-queue-invalid-options'
		)
	}
})

test('HB-676 add. 99: a hanging broadcast recipient times out and the fan-out continues', async () => {
	const attempted = []
	const sender = {
		send: async (jid) => {
			attempted.push(jid)
			if (jid === '111@broadcast') {
				return new Promise(() => {})
			}

			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast', '333@broadcast'], { text: 'hi' }, { sendTimeoutMs: 30 })
	assert.equal(attempted.length, 3)
	assert.equal(result.delivered.length, 2)
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].jid, '111@broadcast')
	assert.equal(result.failures[0].code, 'service/broadcast-send-timeout')
})

test('HB-676 add. 99: a malformed sendTimeoutMs is refused structurally and sends nothing', async () => {
	let sends = 0
	const sender = {
		send: async () => {
			sends += 1
			return {}
		}
	}
	await assert.rejects(
		() => new BroadcastRelay(sender).relay(['111@broadcast'], { text: 'hi' }, { sendTimeoutMs: 0 }),
		(error) => error.code === 'service/invalid-request'
	)
	assert.equal(sends, 0)
})
