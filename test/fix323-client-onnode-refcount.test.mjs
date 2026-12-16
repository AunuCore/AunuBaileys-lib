// fix323-client-onnode-refcount.test.mjs — HB-795 addendum 49.
//
// The client node-handler registry was a plain Set of handlers:
// two owners subscribing the same handler shared one entry, and
// the first owner's unsubscribe deleted the second owner's
// subscription silently. One (tag, handler) pair is now one
// refcounted registration (the bus pattern): it leaves only when
// its last live handle unsubscribes, and a spent handle can never
// delete a newer registration.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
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

test('HB-795 add. 49: the first owner\'s unsubscribe leaves the second owner subscribed', async () => {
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
		let calls = 0
		const handler = () => {
			calls += 1
		}
		const push = (id) =>
			pushNode(rig, {
				tag: 'message',
				attrs: { id, from: '6212345@s.whatsapp.net', type: 'chat' },
				content: []
			})
		const offFirst = client.session.onNode('message', handler)
		const offSecond = client.session.onNode('message', handler)
		await push('RC-1')
		await waitFor(() => calls >= 1, 'the shared handler runs')
		assert.equal(calls, 1, 'one (tag, handler) pair is one registration — one invocation per stanza')
		offFirst()
		await push('RC-2')
		await waitFor(() => calls >= 2, 'the second owner still receives stanzas after the first unsubscribes')
		offSecond()
		await push('RC-3')
		await sleep(250)
		assert.equal(calls, 2, 'the last unsubscribe removes the registration')
		// A spent handle must not delete a newer registration.
		const offThird = client.session.onNode('message', handler)
		offFirst()
		offSecond()
		await push('RC-4')
		await waitFor(() => calls >= 3, 'stale handles leave the new registration standing')
		offThird()
		await push('RC-5')
		await sleep(250)
		assert.equal(calls, 3)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
