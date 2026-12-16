// fix321-ack-bound-timer-dispose.test.mjs — HB-1035 add. 12.
// The per-stanza ack settle-bound timer had no owner registry:
// end() returned with one timer (and its stanza closure) still
// pending per hanging handler, unbounded under a flood.

import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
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

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const childTag = (node) => (Array.isArray(node.content) ? node.content[0]?.tag : undefined)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-1035 add. 12: end() clears every ack settle-bound timer', async () => {
	const liveTimeouts = new Set()
	const hook = createHook({
		init(asyncId, type) {
			if (type === 'Timeout') {
				liveTimeouts.add(asyncId)
			}
		},
		destroy(asyncId) {
			liveTimeouts.delete(asyncId)
		}
	})
	hook.enable()
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}
			if (childTag(node) === 'digest') {
				return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			}
			if (childTag(node) === 'count') {
				return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
			}
			if (childTag(node) === 'props') {
				return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
			}
			return replyIq(node)
		}
	})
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
		await sleep(400)
		const before = new Set(liveTimeouts)
		// Ten stanzas whose handlers never settle: each arms one
		// 5 s ack settle-bound timer.
		client.session.onNode('message', () => new Promise(() => {}))
		for (let i = 0; i < 10; i++) {
			const node = {
				tag: 'message',
				attrs: { id: `M${i}`, from: '628222@s.whatsapp.net', type: 'text' },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from([1, 2, 3]) }]
			}
			const deadline = Date.now() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode(node)
					break
				} catch (err) {
					if (Date.now() > deadline) {
						throw err
					}
					await sleep(20)
				}
			}
		}
		await sleep(300)
		const armed = [...liveTimeouts].filter((id) => !before.has(id))
		assert.ok(armed.length >= 10, `expected at least 10 ack-bound timers armed, saw ${armed.length}`)
		await client.end()
		await sleep(250)
		const surviving = armed.filter((id) => liveTimeouts.has(id))
		assert.equal(surviving.length, 0, 'no ack-bound timer may survive end()')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
		hook.disable()
	}
})
