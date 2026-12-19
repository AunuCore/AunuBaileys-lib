// fix1411 (HB-1018 addendum 122): the 64-unit key echoes in
// the noise FrameReassembler options refusal and the
// session-watchdog options refusal were raw slices — an
// astral character straddling the cap halved into a lone
// surrogate the KernelError sanitizer echoed as U+FFFD.
// Both caps now use the kernel well-formed renderer (and
// the reassembler's message foot takes the 512 cap of
// HB-982 addendum 176).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { FrameReassembler } from '../dist/esm/kernel/session/noise.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const ASTRAL = '\u{1F600}'
const STRADDLE_64 = `${'k'.repeat(63)}${ASTRAL}tail`
const INSIDE_64 = `${'k'.repeat(62)}${ASTRAL}tail`

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

test('fix1411: the reassembler key echo drops a straddling astral character whole', () => {
	const err = capture(() => new FrameReassembler({ [STRADDLE_64]: 1 }))
	assert.equal(err.context?.key, 'k'.repeat(63))
	assert.ok(!err.message.includes('�'), 'no manufactured replacement artifact')
	assert.ok(err.message.length <= 700, 'the message foot is capped too')
})

test('fix1411: the watchdog key echo drops a straddling astral character whole', () => {
	const err = capture(() => new SessionWatchdogService({ bus: new TypedBus(), [STRADDLE_64]: 1 }))
	assert.equal(err.context?.key, 'k'.repeat(63))
	assert.ok(!err.message.includes('�'), 'no manufactured replacement artifact')
})

test('fix1411 control: pairs fully inside the cap survive', () => {
	const err = capture(() => new FrameReassembler({ [INSIDE_64]: 1 }))
	assert.equal(err.context?.key, `${'k'.repeat(62)}${ASTRAL}`)
	const watchdogErr = capture(() => new SessionWatchdogService({ bus: new TypedBus(), [INSIDE_64]: 1 }))
	assert.equal(watchdogErr.context?.key, `${'k'.repeat(62)}${ASTRAL}`)
})
