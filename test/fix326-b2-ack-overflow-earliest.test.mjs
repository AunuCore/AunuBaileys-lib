// Fix 3.0.26 regression tests — HB-1035 addendum 41 (item
// 17): the ack overflow timer aimed at the first-inserted
// entry, assuming insertion order equals deadline order.
// Per-stanza settle bounds (addendum 37) broke that: a
// short-bound stanza entering overflow behind a long-bound
// one was acked at the long deadline, past its own bound,
// exactly during floods. The timer now arms at the scanned
// minimum deadline and re-arms on every overflow entry.
// Driven on a manual timer wheel. Fully offline.
//
// fix1334 (HB-1035 addendum 58) moved the overflow
// deadline to monotonic time, so the wheel also drives
// performance.now; the earliest-deadline intent is
// unchanged.

import assert from 'node:assert/strict'
import test from 'node:test'

import { acksFor, makeClient, makeRig, registeredRaw } from './helpers/fix326-b2-rig.mjs'

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realDateNow = Date.now
const realPerformanceNow = performance.now
const realSleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))

const installFakeClock = () => {
	let now = 1_700_000_000_000
	let seq = 0
	const timers = new Map()
	globalThis.setTimeout = (fn, ms, ...args) => {
		seq += 1
		const handle = { id: seq, unref() {}, ref() {} }
		timers.set(seq, { fn, args, deadline: now + Math.max(0, ms ?? 0), handle })
		return handle
	}
	globalThis.clearTimeout = (handle) => {
		if (handle && typeof handle === 'object') {
			timers.delete(handle.id)
		}
	}
	Date.now = () => now
	performance.now = () => now - 1_700_000_000_000
	const advance = async (ms) => {
		const target = now + ms
		for (;;) {
			let next
			for (const entry of timers.values()) {
				if (entry.deadline <= target && (next === undefined || entry.deadline < next.deadline)) {
					next = entry
				}
			}

			if (next === undefined) {
				break
			}

			now = next.deadline
			timers.delete(next.handle.id)
			next.fn(...next.args)
			await realSleep(0)
		}

		now = target
		await realSleep(0)
	}
	const restore = () => {
		globalThis.setTimeout = realSetTimeout
		globalThis.clearTimeout = realClearTimeout
		Date.now = realDateNow
		performance.now = realPerformanceNow
	}
	return { advance, restore }
}

const waitReal = async (condition, label, timeoutMs = 5000) => {
	const deadline = realDateNow() + timeoutMs
	while (realDateNow() < deadline) {
		if (condition()) {
			return
		}

		await realSleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

test('HB-1035 add. 41: a short-bound overflow stanza acks at its own deadline, not the long-bound entry’s', async () => {
	const clock = installFakeClock()
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		const connecting = client.connect()
		await waitReal(() => client.session.state() === 'registered', 'registration')
		await connecting
		const never = () => new Promise(() => {})
		client.session.onNode('message', never, { settleBoundMs: 60_000 })
		client.session.onNode('notification', never)
		const stanza = (tag, id) => ({ tag, attrs: { id, from: '628123456789@s.whatsapp.net', type: 'chat' }, content: [] })
		// Fill the 1,000 armed bound timers so the next
		// stanzas take the overflow queue.
		for (let i = 0; i < 1000; i++) {
			holder.transport.sendNode(stanza('notification', `FILL-${i}`))
		}

		await waitReal(() => rig.receivedPlain.length >= 0, 'fillers routed')
		await realSleep(50)
		holder.transport.sendNode(stanza('message', 'LONG-1'))
		await realSleep(20)
		holder.transport.sendNode(stanza('notification', 'SHORT-1'))
		await realSleep(20)
		assert.equal(acksFor(rig, 'SHORT-1').length, 0)
		// Advance past the short bound (5 s floor): the
		// overflow timer must fire SHORT-1 at its own
		// deadline even though LONG-1 entered first.
		await clock.advance(5_000)
		await waitReal(() => acksFor(rig, 'SHORT-1').length >= 1, 'SHORT-1 acked at its own bound')
		assert.equal(acksFor(rig, 'LONG-1').length, 0, 'LONG-1 still waits for its own bound')
		await clock.advance(55_000)
		await waitReal(() => acksFor(rig, 'LONG-1').length >= 1, 'LONG-1 acked at its bound')
	} finally {
		clock.restore()
		await client.end().catch(() => {})
	}
})
