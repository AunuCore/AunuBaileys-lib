// fix2049 (HB-982 addendum 229): the WsTransport url guard had no
// length cap, so a megabyte-long url snapshotted whole for the
// transport's life. Overlong now refuses transport/bad-options,
// aligned with the client surface. Fully offline (no connect).

import assert from 'node:assert/strict'
import test from 'node:test'

import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'

test('fix2049: an overlong url refuses at construction', () => {
	for (const url of [`wss://example.invalid/${'a'.repeat(100_000)}`, `wss://example.invalid/${'a'.repeat(8200)}`]) {
		assert.throws(() => new WsTransport({ url, reconnect: false }), (err) => err.code === 'transport/bad-options')
	}
})

test('fix2049 control: a short url and one at the cap still construct', () => {
	const short = new WsTransport({ url: 'wss://example.invalid/ws', reconnect: false })
	short.dispose()
	const atCap = new WsTransport({ url: `wss://example.invalid/${'a'.repeat(8192 - 22)}`, reconnect: false })
	atCap.dispose()
})
