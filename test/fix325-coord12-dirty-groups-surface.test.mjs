// fix325-coord12-dirty-groups-surface.test.mjs — batch 3.0.25
// COORD12 item 369 (HB-1035 addendum 35): the core answered a
// dirty-groups mark by fetching participating and discarding
// the result — the clean vouched for a sync no cache received,
// and the host refetched what the core had just fetched. The
// result now reaches the groups service (cache write + absent
// eviction + groups.update) before the clean departs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const X = '120363000000000001@g.us'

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
const cleanType = (node) => (childTag(node) === 'clean' ? node.content[0].attrs?.type : undefined)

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

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

test('item 369: the dirty-groups participating result reaches the groups cache before the clean', async () => {
	const order = []
	const counts = { participating: 0, metadata: 0 }
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = childTag(node)
			if (child === 'digest') {
				return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			}

			if (child === 'count') {
				return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
			}

			if (child === 'props') {
				return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
			}

			if (child === 'participating') {
				counts.participating += 1
				return replyIq(node, [
					{
						tag: 'groups',
						attrs: {},
						content: [{ tag: 'group', attrs: { id: X.split('@')[0], subject: 'Synced Subject' } }]
					}
				])
			}

			if (child === 'query') {
				counts.metadata += 1
				return replyIq(node, [{ tag: 'group', attrs: { id: X.split('@')[0], subject: 'Refetched Subject' } }])
			}

			if (child === 'clean') {
				order.push('clean')
				return replyIq(node)
			}

			return replyIq(node)
		}
	})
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
		const bus = new TypedBus()
		const busGroups = []
		bus.on('groups.update', (payload) => {
			order.push('bus')
			busGroups.push(...payload.groups)
		})
		const groups = new GroupsService(client.session, bus)
		await pushNode(rig, { tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'groups' } }]
		})
		await waitFor(() => rig.receivedNodes.some((node) => cleanType(node) === 'groups'), 'groups clean')
		assert.equal(counts.participating, 1)
		assert.ok(busGroups.some((group) => group.id === X && group.subject === 'Synced Subject'), 'participating result must surface on the bus')
		assert.ok(order.indexOf('bus') < order.indexOf('clean'), 'the result surfaces before the clean vouches for it')
		const metadata = await groups.getGroupMetadata(X)
		assert.equal(metadata.subject, 'Synced Subject')
		assert.equal(counts.metadata, 0, 'the core fetch filled the cache — no host refetch')
		groups.dispose()
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
