// fix325-coord4-validate-before-switch.test.mjs — batch
// 3.0.25 COORD4 item 302 (HB-1033 addendum 4).
//
// requestPairingCode normalized the phone before the
// channel switch but validated the custom code only
// after it, inside the manager: a bad custom code
// switched the machine to awaiting-code, paused the QR
// chain, then refused — wedging the attempt with no
// pending code and no deadline. The custom code takes
// the phone's validate-before-switch pattern.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [{ tag: 'pair-device', attrs: {}, content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
})

const waitFor = async (predicate, label, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 302 / HB-1033 add. 4: a bad custom code refuses without switching the channel', async () => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs: 50,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		await pushNode(rig, pairDeviceStanza('Q1', ['r1', 'r2', 'r3']))
		await waitFor(() => qrs.length >= 1, 'first qr')
		await assert.rejects(() => client.requestPairingCode('628123456789', '0OIU1234'), isCode('session/bad-pairing-code'))
		assert.equal(client.session.state(), 'awaiting-scan', 'the refusal never switched the channel')
		const issued = qrs.length
		await waitFor(() => qrs.length > issued, 'the QR chain keeps rotating')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
