// fix321-pair-device-no-usable-ref.test.mjs — HB-609 add. 66.
// A pair-device carrying only unusable refs was acked, then
// awaiting-scan wedged forever: no QR chain, no deadline, no close.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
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

const qrClient = async () => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const client = createClient({ url: rig.url, certRootPublicKey: rig.rootPublicKey, certRootSerial: 0, qrTimeoutMs: 40, fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false } })
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return { rig, client, qrs }
}

test('HB-609 add. 66: a pair-device with no usable ref ends the attempt instead of wedging', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		await pushNode(rig, pairDeviceStanza('Q1', ['###', 'a,b']))
		// The iq is still acked first (HB-609 add. 48 rationale).
		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'iq' && node.attrs?.id === 'Q1' && node.attrs?.type === 'result'),
			'pair-device ack'
		)
		// Then the attempt ends observably: the transport closes and
		// the machine leaves awaiting-scan instead of wedging.
		await waitFor(() => rig.connections.at(-1).closed || client.session.state() !== 'awaiting-scan', 'attempt ends')
		assert.equal(qrs.length, 0)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-609 add. 66 control: a usable ref still issues a QR', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		await pushNode(rig, pairDeviceStanza('Q1', ['r1']))
		await waitFor(() => qrs.length >= 1, 'qr issued')
		assert.ok(qrs[0].includes('#r1,'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
