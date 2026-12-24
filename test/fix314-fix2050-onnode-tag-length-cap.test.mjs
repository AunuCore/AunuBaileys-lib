// fix2050 (HB-795 addendum 145): onNode tags had count caps but
// no length cap, so megabyte-long tags rode as Map keys for the
// client's life. An overlong tag now refuses
// session/bad-node-handler. Fully offline (no connect).

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'

test('fix2050: an overlong onNode tag refuses structured', async () => {
	const client = createClient({ url: 'ws://rig.invalid', reconnect: { enabled: false } })
	try {
		for (const tag of ['t'.repeat(100_000), 't'.repeat(257)]) {
			assert.throws(() => client.onNode(tag, () => {}), (err) => err.code === 'session/bad-node-handler')
		}
	} finally {
		await client.end()
	}
})

test('fix2050 control: tags at and under the cap still register', async () => {
	const client = createClient({ url: 'ws://rig.invalid', reconnect: { enabled: false } })
	try {
		const offLong = client.onNode('t'.repeat(256), () => {})
		const offIq = client.onNode('iq', () => {})
		offLong()
		offIq()
	} finally {
		await client.end()
	}
})
