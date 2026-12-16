// fix325-coord17-ack-bound-pipeline.test.mjs — batch
// 3.0.25 COORD17 item 424 (HB-1035 addendum 37): the core
// ack settle bound (5 s) sat below the messages receive
// pipeline's legitimate bounded stages (30 s lock bound),
// so a stanza still inside its bounded pipeline was acked
// before settlement — and the transient decline it reached
// afterwards could no longer withhold the ack, losing the
// stanza permanently. Handlers now declare their pipeline
// bound at registration and the core ack waits it out.
// Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED, createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const ackFor = (rig, id) => rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === id)

const pushMessage = async (rig, id) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode({
				tag: 'message',
				attrs: { id, from: '628222@s.whatsapp.net', type: 'text' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from([1, 2, 3]) }]
			})
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

test('item 424: a decline reached inside the declared pipeline bound still withholds the ack', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// The pipeline declines at 5.6 s — past the core's
		// 5 s floor, inside its declared 7 s bound.
		client.session.onNode('message', async () => {
			await sleep(5600)
			return ACK_DECLINED
		}, { settleBoundMs: 7000 })
		await pushMessage(rig, 'SLOW-DECLINE')
		await sleep(6100)
		assert.equal(ackFor(rig, 'SLOW-DECLINE'), false, 'no ack may leave before the declared pipeline bound settles the stanza')
		await sleep(1500)
		assert.equal(ackFor(rig, 'SLOW-DECLINE'), false, 'the decline inside the bound withholds the ack for good')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 424 control: an undeclared handler still acks at the 5 s floor', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		client.session.onNode('message', async () => {
			await sleep(5600)
			return ACK_DECLINED
		})
		await pushMessage(rig, 'FLOOR-ACK')
		await sleep(5600)
		assert.equal(ackFor(rig, 'FLOOR-ACK'), true, 'the floor bound still acks a handler that declared no pipeline bound')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 424: MessagesService declares its pipeline bound at registration', async () => {
	const registrations = []
	const port = {
		signal: {
			encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
			encryptForGroup: async () => new Uint8Array([1]),
			createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
			processPeerBundle: async () => {},
			decryptFromPeer: async () => new Uint8Array([1]),
			decryptFromGroup: async () => new Uint8Array([1]),
			processGroupDistribution: async () => {},
			resetPeer: async () => {},
			ownPreKeyBundle: async () => ({
				signedPreKey: { keyId: 1, keyPair: { publicKey: new Uint8Array(33).fill(7) }, signature: new Uint8Array(64).fill(9) },
				preKeys: [{ keyId: 2, keyPair: { publicKey: new Uint8Array(33).fill(10) } }]
			}),
			identityKeyPair: async () => ({ publicKey: new Uint8Array(33).fill(12) }),
			registrationId: async () => 4242,
			peerSessionInfo: async () => undefined
		},
		identity: new IdentityMap(),
		sent: [],
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler, options) {
			registrations.push({ tag, options })
			return () => {}
		},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const service = new MessagesService(port, new TypedBus(), {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		lockTimeoutMs: 6000
	})
	try {
		service.start()
		const message = registrations.find((entry) => entry.tag === 'message')
		assert.ok(message, 'the message handler registered')
		assert.ok(
			typeof message.options?.settleBoundMs === 'number' && message.options.settleBoundMs > 6000,
			`the declared bound must exceed the 6000ms pipeline lock bound, saw ${message.options?.settleBoundMs}`
		)
		const receipt = registrations.find((entry) => entry.tag === 'receipt')
		assert.ok(
			typeof receipt?.options?.settleBoundMs === 'number' && receipt.options.settleBoundMs > 6000,
			'the receipt chain declares its bound too'
		)
	} finally {
		service.dispose()
	}
})
