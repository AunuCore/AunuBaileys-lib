// Follow-up regression tests (HB-536): PresenceService must subscribe
// to inbound `presence`/`chatstate` stanzas and surface them as
// `presence.update` events per peer — the pre-fix service registered no
// handler at all, so peer presence and typing never reached the bus and
// presenceSubscribe led nowhere. Fully offline, against the fake-server
// rig (same shape as the run-1439 probe).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import {
	MemoryCredsStore,
	generateX25519KeyPair
} from '../dist/esm/kernel/session/index.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const ME_JID = '628111@s.whatsapp.net'
const PEER_JID = '628222@s.whatsapp.net'

const pairingCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: ME_JID, name: 'Presence Test' }
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

/** One connected client + a started PresenceService on its session port. */
const makeService = async (t) => {
	const rig = await startFakeServer({ script: () => undefined })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: new MemoryCredsStore(),
		initialCreds: pairingCreds()
	})
	const bus = new TypedBus()
	const service = new PresenceService(client.session, bus)
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	t.after(async () => {
		service.dispose()
		await client.end()
		await rig.close()
	})
	await client.connect()
	await waitFor(() => client.session.state() === 'registered', 'registered')
	service.start()
	return { rig, client, service, events }
}

const pushWhenReady = async (rig, node, label) => {
	const deadline = Date.now() + 3000
	for (;;) {
		try {
			rig.sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw new Error(`rig never ready for ${label}: ${err.message}`)
			}

			await sleep(10)
		}
	}
}

const presenceOf = (payload, jid) => payload.presences[jid]

const assertPeerPresence = (events, index, jid, expected) => {
	const payload = events[index]
	assert.equal(payload.id, jid)
	const entry = presenceOf(payload, jid)
	assert.equal(typeof entry, 'object')
	assert.equal(entry.lastKnownPresence, expected)
	assert.equal(typeof entry.lastSeen, 'number')
	assert.ok(Math.abs(Date.now() - entry.lastSeen) < 60_000, 'lastSeen is the receipt time')
}

// ---- tests ------------------------------------------------------------------

test('T1 inbound presence available emits presence.update for the peer', async (t) => {
	const { rig, events } = await makeService(t)
	await pushWhenReady(rig, { tag: 'presence', attrs: { from: PEER_JID, type: 'available' } }, 'presence')
	await waitFor(() => events.length >= 1, 'presence.update for available')
	assert.equal(events.length, 1)
	assertPeerPresence(events, 0, PEER_JID, 'available')
})

test('T2 inbound chatstate composing, recording and paused map to presence.update', async (t) => {
	const { rig, events } = await makeService(t)
	const chatstate = (content) => ({
		tag: 'chatstate',
		attrs: { from: PEER_JID, to: ME_JID },
		content
	})
	await pushWhenReady(rig, chatstate([{ tag: 'composing', attrs: {} }]), 'composing')
	await waitFor(() => events.length >= 1, 'presence.update for composing')
	assertPeerPresence(events, 0, PEER_JID, 'composing')
	await pushWhenReady(rig, chatstate([{ tag: 'composing', attrs: { media: 'audio' } }]), 'recording')
	await waitFor(() => events.length >= 2, 'presence.update for recording')
	assertPeerPresence(events, 1, PEER_JID, 'recording')
	await pushWhenReady(rig, chatstate([{ tag: 'paused', attrs: {} }]), 'paused')
	await waitFor(() => events.length >= 3, 'presence.update for paused')
	assertPeerPresence(events, 2, PEER_JID, 'paused')
	assert.equal(events.length, 3)
})

test('T3 presenceSubscribe sends the subscribe stanza and the peer answer emits an event', async (t) => {
	const { rig, service, events } = await makeService(t)
	await service.presenceSubscribe(PEER_JID)
	const isSubscribe = (node) =>
		node.tag === 'presence' && node.attrs?.type === 'subscribe' && node.attrs?.to === PEER_JID
	await waitFor(() => rig.receivedNodes.some(isSubscribe), 'subscribe stanza at the rig')
	assert.equal(rig.receivedNodes.some(isSubscribe), true, 'subscribe stanza must go out')
	await pushWhenReady(rig, { tag: 'presence', attrs: { from: PEER_JID, type: 'unavailable' } }, 'unavailable')
	await waitFor(() => events.length >= 1, 'presence.update for unavailable')
	assertPeerPresence(events, 0, PEER_JID, 'unavailable')
})

test('T4 malformed stanzas never throw and never emit a bogus event', async (t) => {
	const { rig, events } = await makeService(t)
	// presence with no sender
	await pushWhenReady(rig, { tag: 'presence', attrs: { type: 'available' } }, 'presence without from')
	// presence handshake type, not an availability answer
	await pushWhenReady(rig, { tag: 'presence', attrs: { from: PEER_JID, type: 'subscribe' } }, 'presence subscribe')
	// chatstate whose content is a string, not an array of nodes
	await pushWhenReady(
		rig,
		{ tag: 'chatstate', attrs: { from: PEER_JID, to: ME_JID }, content: 'garbage' },
		'chatstate string content'
	)
	// chatstate with only an unrecognised child
	await pushWhenReady(
		rig,
		{
			tag: 'chatstate',
			attrs: { from: PEER_JID, to: ME_JID },
			content: [{ tag: 'gone', attrs: {} }]
		},
		'chatstate unknown child'
	)
	// chatstate with no sender
	await pushWhenReady(
		rig,
		{ tag: 'chatstate', attrs: { to: ME_JID }, content: [{ tag: 'composing', attrs: {} }] },
		'chatstate without from'
	)
	await sleep(300)
	assert.deepEqual(events, [])
})

test('T4 dispose unregisters the handlers and a double start registers only once', async (t) => {
	const { rig, service, events } = await makeService(t)
	service.start()
	await pushWhenReady(rig, { tag: 'presence', attrs: { from: PEER_JID, type: 'available' } }, 'presence')
	await waitFor(() => events.length >= 1, 'presence.update after double start')
	assert.equal(events.length, 1, 'one event per stanza, not one per start() call')
	service.dispose()
	await pushWhenReady(rig, { tag: 'presence', attrs: { from: PEER_JID, type: 'unavailable' } }, 'presence after dispose')
	await pushWhenReady(
		rig,
		{
			tag: 'chatstate',
			attrs: { from: PEER_JID, to: ME_JID },
			content: [{ tag: 'composing', attrs: {} }]
		},
		'chatstate after dispose'
	)
	await sleep(300)
	assert.equal(events.length, 1, 'no event after dispose')
})

test('control: sendPresenceUpdate available still emits the self-echo', async (t) => {
	const { service, events } = await makeService(t)
	await service.sendPresenceUpdate('available')
	await waitFor(() => events.length >= 1, 'self-echo presence.update')
	// HB-795 addendum 38 (G49): the self-echo now carries
	// its state under the canonical id, like the inbound shape.
	assert.equal(events.length, 1)
	assert.equal(events[0].id, ME_JID)
	assert.equal(events[0].presences[ME_JID].lastKnownPresence, 'available')
	assert.equal(typeof events[0].presences[ME_JID].lastSeen, 'number')
})
