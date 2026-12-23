// fix1816 (HB-775 addendum 16): createClient snapshotted
// transportFactory unbound (method factories ran with the client
// as `this`) and forwarded fetchLatestVersion raw (method fetches
// ran with an undefined `this` and degraded to the bundled floor).
// Both bind to the host options object.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'

test('fix1816: transportFactory and fetchLatestVersion run with the host options as this', async () => {
	const options = {
		url: 'ws://rig.invalid',
		reconnect: { enabled: false },
		connectTimeoutMs: 300,
		transportFactory() {
			this.factories = (this.factories ?? 0) + 1
			return {
				state: 'idle',
				connect: async () => {},
				send: () => {},
				close: () => {},
				dispose: () => {},
				onData: () => () => {},
				onClose: () => () => {},
				onError: () => () => {}
			}
		},
		async fetchLatestVersion() {
			this.fetches = (this.fetches ?? 0) + 1
			return [2, 3000, 1056665900]
		}
	}
	const client = createClient(options)
	await assert.rejects(() => client.connect(), 'the fake transport never answers the handshake')
	assert.equal(options.factories, 1, 'the factory counted on options, not the client')
	assert.ok(options.fetches >= 1, 'the version fetch counted on options')
	await client.end()
})
