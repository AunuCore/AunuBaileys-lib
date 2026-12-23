// fix1850 (HB-775 addendum 22): FrameReassembler snapshotted
// onPartialFrameTimeout unbound and invoked it as its own
// method, so a host method callback keeping its counter on
// `this` (the options) wrote to the reassembler instead.
// The callback is bound to its options at snapshot. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { FrameReassembler } from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1850: a method onPartialFrameTimeout runs with the host options as this', async () => {
	// The partial-frame timer is unref'd; hold a ref'd
	// keepalive while waiting for the expiry.
	const keepalive = setInterval(() => {}, 500)
	try {
		const options = {
			partialFrameTimeoutMs: 5,
			onPartialFrameTimeout() {
				this.timeouts = (this.timeouts ?? 0) + 1
			}
		}
		const reassembler = new FrameReassembler(options)
		// A header declaring 10 bytes, then only 2 payload bytes.
		reassembler.push(new Uint8Array([0, 0, 10, 1, 2]))
		await sleep(60)
		assert.equal(options.timeouts, 1, 'the counter landed on the host options')
		reassembler.dispose()
	} finally {
		clearInterval(keepalive)
	}
})

test('fix1850 control: a closure callback still fires on expiry', async () => {
	const keepalive = setInterval(() => {}, 500)
	try {
		let timeouts = 0
		const reassembler = new FrameReassembler({
			partialFrameTimeoutMs: 5,
			onPartialFrameTimeout: () => {
				timeouts += 1
			}
		})
		reassembler.push(new Uint8Array([0, 0, 10, 1, 2]))
		await sleep(60)
		assert.equal(timeouts, 1)
		reassembler.dispose()
	} finally {
		clearInterval(keepalive)
	}
})
