// fix328-fix1204 — HB-1035 addendum 44: a dirty-groups
// mark arriving while the participating fetch was still
// running queued a second link, but the coalesce window
// (anchored at the first fetch's start) folded it into
// the snapshot that predated its change — the clean
// vouched for a sync the host never received. A mark
// that lands during a fetch now re-arms one follow-up
// fetch after the clean; marks repeating after a fetch
// still coalesce inside the window.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const participant = (jid) => ({ tag: 'participant', attrs: { jid } })
const groupNode = (id, subject, children, size) => ({
	tag: 'group',
	attrs: { id, subject, ...(size !== undefined ? { size: String(size) } : {}) },
	content: children
})

const waitFor = async (predicate, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

test('HB-1035 add. 44: a mark during the fetch draws a second fetch with the newer snapshot', async () => {
	const replyIq = (node, content = []) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' }, content })
	let participatingCount = 0
	const syncSubjects = []
	const script = (node, connection) => {
		if (node.tag !== 'iq' || !node.attrs?.id) {
			return undefined
		}

		const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
		if (child === 'participating') {
			participatingCount += 1
			const subject = participatingCount === 1 ? 'Sebelum' : 'Sesudah'
			const reply = replyIq(node, [{ tag: 'groups', attrs: {}, content: [groupNode('120363000000000016@g.us', subject, [participant('628111@s.whatsapp.net')], 1)] }])
			setTimeout(() => {
				try {
					connection.sendNode(reply)
				} catch {}
			}, 400)
			return undefined
		}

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
	const rig = await startFakeServer({ script })
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})
	client.onParticipatingSync((sync) => {
		const groups = sync.result?.content?.find((c) => c.tag === 'groups')?.content ?? []
		for (const g of groups) {
			syncSubjects.push(g.attrs?.subject)
		}
	})
	const pushNode = async (node) => {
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
	try {
		await client.connect()
		await pushNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await sleep(100)
		const dirtyGroups = () => ({ tag: 'ib', attrs: { from: '@s.whatsapp.net' }, content: [{ tag: 'dirty', attrs: { type: 'groups' } }] })
		await pushNode(dirtyGroups())
		await waitFor(() => participatingCount === 1, 'fetch1 started')
		// The second mark lands while fetch1 is still running:
		// its snapshot ('Sebelum') predates this mark's change.
		await pushNode(dirtyGroups())
		await waitFor(() => participatingCount === 2, 'fetch2 after the in-flight mark')
		await waitFor(() => syncSubjects.includes('Sesudah'), 'newer snapshot synced')
		await sleep(300)
		assert.equal(participatingCount, 2, 'exactly one follow-up fetch')
		assert.deepEqual(syncSubjects, ['Sebelum', 'Sesudah'])
		const cleans = rig.receivedNodes.filter((n) => n.attrs?.xmlns === 'urn:xmpp:whatsapp:dirty').length
		assert.ok(cleans >= 1, 'the clean still vouches after each fetch')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
