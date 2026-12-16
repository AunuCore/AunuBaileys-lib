// fix320-ack-after-commit.test.mjs — HB-1035 addendum 8 regression.
//
// The add. 2 ack-settle contract only saw handler-returned
// promises; MessagesService's message handler returned void after
// enqueueReceive, so the core acked at enqueue — before decrypt
// and commit. A stanza dropped by dispose/overflow after that ack
// was lost permanently (the server never redelivers an acked
// stanza). The handler now returns the processing promise, and
// uncommitted drops resolve ACK_DECLINED so no ack is sent.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ACK_DECLINED, createClient } from '../dist/esm/client/index.js'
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

const encMessage = (id) => ({
	tag: 'message',
	attrs: { id, from: '628999@s.whatsapp.net', type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.alloc(64, 3) }]
})

const ackFor = (rig, id) => rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === id)

test('HB-1035 add. 8: core ack waits for receive processing, not enqueue', async () => {
	const { rig, client } = await startRegistered()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const provider = client.session.signal
	const originalDecrypt = provider.decryptFromPeer.bind(provider)
	provider.decryptFromPeer = async (...args) => {
		await gate
		return originalDecrypt(...args)
	}
	const service = new MessagesService(client.session, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: async () => {}
	})
	service.start()
	try {
		await pushNode(rig, encMessage('MSG-GATED'))
		await new Promise((resolve) => setTimeout(resolve, 250))
		assert.equal(ackFor(rig, 'MSG-GATED'), false, 'no ack while decrypt/commit is still gated')
		release()
		await waitFor(() => ackFor(rig, 'MSG-GATED'), 'ack after processing completes')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 8: dispose mid-processing declines the ack', async () => {
	const { rig, client } = await startRegistered()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const provider = client.session.signal
	const originalDecrypt = provider.decryptFromPeer.bind(provider)
	provider.decryptFromPeer = async (...args) => {
		await gate
		return originalDecrypt(...args)
	}
	const service = new MessagesService(client.session, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: async () => {}
	})
	service.start()
	try {
		await pushNode(rig, encMessage('MSG-DROPPED'))
		await new Promise((resolve) => setTimeout(resolve, 150))
		service.dispose()
		release()
		await new Promise((resolve) => setTimeout(resolve, 400))
		assert.equal(ackFor(rig, 'MSG-DROPPED'), false, 'uncommitted stanza is not acked; the server redelivers it')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 8: a handler resolving ACK_DECLINED declines the core ack', async () => {
	const { rig, client } = await startRegistered()
	try {
		client.session.onNode('message', async () => ACK_DECLINED)
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'MSG-DECLINED', from: '628999@s.whatsapp.net', type: 'text' },
			content: []
		})
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(ackFor(rig, 'MSG-DECLINED'), false, 'declined stanza gets no ack')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
