// fix325-coord4-watchdog-stamp.test.mjs — batch 3.0.25
// COORD4 item 294 (HB-795 addendum 57).
//
// The shared watchdog episode stamp took no domain
// validation: a sibling on an epoch-ceiling clock wrote a
// future stamp that silenced a real-clock reader for
// years, and a foreign NaN stamp silenced it forever.
// An out-of-domain stamp is a fresh episode.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const CEILING = 4_102_444_800_000

const makeBus = () => {
	const events = []
	return {
		events,
		emit: (name, payload) => {
			events.push({ name, payload })
		}
	}
}

test('item 294 / HB-795 add. 57: a future stamp from a ceiling-clock sibling does not silence the reader', () => {
	const bus = makeBus()
	let now = 1_700_000_000_000
	const reader = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	const sibling = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => CEILING })
	try {
		sibling.markInbound()
		assert.equal(reader.checkNow(), false, 'the future stamp starts a fresh episode, no instant report')
		now += 2000
		assert.equal(reader.checkNow(), true, 'deaf is reported once the fresh episode runs quiet')
	} finally {
		reader.dispose()
		sibling.dispose()
	}
})

test('item 294 / HB-795 add. 57: a foreign NaN episode stamp is replaced, not inherited', () => {
	const bus = makeBus()
	bus[Symbol.for('aunucore.watchdog-episode.v1')] = { lastInboundAt: Number.NaN, firedForEpisode: false, owners: 0 }
	let now = 1_700_000_000_000
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	try {
		assert.equal(watchdog.checkNow(), false)
		now += 2000
		assert.equal(watchdog.checkNow(), true, 'deaf is reported after the quiet window')
	} finally {
		watchdog.dispose()
	}
})

test('item 294 control: same-clock siblings still share one episode', () => {
	const bus = makeBus()
	let now = 1_700_000_000_000
	const first = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	const second = new SessionWatchdogService({ bus, quietAfterMs: 1000, checkIntervalMs: 100, now: () => now })
	try {
		now += 2000
		assert.equal(first.checkNow(), true)
		assert.equal(second.checkNow(), false, 'the shared episode reports once')
	} finally {
		first.dispose()
		second.dispose()
	}
})
