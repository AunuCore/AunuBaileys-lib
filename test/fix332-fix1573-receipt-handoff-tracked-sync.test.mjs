// fix332-fix1573 — batch 3.0.32 item 5 (HB-561 addendum 5,
// run-3071): the receipt-handoff mark (HB-561 addendum 2)
// never reached two ack paths. sendNodeTracked recorded no
// handoff outcome at all, so a receipt failing on the
// tracked path left no mark; and the synchronous ack
// branch acked straight past a standing mark. The tracked
// path now records like sendNode (only a confirmed handoff
// clears), and both ack decisions consume the mark through
// one helper. Fully offline: a real client over the
// documented host seams (identity cipher, recording
// transport).

import assert from 'node:assert/strict'
import test from 'node:test'

import { ACK_DECLINED, createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rootPair = generateX25519KeyPair()

const decodeFrames = (frames) => {
	const nodes = []
	for (const frame of frames) {
		const len = (frame[0] << 16) | (frame[1] << 8) | frame[2]
		nodes.push(decodeNode(frame.subarray(3, 3 + len)))
	}
	return nodes
}

const makeClient = () => {
	const frames = []
	const transport = {
		send: (frame) => { frames.push(new Uint8Array(frame)) },
		close: () => undefined,
		dispose: () => undefined
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		transportFactory: () => transport
	})
	client.isOpen = true
	client.cipher = { encrypt: (bytes) => new Uint8Array(bytes) }
	client.transport = transport
	return { client, frames }
}

const CHAT = '62111@s.whatsapp.net'
const msg = (id) => ({ tag: 'message', attrs: { id, from: CHAT, type: 'text' }, content: [{ tag: 'enc', attrs: {}, content: new Uint8Array([1]) }] })
const goodReceipt = (id) => ({ tag: 'receipt', attrs: { id, to: CHAT } })
const badReceipt = (id) => ({ tag: 'receipt', attrs: { id, to: CHAT }, content: 12345 })

const summarize = (frames) => {
	const nodes = decodeFrames(frames)
	return {
		ack: nodes.some((n) => n.tag === 'ack'),
		receipt: nodes.some((n) => n.tag === 'receipt')
	}
}

const runCase = async (id, makeHandler) => {
	const { client, frames } = makeClient()
	const keepalive = setInterval(() => {}, 25)
	try {
		client.onNode('message', makeHandler(client), { settleBoundMs: 50 })
		client.routeNode(msg(id))
		await sleep(60)
		return summarize(frames)
	} finally {
		clearInterval(keepalive)
		await client.end()
	}
}

test('fix1573 setup: the bad receipt really fails encoding', () => {
	assert.throws(() => encodeNode(badReceipt('F1573-X')))
})

test('fix1573: a sync handler whose sendNode receipt fails declines the ack', async () => {
	const { ack, receipt } = await runCase('F1573-T1', (client) => () => {
		try { client.sendNode(badReceipt('F1573-T1')) } catch {}
		return undefined
	})
	assert.equal(receipt, false)
	assert.equal(ack, false, 'the sync ack must consult the handoff mark')
})

test('fix1573: an async handler whose tracked receipt fails declines the ack', async () => {
	const { ack, receipt } = await runCase('F1573-T2', (client) => async () => {
		try { await client.sendNodeTracked(badReceipt('F1573-T2')) } catch {}
		return undefined
	})
	assert.equal(receipt, false)
	assert.equal(ack, false, 'the tracked path must record the handoff failure')
})

test('fix1573: a tracked receipt success clears an earlier sendNode failure mark', async () => {
	const { ack, receipt } = await runCase('F1573-T3', (client) => async () => {
		try { client.sendNode(badReceipt('F1573-T3')) } catch {}
		await client.sendNodeTracked(goodReceipt('F1573-T3'))
		return undefined
	})
	assert.equal(receipt, true)
	assert.equal(ack, true)
})

test('fix1573 control: an async sendNode receipt failure declines the ack', async () => {
	const { ack, receipt } = await runCase('F1573-C1', (client) => async () => {
		try { client.sendNode(badReceipt('F1573-C1')) } catch {}
		return undefined
	})
	assert.equal(receipt, false)
	assert.equal(ack, false)
})

test('fix1573 control: a sync sendNode receipt success sends receipt and ack', async () => {
	const { ack, receipt } = await runCase('F1573-C2', (client) => () => {
		client.sendNode(goodReceipt('F1573-C2'))
		return undefined
	})
	assert.equal(receipt, true)
	assert.equal(ack, true)
})

test('fix1573 control: a tracked receipt success sends receipt and ack', async () => {
	const { ack, receipt } = await runCase('F1573-C3', (client) => async () => {
		await client.sendNodeTracked(goodReceipt('F1573-C3'))
		return undefined
	})
	assert.equal(receipt, true)
	assert.equal(ack, true)
})

test('fix1573 control: an explicit handler decline still withholds the ack', async () => {
	const { ack } = await runCase('F1573-C4', () => async () => ACK_DECLINED)
	assert.equal(ack, false)
})
