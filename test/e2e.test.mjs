// Wave 5 E2E: the full connect -> pairing -> send -> receive -> end
// flow against the scripted fake-server rig, offline on loopback only.
//
// The rig plays the server: it runs the Noise XX responder side, and
// its second EngineSignalProvider plays the peer, so the ciphertext on
// the wire is real end-to-end Signal encryption in both directions —
// the rig must actually decrypt what the client sends, and the client
// must actually decrypt what the rig sends. Nothing here touches a
// real network or a real service.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const ME_JID = '628111@s.whatsapp.net'
const PEER_JID = '628222@s.whatsapp.net'
const ME_ID = '628111'
const PEER_ID = '628222'
const instantSleep = async () => {}

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const pairingCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: ME_JID, name: 'E2E User' }
	}
}

/** One pre-key bundle for a provider: identity + signed pre-key + one one-time pre-key. */
const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

/**
 * A client connected to a rig that answers iq queries generically
 * but drives no other replies — not yet paired: no `me`, so the
 * handshake lands in awaiting-scan. Reconnect is off so end() is
 * provably terminal.
 */
const connectUnregistered = async () => {
	// HB-1035 addendum 57: post-login housekeeping runs its
	// establishment legs sequentially (count → upload → passive
	// → digest), so the rig answers iq queries generically —
	// a fully silent rig would park the digest leg behind the
	// count query timeout, which is rig behaviour, not the
	// end() behaviour under test.
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				const child = Array.isArray(node.content) ? node.content[0] : undefined
				if (node.attrs.xmlns === 'encrypt' && child?.tag === 'count') {
					return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [{ tag: 'count', attrs: { value: '30' } }] }
				}
				if (node.attrs.xmlns === 'encrypt' && child?.tag === 'digest') {
					return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [{ tag: 'digest', attrs: {}, content: new Uint8Array(32) }] }
				}
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [] }
			}
			return undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		reconnect: { enabled: false }
	})
	await client.connect()
	return { rig, client }
}

/** connectUnregistered + the full pairing port flow, ending registered. */
const pairedClient = async () => {
	const { rig, client } = await connectUnregistered()
	assert.equal(client.session.state(), 'awaiting-scan')
	client.supplyChallenge({ kind: 'qr', value: 'E2E-QR-1' })
	await client.completePairing(pairingCreds())
	assert.equal(client.session.state(), 'registered')
	// HB-1035 add. 22: the success stanza follows pair-success
	// on the wire and launches post-login housekeeping. The
	// pairing reconnect may still be installing its cipher
	// server-side, so retry until the rig can send.
	for (let attempt = 0; ; attempt += 1) {
		try {
			rig.sendNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
			break
		} catch (err) {
			if (attempt >= 100) {
				throw err
			}

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
	return { rig, client }
}

/**
 * Wire the rig's peer provider to the client's signal provider (both
 * directions): the rig can decrypt the client's first message, and the
 * client can decrypt the rig's. Returns the peer provider.
 */
const peerProviders = async (client) => {
	const rigProvider = new EngineSignalProvider()
	await rigProvider.processPeerBundle(ME_ID, await bundleFor(client.session.signal))
	return rigProvider
}

const startService = (client) => {
	const service = new MessagesService(client.session, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: instantSleep
	})
	service.start()
	return service
}

// ---- (a) connect + Noise XX handshake --------------------------------------

test('e2e (a): createClient + connect() handshakes Noise XX with the rig and lands in awaiting-scan', async () => {
	const rig = await startFakeServer({ script: () => undefined })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		reconnect: { enabled: false }
	})
	const connections = []
	client.events.on('connection', (payload) => connections.push(payload.state))
	try {
		await client.connect()
		assert.ok(connections.includes('open'), 'the connection event reports open')
		assert.equal(client.session.state(), 'awaiting-scan')
		assert.equal(rig.connections.length, 1, 'exactly one rig connection: no reconnect loop')
		assert.equal(rig.connections[0].closed, false)
	} finally {
		await client.end()
		await rig.close()
	}
})

// ---- (b) pairing ------------------------------------------------------------

test('e2e (b): unregistered pairing — qr challenge, then completePairing saves before the creds event and registers', async () => {
	const { rig, client } = await connectUnregistered()
	const qrEvents = []
	let credsEventPayload
	let savedBeforeEvent = false
	client.events.on('qr', (payload) => qrEvents.push(payload))
	client.events.on('creds', (payload) => {
		credsEventPayload = payload
		savedBeforeEvent = client.session.creds()?.me?.id === ME_JID
	})
	try {
		assert.equal(client.session.state(), 'awaiting-scan')
		client.supplyChallenge({ kind: 'qr', value: 'E2E-QR-1', expiresAt: 1_800_000_000_000 })
		assert.deepEqual(qrEvents, [{ value: 'E2E-QR-1', expiresAt: 1_800_000_000_000 }])
		assert.equal(client.session.state(), 'awaiting-scan')

		await client.completePairing(pairingCreds())
		assert.equal(client.session.state(), 'registered')
		assert.equal(savedBeforeEvent, true, 'creds are stored before the creds event fires')
		assert.equal(credsEventPayload.creds.me.id, ME_JID)
		assert.equal(credsEventPayload.creds.registrationId, 4242)
		assert.equal(credsEventPayload.creds.identityKeyPublic.length, 32)
		// The event carries the redacted public view only.
		assert.equal(credsEventPayload.creds.identityKey, undefined)
		assert.equal(credsEventPayload.creds.noiseKey, undefined)
	} finally {
		await client.end()
		await rig.close()
	}
})

// ---- (c) send: the rig decrypts the client's Signal ciphertext --------------

test('e2e (c): MessagesService sends text; the rig peer decrypts real Signal ciphertext (pkmsg)', async () => {
	const { rig, client } = await pairedClient()
	const rigProvider = await peerProviders(client)
	const service = startService(client)
	try {
		const sent = await service.send(
			PEER_JID,
			{ text: 'halo dari klien' },
			{ peerBundle: await bundleFor(rigProvider) }
		)
		assert.equal(sent.fromMe, true)

		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'message' && node.attrs.id === sent.id),
			'rig receives the message stanza'
		)
		const node = rig.receivedNodes.find((n) => n.tag === 'message' && n.attrs.id === sent.id)
		assert.ok(node)
		assert.equal(node.attrs.to, PEER_JID)
		const enc = node.content.find((child) => child.tag === 'enc')
		assert.ok(enc)
		assert.equal(enc.attrs.type, 'pkmsg', 'first message to a fresh session is a pre-key message')
		assert.ok(enc.content instanceof Uint8Array && enc.content.byteLength > 0)

		// The proof this is real end-to-end encryption, not an echo: the
		// rig peer decrypts the ciphertext with its own Signal session
		// and recovers the exact plaintext proto.
		const plaintext = await rigProvider.decryptFromPeer(ME_ID, enc.attrs.type, enc.content)
		assert.equal(parseMessageProto(plaintext).content.text, 'halo dari klien')
		assert.ok(!Buffer.from(enc.content).equals(Buffer.from(plaintext)), 'ciphertext differs from plaintext')
		assert.ok(service.messageStore.get(PEER_JID, sent.id), 'outbound message committed to the store')
	} finally {
		service.dispose()
		await client.end()
		await rig.close()
	}
})

// ---- (d) receive: rig encrypts, client parses, receipt returns ---------------

test('e2e (d): rig sends Signal-encrypted text; client parses it, commits, and receipts it', async () => {
	const { rig, client } = await pairedClient()
	const rigProvider = await peerProviders(client)
	const service = startService(client)
	try {
		// Establish the ratchet first so the rig's reply travels as a
		// ratchet message, not a second pre-key message: the client sends
		// a warm-up pkmsg and the rig decrypts it, which completes the
		// rig-side session.
		const warmup = await service.send(PEER_JID, { text: 'pemanasan' }, { peerBundle: await bundleFor(rigProvider) })
		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'message' && node.attrs.id === warmup.id),
			'rig receives the warm-up message'
		)
		const warmupNode = rig.receivedNodes.find((n) => n.tag === 'message' && n.attrs.id === warmup.id)
		const warmupEnc = warmupNode.content.find((child) => child.tag === 'enc')
		await rigProvider.decryptFromPeer(ME_ID, warmupEnc.attrs.type, warmupEnc.content)

		const received = []
		service.onContent = ({ message, parsed }) => received.push({ message, parsed })

		const built = buildOutgoing({ text: 'halo dari rig' })
		const encrypted = await rigProvider.encryptForPeer(ME_ID, built.protoBytes)
		assert.equal(encrypted.kind, 'msg', 'the rig replies inside the established ratchet session')
		const inboundId = 'IN-E2E-1'
		rig.sendNode({
			tag: 'message',
			attrs: { from: PEER_JID, id: inboundId },
			content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
		})

		await waitFor(() => received.length === 1, 'client onContent')
		assert.equal(received[0].parsed.content.text, 'halo dari rig')
		assert.equal(received[0].message.from, PEER_JID)
		assert.equal(received[0].message.fromMe, false)
		assert.ok(service.messageStore.get(PEER_JID, inboundId), 'inbound message committed before the receipt')

		// The pipeline's receipt (decrypt -> commit -> receipt) arrives
		// back at the rig for the same id.
		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'receipt' && node.attrs.id === inboundId),
			'receipt at the rig'
		)
		const receipt = rig.receivedNodes.find((n) => n.tag === 'receipt' && n.attrs.id === inboundId)
		assert.equal(receipt.attrs.to, PEER_JID)
	} finally {
		service.dispose()
		await client.end()
		await rig.close()
	}
})

// ---- (e) clean end ------------------------------------------------------------

test('e2e (e): end() closes the pairing, the transport, and leaves no reconnect or timer behind', async () => {
	const { rig, client } = await pairedClient()
	const rigProvider = await peerProviders(client)
	const service = startService(client)
	try {
		await service.send(PEER_JID, { text: 'terakhir' }, { peerBundle: await bundleFor(rigProvider) })
		await waitFor(() => rig.receivedNodes.length >= 1, 'traffic before end')
		// HB-1026: let the post-login housekeeping chain settle so
		// its stanzas are not counted as post-end traffic.
		await waitFor(
			() => rig.receivedNodes.some((node) => node.content?.[0]?.tag === 'digest'),
			'housekeeping digest before end'
		)
		await new Promise((resolve) => setTimeout(resolve, 100))

		const nodesBeforeEnd = rig.receivedNodes.length
		const connectionsBeforeEnd = rig.connections.length
		await client.end()
		await client.end() // idempotent
		assert.equal(client.session.state(), 'closed')
		assert.throws(
			() => client.session.sendNode({ tag: 'iq', attrs: {} }),
			(err) => err.name === 'SessionError' && err.code === 'session/not-open'
		)
		await waitFor(() => rig.connections[0].closed === true, 'rig sees the socket close')
		service.dispose()

		// Quiet after end: no frames, no reconnect, no new connection.
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(rig.receivedNodes.length, nodesBeforeEnd, 'no stanza arrived after end()')
		assert.equal(rig.connections.length, connectionsBeforeEnd, 'no reconnect opened a new connection')
	} finally {
		await rig.close()
	}
})
