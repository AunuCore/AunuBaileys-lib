// fix329-fix1315 — batch 3.0.29 item 48 (HB-1035 addendum 46):
// the core ack binding accepted ghost chats the receive
// binding never bound — a device-suffixed group, user 0, an
// overlong group segment, and a participant named 0 were all
// acked (or echoed), retiring stanzas no service committed.
// The ack bindings now take the receive bindings' segment
// discipline: non-zero capped digit segments and the
// per-class device rule.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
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

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }] }
	}

	if (child === 'count') {
		return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [{ tag: 'count', attrs: { value: '50' } }] }
	}

	return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const ackNodeFor = (rig, id) => rig.receivedNodes.find((node) => node.tag === 'ack' && node.attrs?.id === id)

test('fix1315: ghost chats draw no core ack; bound chats still ack', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// The handler settles normally; the ack verdict is
		// the core binding's alone.
		client.session.onNode('message', async () => undefined)
		const cases = [
			{ id: 'GHOST-DEV-GROUP', attrs: { from: '120363000000000000:5@g.us' }, acked: false },
			{ id: 'GHOST-ZERO-USER', attrs: { from: '0@s.whatsapp.net' }, acked: false },
			{ id: 'GHOST-OVERLONG', attrs: { from: '1234567890123456789012345678901234567890@g.us' }, acked: false },
			{ id: 'GHOST-ZERO-LID', attrs: { from: '0@lid' }, acked: false },
			{ id: 'OK-GROUP', attrs: { from: '120363000000000000@g.us' }, acked: true },
			{ id: 'OK-USER', attrs: { from: '628999@s.whatsapp.net' }, acked: true },
			{ id: 'OK-USER-DEVICE', attrs: { from: '628999:3@s.whatsapp.net' }, acked: true }
		]
		for (const { id, attrs } of cases) {
			await pushNode(rig, { tag: 'message', attrs: { id, type: 'text', ...attrs }, content: [] })
		}

		await sleep(600)
		for (const { id, acked } of cases) {
			assert.equal(ackNodeFor(rig, id) !== undefined, acked, id)
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('fix1315: a ghost participant is not echoed on the ack', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		client.session.onNode('message', async () => undefined)
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'GHOST-PARTICIPANT', from: '120363000000000000@g.us', participant: '0@s.whatsapp.net', type: 'text' },
			content: []
		})
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'OK-PARTICIPANT', from: '120363000000000000@g.us', participant: '628222@s.whatsapp.net', type: 'text' },
			content: []
		})
		await sleep(600)
		const ghostAck = ackNodeFor(rig, 'GHOST-PARTICIPANT')
		assert.ok(ghostAck !== undefined, 'the bound group chat still acks')
		assert.equal(ghostAck.attrs.participant, undefined, 'user 0 is never echoed as participant')
		const okAck = ackNodeFor(rig, 'OK-PARTICIPANT')
		assert.equal(okAck?.attrs.participant, '628222@s.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
