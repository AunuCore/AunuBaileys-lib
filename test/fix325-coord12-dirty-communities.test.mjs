// fix325-coord12-dirty-communities.test.mjs — batch 3.0.25
// COORD12 item 370 (HB-1035 addendum 36): a dirty `communities`
// mark drew no answer at all — no participating fetch, no clean
// — so the server re-marked it on every reconnect. The recorded
// parity answers with the participating communities fetch, then
// the `groups` clean; the result reaches the communities
// surface and marks coalesce inside the groups window.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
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

test('item 370: a communities dirty mark draws the participating fetch and the groups clean', async () => {
	const counts = { participating: 0 }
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
						tag: 'communities',
						attrs: {},
						content: [
							{
								tag: 'community',
								attrs: { id: X.split('@')[0], subject: 'Synced Community' },
								content: [{ tag: 'parent', attrs: {} }]
							}
						]
					}
				])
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
		bus.on('groups.update', (payload) => busGroups.push(...payload.groups))
		const communities = new CommunitiesService(client.session, bus)
		await pushNode(rig, { tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'communities' } }]
		})
		await waitFor(() => rig.receivedNodes.some((node) => cleanType(node) === 'groups'), 'groups clean for communities mark')
		assert.equal(counts.participating, 1, 'the mark draws one participating fetch')
		assert.ok(
			busGroups.some((group) => group.id === X && group.subject === 'Synced Community'),
			'the fetched result reaches the communities surface'
		)
		assert.equal(rig.receivedNodes.some((node) => cleanType(node) === 'communities'), false, 'the clean type is groups, as recorded')

		// A repeat mark inside the coalesce window draws no
		// second fetch. HB-1035 add. 44: a mark landing while
		// the fetch is still in flight arms a follow-up fetch
		// instead, so the repeat must land after the first
		// fetch fully settles (clean answered and processed).
		await new Promise((resolve) => setTimeout(resolve, 300))
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'communities' } }]
		})
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(counts.participating, 1, 'repeat marks coalesce inside the window')
		communities.dispose()
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
