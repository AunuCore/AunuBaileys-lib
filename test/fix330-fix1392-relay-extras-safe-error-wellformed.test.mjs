// fix1392 (HB-1018 addendum 116): relay-extras' local
// safeErrorMessage capped foreign error text with a raw
// slice(0, 512) — a slice landing between surrogate halves
// echoed a manufactured U+FFFD into the recorded failure
// reason. The cap now uses the kernel well-formed renderer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'

const ASTRAL = '\u{1F600}'

const failureReason = async (message) => {
	const relay = new BroadcastRelay({
		send: async () => {
			throw new Error(message)
		}
	})
	const result = await relay.relay(['111@broadcast'], { text: 'hi' })
	assert.equal(result.failures.length, 1)
	return result.failures[0]
}

test('fix1392: an astral character straddling the 512 cap drops whole instead of echoing U+FFFD', async () => {
	const failure = await failureReason(`${'a'.repeat(511)}${ASTRAL}${'b'.repeat(32)}`)
	assert.equal(failure.message, 'a'.repeat(511), 'the dangling high surrogate is dropped, not replaced with U+FFFD')
})

test('fix1392 control: a pair fully inside the cap survives, and short text passes through', async () => {
	const inside = await failureReason(`${'a'.repeat(510)}${ASTRAL}${'b'.repeat(32)}`)
	assert.equal(inside.message, `${'a'.repeat(510)}${ASTRAL}`, 'the whole pair survives inside the cap')

	const short = await failureReason('plain failure')
	assert.equal(short.message, 'plain failure')
})
