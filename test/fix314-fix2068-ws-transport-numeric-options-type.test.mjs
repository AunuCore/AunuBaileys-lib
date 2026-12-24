// fix2068 (HB-729 addendum 58): WsTransport numeric options
// took no type verdict — an env-string keepAliveMs silently
// disabled ping and a string partialFrameTimeoutMs silently
// became the 30 s default. Fully offline (no connect).

import assert from 'node:assert/strict'
import test from 'node:test'

import { WsTransport } from '../dist/esm/kernel/transport/index.js'

for (const field of ['connectTimeoutMs', 'keepAliveMs', 'partialFrameTimeoutMs']) {
	for (const bad of ['25000', Number.NaN, Number.POSITIVE_INFINITY, null, true]) {
		test(`fix2068: ${field}=${String(bad)} refuses transport/bad-options`, () => {
			assert.throws(
				() => new WsTransport({ url: 'ws://127.0.0.1:9', [field]: bad }),
				(err) => err.code === 'transport/bad-options'
			)
		})
	}
}

test('fix2068 control: finite numeric options construct', () => {
	const transport = new WsTransport({
		url: 'ws://127.0.0.1:9',
		connectTimeoutMs: 5000,
		keepAliveMs: 25000,
		partialFrameTimeoutMs: 50
	})
	assert.equal(transport.state, 'idle')
})
