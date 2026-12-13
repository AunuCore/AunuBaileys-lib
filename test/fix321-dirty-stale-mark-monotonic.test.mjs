// fix321-dirty-stale-mark-monotonic.test.mjs — HB-1035 add. 11 (mark facet).
// A stale/replayed account_sync dirty mark regressed the persisted
// mark: clean(222) went out, then 150 was stored, so the next mark
// cleaned 150 and stored again — a clean+save+creds-event ping-pong.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const registeredCreds = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '12345@s.whatsapp.net', name: 'Rig User' },
		...extra
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const childTag = (node) => (Array.isArray(node.content) ? node.content[0]?.tag : undefined)
const cleanStamps = (rig) =>
	rig.receivedNodes
		.filter((node) => childTag(node) === 'clean' && node.content[0].attrs?.type === 'account_sync')
		.map((node) => node.content[0].attrs?.timestamp)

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

const pushDirty = async (rig, timestamp) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode({
				tag: 'ib',
				attrs: { from: '@s.whatsapp.net' },
				content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: String(timestamp) } }]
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

test('HB-1035 add. 11: a stale account_sync mark never regresses the persisted mark', async () => {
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
		initialCreds: registeredCreds({ lastAccountSyncTimestamp: 111 }),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await pushDirty(rig, 222)
		await waitFor(() => client.creds().lastAccountSyncTimestamp === 222, 'mark 222 persisted')
		await pushDirty(rig, 150)
		await waitFor(() => cleanStamps(rig).includes('222'), 'clean vouches for 222')
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(client.creds().lastAccountSyncTimestamp, 222, 'stale mark 150 must not regress the persisted mark')
		// A genuinely newer mark still advances.
		await pushDirty(rig, 333)
		await waitFor(() => client.creds().lastAccountSyncTimestamp === 333, 'mark 333 persisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
