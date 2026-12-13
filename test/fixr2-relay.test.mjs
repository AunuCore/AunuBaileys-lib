// Fix batch R2 — send-queue and relay regressions:
// - HB-610: SendQueue.recentStarts stays empty when maxPerMinute is
//   unset (the default) — start times are recorded only for the
//   rolling per-minute window that actually reads them.
// - HB-615: SendQueue entries are capped by maxQueueSize (default
//   500, sanitised at the boundary); a send arriving at a full queue
//   rejects with the structured 'runtime/send-queue-full' error and
//   pending never exceeds the cap.
// - HB-616 + addendum 1: BroadcastRelay forwards the single shared
//   build's messageSecret to every per-JID send, so the returned
//   protoBytes/messageSecret are exactly what each recipient got;
//   sendLocationButtonCard returns the card bytes actually sent.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { BroadcastRelay, sendLocationButtonCard } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const CHAT = '628111@s.whatsapp.net'
const hex = (bytes) => Buffer.from(bytes).toString('hex')

const scriptedClock = () => {
	const clock = {
		now: 0,
		nowFn: () => clock.now,
		sleep: async (ms) => {
			clock.now += ms
		}
	}
	return clock
}

// ---- HB-610 -------------------------------------------------------------------

test('HB-610: with maxPerMinute unset, recentStarts is never recorded (stays empty across sends)', async () => {
	const queue = new SendQueue(async () => 'ok', {})
	for (let i = 0; i < 5; i++) {
		await queue.send(CHAT, { text: `m${i}` })
	}

	await queue.idle()
	// The probe's observable surface: the (runtime-visible) internal
	// starts array on the dist object.
	assert.equal(queue.recentStarts.length, 0, 'uncapped queues record no start times at all')
	queue.dispose()
	assert.equal(queue.recentStarts.length, 0)
})

test('HB-610 control: with maxPerMinute set, starts are recorded, pruned by the rolling window, and pacing holds', async () => {
	const clock = scriptedClock()
	const starts = []
	const queue = new SendQueue(
		async () => {
			starts.push(clock.now)
			return 'ok'
		},
		{ maxPerMinute: 2, now: clock.nowFn, sleep: clock.sleep }
	)
	await queue.send(CHAT, { text: 'one' })
	await queue.send(CHAT, { text: 'two' })
	assert.equal(queue.recentStarts.length, 2, 'capped queues record start times')
	await queue.send(CHAT, { text: 'three' })
	assert.deepEqual(starts, [0, 0, 60_000], 'the per-minute cap still paces the third start')
	assert.equal(queue.recentStarts.length, 1, 'starts older than the rolling minute are pruned')
	queue.dispose()
})

// ---- HB-615 -------------------------------------------------------------------

test('HB-615: a full queue rejects with runtime/send-queue-full and pending never exceeds the cap', async () => {
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const queue = new SendQueue(
		async () => {
			await gate
			return 'sent'
		},
		{ maxQueueSize: 5 }
	)
	const outcomes = []
	const promises = []
	for (let i = 0; i < 20; i++) {
		const p = queue.send(CHAT, { text: `burst-${i}` })
		p.then(
			(value) => outcomes.push({ ok: true, value }),
			(err) => outcomes.push({ ok: false, code: err.code, kernel: err instanceof KernelError })
		)
		promises.push(p)
	}

	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(queue.pending, 5, 'exactly cap entries are waiting (plus one in flight)')
	const rejectedEarly = outcomes.filter((o) => !o.ok)
	assert.equal(rejectedEarly.length, 14, 'the rest of the burst rejected immediately')
	assert.ok(
		rejectedEarly.every((o) => o.code === 'runtime/send-queue-full' && o.kernel),
		'every rejection is the structured queue-full error'
	)

	release()
	const settled = await Promise.allSettled(promises)
	assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 6, 'the in-flight entry and the cap of queued entries drain on release')
	assert.equal(queue.pending, 0)
	queue.dispose()
})

test('HB-615: the default cap is 500 waiting entries', async () => {
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const queue = new SendQueue(async () => {
		await gate
		return 'sent'
	})
	let rejected = 0
	const promises = []
	for (let i = 0; i < 502; i++) {
		const p = queue.send(CHAT, { text: `bulk-${i}` })
		p.catch((err) => {
			if (err.code === 'runtime/send-queue-full') {
				rejected += 1
			}
		})
		promises.push(p)
	}

	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(queue.pending, 500, 'pending stops at the default cap')
	assert.equal(rejected, 1, 'only the send beyond 1 in-flight + 500 waiting rejected')
	release()
	await Promise.allSettled(promises)
	queue.dispose()
})

test('HB-615: maxQueueSize is sanitised at the boundary', async () => {
	const port = async () => 'ok'
	for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', 100_001, 2.7]) {
		assert.throws(
			() => new SendQueue(port, { maxQueueSize: bad }),
			(err) => err instanceof KernelError && err.code === 'runtime/send-queue-invalid-options',
			`maxQueueSize ${String(bad)} must be refused structurally`
		)
	}

	// HB-974 addendum 10: a fractional size is refused above,
	// never floored into a cap the host did not configure.
	// Cap 2 admits 1 in flight + 2 waiting.
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const queue = new SendQueue(
		async () => {
			await gate
			return 'sent'
		},
		{ maxQueueSize: 2 }
	)
	const promises = [queue.send(CHAT, { text: 'a' }), queue.send(CHAT, { text: 'b' }), queue.send(CHAT, { text: 'c' })]
	promises.forEach((p) => p.catch(() => {}))
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(queue.pending, 2, 'maxQueueSize 2 caps waiting at 2')
	await assert.rejects(queue.send(CHAT, { text: 'd' }), (err) => err.code === 'runtime/send-queue-full')
	release()
	await Promise.allSettled(promises)
	queue.dispose()
})

test('HB-615: dispose still rejects the entries waiting under the cap', async () => {
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const queue = new SendQueue(
		async () => {
			await gate
			return 'sent'
		},
		{ maxQueueSize: 10 }
	)
	const inflight = queue.send(CHAT, { text: 'first' })
	const waiting = queue.send(CHAT, { text: 'second' })
	await new Promise((resolve) => setTimeout(resolve, 20))
	assert.equal(queue.pending, 1)
	queue.dispose()
	await assert.rejects(waiting, (err) => err.code === 'runtime/send-queue-disposed')
	release()
	assert.equal(await inflight, 'sent', 'the in-flight entry settles on its own')
})

// ---- HB-616 + addendum 1 ---------------------------------------------------------

const BROADCAST_A = '11111111111111111111@broadcast'
const BROADCAST_B = '22222222222222222222@broadcast'

/** A sender that rebuilds per send exactly like MessagesService.send does — honouring a caller-supplied secret when one is passed. */
const rebuildingSender = () => {
	const calls = []
	return {
		calls,
		send: async (jid, content, opts) => {
			const built = buildOutgoing(content, opts?.messageSecret !== undefined ? { messageSecret: opts.messageSecret } : {})
			calls.push({ jid, content, secret: built.messageSecret, protoBytes: built.protoBytes })
			return { ok: true }
		}
	}
}

test('HB-616: the relay result secret and protoBytes equal what EVERY broadcast recipient was sent', async () => {
	const sender = rebuildingSender()
	const content = { interactive: { bodyText: 'Pilih', buttons: [{ name: 'cta', paramsJson: '{"id":"x"}' }] } }
	const result = await new BroadcastRelay(sender).relay([BROADCAST_A, BROADCAST_B], content)
	assert.deepEqual(result.delivered, [BROADCAST_A, BROADCAST_B])
	assert.ok(result.messageSecret instanceof Uint8Array, 'a biz-required relay returns its stamped secret')
	assert.equal(sender.calls.length, 2)
	for (const call of sender.calls) {
		assert.equal(hex(call.secret), hex(result.messageSecret), 'each sent secret equals the returned secret')
		assert.equal(hex(call.protoBytes), hex(result.protoBytes), 'each sent proto byte-equals the returned protoBytes')
	}
})

test('HB-616 control: a text relay stays secretless and its protoBytes match the sent proto', async () => {
	const sender = rebuildingSender()
	const result = await new BroadcastRelay(sender).relay([BROADCAST_A], { text: 'Halo dunia' })
	assert.equal(result.messageSecret, undefined)
	assert.equal(hex(sender.calls[0].protoBytes), hex(result.protoBytes))
})

test('HB-616 addendum 1: sendLocationButtonCard returns the card bytes actually sent; the location half still matches', async () => {
	const sender = rebuildingSender()
	const spec = { latitude: -6.2, longitude: 106.816666, name: 'Monas', address: 'Jakarta', footerText: 'Lokasi' }
	const built = await sendLocationButtonCard(sender, CHAT, spec)
	assert.equal(sender.calls.length, 2)
	const [locationCall, cardCall] = sender.calls
	assert.ok('location' in locationCall.content, 'the location goes first')
	assert.ok('interactive' in cardCall.content, 'the card goes second')
	assert.equal(hex(built.locationBytes), hex(locationCall.protoBytes), 'locationBytes byte-equal the sent location proto')
	assert.equal(hex(built.cardBytes), hex(cardCall.protoBytes), 'cardBytes byte-equal the sent card proto')
	assert.ok(built.messageSecret instanceof Uint8Array, 'the returned build names the secret stamped into the sent card')
	assert.equal(hex(built.messageSecret), hex(cardCall.secret), 'the returned secret is the sent card secret')
})
