// Fix 3.0.26 regression tests — HB-561 addendum 2 (item
// 151): a delivery-receipt handoff failure did not affect
// the stanza ack — the handler completed, the core acked,
// and the server never redelivered, so the receipt was lost
// for good (HB-561's redelivery premise never fired). The
// client now records receipt handoff outcomes by message
// id and the ack decision declines a stanza whose receipt
// failed, so the server redelivers and the receipt
// retries. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { acksFor, makeClient, makeRig, registeredRaw, sleep, waitFor } from './helpers/fix326-b2-rig.mjs'

const messageStanza = (id) => ({ tag: 'message', attrs: { id, from: '628123456789@s.whatsapp.net', type: 'chat' }, content: [] })

test('HB-561 add. 2: a failed receipt handoff declines the stanza ack', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		let receiptAttempts = 0
		client.session.onNode('message', async (node) => {
			receiptAttempts += 1
			try {
				// A receipt whose content cannot encode: the
				// handoff fails before encryption (no poison),
				// exactly the contained failure the messages
				// service reports as receipt-failed.
				client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'delivery' }, content: 42 })
			} catch {
				// Contained, like the service's receipt-failed path.
			}
		})
		holder.transport.sendNode(messageStanza('RCPT-FAIL-1'))
		await waitFor(() => receiptAttempts >= 1, 'the receipt handoff is attempted')
		await sleep(300)
		assert.equal(acksFor(rig, 'RCPT-FAIL-1').length, 0, 'the ack is declined so the server redelivers')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-561 add. 2: a confirmed receipt handoff still acks', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		client.session.onNode('message', async (node) => {
			client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'delivery' } })
		})
		holder.transport.sendNode(messageStanza('RCPT-OK-1'))
		await waitFor(() => acksFor(rig, 'RCPT-OK-1').length >= 1, 'the ack goes out after a confirmed receipt')
		const receipts = rig.receivedPlain.filter((node) => node.tag === 'receipt' && node.attrs?.id === 'RCPT-OK-1')
		assert.equal(receipts.length, 1)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-561 add. 2: a stanza with no receipt at stake still acks', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		client.session.onNode('message', async () => {})
		holder.transport.sendNode(messageStanza('PLAIN-1'))
		await waitFor(() => acksFor(rig, 'PLAIN-1').length >= 1, 'the plain ack')
	} finally {
		await client.end().catch(() => {})
	}
})
