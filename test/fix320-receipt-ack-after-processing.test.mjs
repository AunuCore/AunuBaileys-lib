// fix320-receipt-ack-after-processing.test.mjs — HB-1035 addendum 10.
//
// The receipt handler returned void, so the core acked receipts at
// enqueue — a retry receipt dropped by dispose/overflow after that
// ack was never redelivered and the resend it asked for was lost.
// The handler now returns the processing promise; drops resolve
// ACK_DECLINED.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { TypedBus } from '../dist/esm/bus/bus.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}
	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}
	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}
	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}
	return replyIq(node)
}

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

const startRegistered = async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	return { rig, client }
}

const ackFor = (rig, id) => rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === id)
const retryReceipt = (id) => ({
	tag: 'receipt',
	attrs: { from: '628999@s.whatsapp.net', id, type: 'retry' },
	content: []
})

test('HB-1035 add. 10: core ack waits for retry-receipt processing', async () => {
	const { rig, client } = await startRegistered()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const store = new MemoryMessageStore()
	const originalGet = store.get.bind(store)
	if (originalGet) {
		store.get = async (...args) => {
			await gate
			return originalGet(...args)
		}
	}
	const service = new MessagesService(client.session, new TypedBus(), { store, sleep: async () => {} })
	service.start()
	try {
		await pushNode(rig, retryReceipt('R-GATED'))
		await new Promise((resolve) => setTimeout(resolve, 250))
		assert.equal(ackFor(rig, 'R-GATED'), false, 'no ack while receipt processing is gated')
		release()
		await waitFor(() => ackFor(rig, 'R-GATED'), 'ack after receipt processing')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 10: dispose before receipt processing declines the ack', async () => {
	const { rig, client } = await startRegistered()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const store = new MemoryMessageStore()
	const originalGet = store.get.bind(store)
	if (originalGet) {
		store.get = async (...args) => {
			await gate
			return originalGet(...args)
		}
	}
	const service = new MessagesService(client.session, new TypedBus(), { store, sleep: async () => {} })
	service.start()
	try {
		await pushNode(rig, retryReceipt('R-FIRST'))
		await pushNode(rig, retryReceipt('R-QUEUED'))
		await new Promise((resolve) => setTimeout(resolve, 150))
		service.dispose()
		release()
		await new Promise((resolve) => setTimeout(resolve, 400))
		assert.equal(ackFor(rig, 'R-QUEUED'), false, 'queued receipt dropped by dispose is not acked')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
