// fix314-a3-socket.test.mjs — Batch A3 regression tests (3.0.14):
// HB-1004 add. 47 getter re-read snapshots at socket/pairing sites.
//
// HB-1004 add. 47 (A): sanitizeAntiBan read opts.codes / opts.threshold
//   repeatedly for validation, then stored a later read — a getter
//   answering valid values then [999] / NaN silently killed the
//   anti-ban policy or made one dangerous close enter waiting.
// HB-1004 add. 47 (B): sanitizeVersion validated elements, then spread
//   the provider array, re-reading element getters ([2,...] -> [-9,...]).
// HB-1004 add. 47 (C): classifyNodeError matched the error child on a
//   direct entry.tag re-read, bypassing the add. 42 snapshot — a tag
//   getter could hide a real 429 error child or fabricate one.
// HB-1004 add. 47 (D): SessionWatchdogService validated bus.emit at
//   construction but re-read it at report time — a getter swapping in
//   a non-function made checkNow throw a raw TypeError with the deaf
//   report already marked fired and burned.
//
// Every test fails without its fix. Offline rigs only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyNodeError } from '../dist/esm/kernel/session/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

// Socket factory: first `closes` sockets close unexpected/503 inside
// connect(); later sockets stay open. Records sleeps, waiting events,
// and the version handed to the factory.
function managerRig({ antiBan, versionProvider, closes = 1 }) {
	const rec = { sleeps: [], waiting: [], versions: [], attempts: 0 }
	const mgr = createReconnectManager({
		connect: (info) => {
			rec.attempts += 1
			rec.versions.push(info.version ? [...info.version] : undefined)
			const n = rec.attempts
			let closeHandler
			return {
				events: { on: (ev, h) => { if (ev === 'close') closeHandler = h; return () => {} } },
				connect: async () => { if (n <= closes) closeHandler?.({ unexpected: true, code: 503 }) },
				end: async () => {}
			}
		},
		sleep: async (ms) => { rec.sleeps.push(ms) },
		onWaiting: (info) => { rec.waiting.push({ ...info }) },
		...(versionProvider ? { versionProvider } : {}),
		...(antiBan !== undefined ? { antiBan } : {})
	})
	return { mgr, rec }
}

async function runManager(opts) {
	const { mgr, rec } = managerRig(opts)
	await mgr.start()
	await tick()
	await tick()
	const out = { ...rec, running: mgr.running }
	await mgr.dispose()
	return out
}

test('HB-1004 add. 47 (A): antiBan.threshold getter cannot store NaN past validation', async () => {
	// Control: plain threshold 3 — one 503 close must not enter waiting.
	const control = await runManager({ antiBan: { codes: [503], threshold: 3, cooldownMs: 12345, windowMs: 600000 } })
	assert.equal(control.waiting.length, 0)
	assert.deepEqual(control.sleeps, [1000])

	// Plain NaN is refused at construction.
	assert.throws(
		() => createReconnectManager({ connect: () => { throw new Error('x') }, antiBan: { threshold: NaN } }),
		(err) => err.code === 'runtime/reconnect-invalid-options'
	)

	// Getter answers 3 for the old validation reads, NaN afterwards:
	// the snapshot must keep the validated 3.
	let reads = 0
	const antiBan = { codes: [503], cooldownMs: 12345, windowMs: 600000, get threshold() { reads += 1; return reads <= 4 ? 3 : NaN } }
	const r = await runManager({ antiBan })
	assert.equal(r.waiting.length, 0)
	assert.deepEqual(r.sleeps, [1000])
})

test('HB-1004 add. 47 (A): antiBan.codes getter cannot swap the validated code set', async () => {
	// Control: plain codes [503], threshold 1 — one 503 enters waiting.
	const control = await runManager({ antiBan: { codes: [503], threshold: 1, cooldownMs: 12345, windowMs: 600000 } })
	assert.equal(control.waiting.length, 1)
	assert.deepEqual(control.sleeps, [12345])

	// Getter answers [503] for the old validation reads, [999] after:
	// the snapshot must keep [503] so waiting still triggers.
	let reads = 0
	const antiBan = { threshold: 1, cooldownMs: 12345, windowMs: 600000, get codes() { reads += 1; return reads <= 5 ? [503] : [999] } }
	const r = await runManager({ antiBan })
	assert.equal(r.waiting.length, 1)
	assert.deepEqual(r.sleeps, [12345])
})

test('HB-1004 add. 47 (B): version element getter cannot swap a validated part', async () => {
	const control = await runManager({ antiBan: false, closes: 0, versionProvider: async () => [2, 3000, 1056665813] })
	assert.deepEqual(control.versions, [[2, 3000, 1056665813]])

	let reads = 0
	const version = [2, 3000, 1056665813]
	Object.defineProperty(version, '0', { get() { reads += 1; return reads <= 1 ? 2 : -9 } })
	const r = await runManager({ antiBan: false, closes: 0, versionProvider: async () => version })
	assert.deepEqual(r.versions, [[2, 3000, 1056665813]])
})

test('HB-1004 add. 47 (C): error-child tag getter cannot hide or fabricate the error child', () => {
	const plain = { tag: 'iq', attrs: { code: '500' }, content: [{ tag: 'error', attrs: { code: '429', retry_after_ms: '7000' } }] }
	const control = classifyNodeError(plain)
	assert.equal(control.code, 'session/rate-limited')
	assert.equal(control.retryAfterMs, 7000)

	// Tag reads 'error' once, then 'evil': the 429 child must still win.
	let reads = 0
	const child = { attrs: { code: '429', retry_after_ms: '7000' }, get tag() { reads += 1; return reads <= 1 ? 'error' : 'evil' } }
	const hidden = classifyNodeError({ tag: 'iq', attrs: { code: '500' }, content: [child] })
	assert.equal(hidden.code, 'session/rate-limited')
	assert.equal(hidden.retryAfterMs, 7000)

	// Tag reads 'x' once, then 'error': a non-error child must not be
	// fabricated into the error child.
	let reads2 = 0
	const child2 = { attrs: { code: '429' }, get tag() { reads2 += 1; return reads2 <= 1 ? 'x' : 'error' } }
	const fabricated = classifyNodeError({ tag: 'iq', attrs: { code: '500' }, content: [child2] })
	assert.equal(fabricated.code, 'session/node-error')
})

test('HB-1004 add. 47 (D): watchdog bus.emit getter cannot burn the deaf report', () => {
	// Control: plain bus records the deaf report.
	const events = []
	let now = 0
	const wd = new SessionWatchdogService({ bus: { emit: (ev, p) => events.push([ev, p.state]) }, quietAfterMs: 1000, now: () => now })
	now = 2000
	assert.equal(wd.checkNow(), true)
	assert.deepEqual(events, [['session.watchdog', 'deaf']])

	// Plain non-function emit is refused at construction.
	assert.throws(
		() => new SessionWatchdogService({ bus: { emit: 42 } }),
		(err) => err.code === 'service/invalid-request'
	)

	// Emit reads as a function once, then 42: the bound snapshot must
	// still deliver both the deaf and the recovered report.
	let reads = 0
	const events2 = []
	let now2 = 0
	const bus = { get emit() { reads += 1; return reads <= 1 ? ((ev, p) => events2.push([ev, p.state])) : 42 } }
	const wd2 = new SessionWatchdogService({ bus, quietAfterMs: 1000, now: () => now2 })
	now2 = 2000
	assert.equal(wd2.checkNow(), true)
	assert.deepEqual(events2, [['session.watchdog', 'deaf']])
	assert.equal(wd2.getState().firedForEpisode, true)
	wd2.markInbound()
	assert.deepEqual(events2, [['session.watchdog', 'deaf'], ['session.watchdog', 'recovered']])
})
