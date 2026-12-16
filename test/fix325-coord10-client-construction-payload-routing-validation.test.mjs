// fix325-coord10-client-construction-payload-routing-validation.test.mjs —
// batch 3.0.25 COORD10 item 360 (HB-982 addendum 143).
//
// Permanently invalid config — payloadOptions values the
// composer refuses (platform -1) and routingInfo past the
// 24-bit stream-intro ceiling — used to pass construction
// and fail only inside the handshake, after the transport
// connected, burning pairing attempts into failed+cooldown
// on every reconnect. Construction now refuses both before
// any connect attempt exists.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const url = 'ws://127.0.0.1:1'

test('item 360 / HB-982 add. 143: an invalid payloadOptions value refuses construction', () => {
	assert.throws(
		() => createClient({ url, payloadOptions: { platform: -1 } }),
		hasCode('session/bad-client-payload-options'),
		'platform -1 is refused at construction, not in the handshake'
	)
	assert.throws(() => createClient({ url, payloadOptions: { webSubPlatform: 1.5 } }), hasCode('session/bad-client-payload-options'))
	assert.throws(() => createClient({ url, payloadOptions: { mcc: ' ' } }), hasCode('session/bad-client-payload-options'))
	assert.throws(() => createClient({ url, payloadOptions: { passive: 'yes' } }), hasCode('session/bad-client-payload-options'))
	assert.throws(
		() => createClient({ url, payloadOptions: { appVersion: { primary: 2, secondary: -3000, tertiary: 1 } } }),
		hasCode('session/bad-client-payload-options')
	)
	assert.throws(
		() => createClient({ url, payloadOptions: { appVersion: { primary: 2 } } }),
		hasCode('session/bad-client-payload-options'),
		'a partial appVersion is refused like the composer refuses it'
	)
})

test('item 360 / HB-982 add. 143: routingInfo past the 24-bit intro ceiling refuses construction', () => {
	assert.throws(
		() => createClient({ url, routingInfo: new Uint8Array(16_777_216) }),
		hasCode('config/bad-client-options'),
		'16 MiB of routing info can never frame and is refused at construction'
	)
})

test('item 360 control: valid payload options and routing info construct cleanly', async () => {
	const client = createClient({
		url,
		payloadOptions: { platform: 1, webSubPlatform: 0, mcc: '510', pushName: 'Tester', appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		routingInfo: new Uint8Array([1, 2, 3, 4]),
		reconnect: { enabled: false }
	})
	await client.end()
	const atCeiling = createClient({ url, routingInfo: new Uint8Array(0xffffff), reconnect: { enabled: false } })
	await atCeiling.end()
})
