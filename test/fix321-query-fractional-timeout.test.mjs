// fix321-query-fractional-timeout.test.mjs — HB-547 add. 6.
// query() rounded its timeout without the 1 ms floor every sibling
// sanitizer carries: 0.4 ms became a 0 ms timer and the query
// failed before any answer could arrive.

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

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const childTag = (node) => (Array.isArray(node.content) ? node.content[0]?.tag : undefined)

test('HB-547 add. 6: a 0.4 ms query timeout floors at 1 ms, never 0 ms', async () => {
	const rig = await startFakeServer({
		onStanza: (node, connection) => {
			if (childTag(node) === 'probe') {
				setTimeout(() => {
					try {
						connection.sendNode(replyIq(node))
					} catch {
						// The query already timed out; the late reply is inert.
					}
				}, 40)
			}
		},
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}
			if (childTag(node) === 'probe') {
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
		initialCreds: registeredCreds(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const probe = { tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'probe' }, content: [{ tag: 'probe', attrs: {} }] }
		await assert.rejects(
			() => client.session.query(probe, 0.4),
			(err) => err && err.code === 'session/query-timeout' && err.context?.timeoutMs === 1 && /within 1ms/.test(err.message)
		)
		// Control: a normal timeout resolves against the same rig.
		const ok = await client.session.query(probe, 2000)
		assert.equal(ok.attrs.type, 'result')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
