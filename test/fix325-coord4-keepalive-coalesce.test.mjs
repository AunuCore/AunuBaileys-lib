// fix325-coord4-keepalive-coalesce.test.mjs — batch
// 3.0.25 COORD4 item 293 (HB-1023 addendum 3).
//
// The keepalive fired a w:p ping every tick with no
// in-flight guard: a delayed ping answer piled up
// pending pings (slot + timer + wire each) while other
// frames kept liveness green. One ping in flight at a
// time; ticks skip while it is outstanding.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

test('item 293 / HB-1023 add. 3: delayed ping answers do not pile up pending pings', async () => {
	let pings = 0
	const rig = await startFakeServer({
		script: (node, connection) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			if (node.attrs?.xmlns === 'w:p') {
				pings += 1
				const id = node.attrs.id
				setTimeout(() => {
					try {
						connection.sendNode({ tag: 'iq', attrs: { id, type: 'result', from: '@s.whatsapp.net' }, content: [] })
					} catch {
						// The client may already be gone.
					}
				}, 700)
				return undefined
			}

			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		keepAliveIntervalMs: 100,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await sleep(1600)
		assert.ok(pings >= 1, 'the keepalive pinged at all')
		assert.ok(pings <= 4, `one ping in flight at a time (saw ${pings} pings in 1.6s with 700ms answers)`)
		assert.equal(client.session.state(), 'registered', 'liveness held throughout')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
