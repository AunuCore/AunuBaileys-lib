// fix332-fix1666-awaiting-scan-pair-device-deadline
// — HB-609 addendum 146 (batch 3.0.32 item 98): an
// awaiting-scan attempt whose pair-device never
// arrives wedged forever — maybeStartQrChain returned
// on the empty queue with no chain, no timer and no
// close, and the exhaustion guard required the
// pair-device witness that never landed, so the
// attempt never spent its budget. A deadline now
// bounds the witness-less wait: expiry ends the
// attempt as the exhaustion it is (408), and a
// witness landing first clears it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

// The QR timers are deliberately unref'd; hold a
// ref'd keepalive for each test's duration.
const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [
		{
			tag: 'pair-device',
			attrs: {},
			content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') }))
		}
	]
})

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

			await sleep(20)
		}
	}
}

test('awaiting-scan without a pair-device ends at the deadline instead of wedging', async () => {
	await withKeepalive(async () => {
		const rig = await startFakeServer({
			script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
		})
		const client = createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			qrTimeoutMs: 1000,
			reconnect: { enabled: false }
		})
		const closes = []
		client.events.on('close', (info) => closes.push(info))
		try {
			await client.connect()
			assert.equal(client.session.state(), 'awaiting-scan')
			await waitFor(() => closes.length >= 1, 'the deadline close')
			assert.equal(closes[0].code, 408)
			assert.equal(closes[0].reason, 'qr-pair-device-timeout')
		} finally {
			await client.end().catch(() => {})
			await rig.close()
		}
	})
})

test('control: a pair-device landing inside the deadline clears it and the chain runs', async () => {
	await withKeepalive(async () => {
		const rig = await startFakeServer({
			script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
		})
		const client = createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			qrTimeoutMs: 1000,
			reconnect: { enabled: false }
		})
		const closes = []
		client.events.on('close', (info) => closes.push(info))
		const qrs = []
		client.events.on('qr', (payload) => qrs.push(payload))
		try {
			await client.connect()
			await pushNode(rig, pairDeviceStanza('pd-1', ['ref-one', 'ref-two', 'ref-three']))
			await waitFor(() => qrs.length >= 1, 'the first QR')
			// Past the 1000ms witness deadline: the chain
			// owns the attempt now, so no deadline close
			// may fire (rotation to ref-two lands ~1s).
			await sleep(1400)
			assert.equal(closes.length, 0, 'the witness cleared the deadline')
			assert.ok(qrs.length >= 2, 'the chain kept rotating')
			assert.equal(client.session.state(), 'awaiting-scan')
		} finally {
			await client.end().catch(() => {})
			await rig.close()
		}
	})
})
