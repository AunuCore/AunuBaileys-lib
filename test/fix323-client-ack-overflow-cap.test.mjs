// fix323-client-ack-overflow-cap.test.mjs — HB-1035 addendum 18.
//
// The ack overflow deadline queue had no cap of its own: past the
// 1,000 armed settle-bound timers, every further ackable stanza
// retained its ack closure in the overflow set until its 5 s
// deadline, so retention scaled with flood rate × bound —
// invariant A (every collection bounded, eviction written down)
// did not hold. The queue is now capped too; past the cap a
// stanza is acked immediately (its bound shortens to zero, the
// ack is never dropped).

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 15000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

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

test('HB-1035 add. 18: past both ack caps a stanza is acked immediately instead of retained', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// No handler ever settles: stanza 1..1000 arm bound timers,
		// 1001..2000 fill the overflow queue, and 2001 stands past
		// both caps.
		client.session.onNode('message', () => new Promise(() => {}))
		const total = 2001
		for (let i = 0; i < total; i += 1) {
			await pushNode(rig, {
				tag: 'message',
				attrs: { id: `OV-${i}`, from: '6212345@s.whatsapp.net', type: 'chat' },
				content: []
			})
		}

		const ackIndex = (id) => rig.receivedNodes.findIndex((node) => node.tag === 'ack' && node.attrs?.id === id)
		await waitFor(() => ackIndex(`OV-${total - 1}`) >= 0, 'the past-cap stanza is acked')
		const pastCap = ackIndex(`OV-${total - 1}`)
		const firstBounded = ackIndex('OV-0')
		assert.ok(
			firstBounded === -1 || pastCap < firstBounded,
			'the past-cap ack lands at once, ahead of the first stanza\'s 5 s bound ack — it was not retained in an unbounded queue'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
