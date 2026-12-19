// fix1516 — HB-1050 addendum 11: the shape walk
// judged redaction by the display-truncated field
// name, so a sensitive name longer than the display
// cap lost its marker to truncation and its inner
// shape walked through unredacted. Sensitivity is now
// judged on the original name; truncation is
// display-only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BlackBoxRecorder } from '../dist/esm/diagnostics/blackbox.js'

test('long sensitive field name still redacts', () => {
	const rec = new BlackBoxRecorder({ now: () => 1000 })
	const longSecret = 'secret' + 'a'.repeat(40)
	const entry = rec.record('generic', 'bug', { [longSecret]: { innerField: 'x', other: 1 } })
	// The over-cap name itself never reaches the output
	// (synthetic '$entry' segment), but the redaction
	// verdict follows the original name.
	assert.deepEqual(entry.redactedFields, ['$entry'])
	assert.equal(entry.shape.$entry, '[redacted]')
	assert.equal(JSON.stringify(entry.shape).includes('innerField'), false)
})

test('long message field name stays coarse', () => {
	const rec = new BlackBoxRecorder({ now: () => 1000 })
	const longMessage = 'message' + 'b'.repeat(40)
	const entry = rec.record('generic', 'bugm', { [longMessage]: { conversation: 'hi', quoted: { x: 1 } } })
	assert.equal(JSON.stringify(entry.shape).includes('conversation'), false)
	assert.equal(JSON.stringify(entry.shape).includes('quoted'), false)
})

test('control: short sensitive and message fields keep their treatment', () => {
	const rec = new BlackBoxRecorder({ now: () => 1000 })
	const secret = rec.record('generic', 'ctl', { secretKey: { innerField: 'x' } })
	assert.equal(secret.redactedFields.includes('secretKey'), true)
	const message = rec.record('generic', 'ctlm', { message: { conversation: 'hi' } })
	assert.equal(JSON.stringify(message.shape).includes('conversation'), false)
})
