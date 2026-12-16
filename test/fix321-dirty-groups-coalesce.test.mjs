// fix321-dirty-groups-coalesce.test.mjs — HB-1035 add. 11 (groups facet).
// Every ib/dirty groups stanza triggered a full participating fetch
// plus a clean, with no coalesce: N small stanzas amplified into
// N fetches + N cleans.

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
const participatingCount = (rig) => rig.receivedNodes.filter((node) => childTag(node) === 'participating').length
const groupsCleanCount = (rig) =>
	rig.receivedNodes.filter((node) => childTag(node) === 'clean' && node.content[0].attrs?.type === 'groups').length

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

test('HB-1035 add. 11: five dirty-groups stanzas coalesce into one fetch and one clean', async () => {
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
		initialCreds: registeredCreds(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const pushGroups = async () => {
			const deadline = Date.now() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode({
						tag: 'ib',
						attrs: { from: '@s.whatsapp.net' },
						content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
					})
					return
				} catch (err) {
					if (Date.now() > deadline) {
						throw err
					}
					await new Promise((resolve) => setTimeout(resolve, 20))
				}
			}
		}
		for (let i = 0; i < 5; i++) {
			await pushGroups()
		}
		await waitFor(() => groupsCleanCount(rig) >= 1, 'groups clean')
		await new Promise((resolve) => setTimeout(resolve, 400))
		assert.equal(participatingCount(rig), 1, 'one participating fetch per coalesce window')
		assert.equal(groupsCleanCount(rig), 1, 'one groups clean per coalesce window')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
