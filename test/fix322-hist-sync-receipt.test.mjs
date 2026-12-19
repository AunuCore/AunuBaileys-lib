// fix322-hist-sync-receipt.test.mjs — HB-1035 addendum 14, facet 1.
//
// Field evidence (13 Dec 2026 dive): the recorded healthy flow
// answers every committed history-sync message with a second
// receipt, type 'hist_sync', addressed to the normalized user
// JID — the phone's sync-progress acknowledgement that keeps
// the initial-sync chain moving. v3 sent only the delivery
// receipt, and only on the ordinary path, so the chain stalled
// at its first link. The hist_sync receipt is core behaviour:
// it fires for every committed history chunk whether or not a
// host history processor is wired, and it is not covered by
// the own-device delivery-receipt exemption (it acks sync
// progress to the account, not delivery to a peer). A chunk
// the processor refuses commits nothing and draws no
// hist_sync. Fully offline against the fake-server rig; the
// history stanzas travel as real Signal ciphertext from a
// phone-side provider, and every assertion reads frames the
// real client emitted.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { ProtoWriter, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const ME_DEVICE_JID = '628111:1@s.whatsapp.net'
const PHONE_JID = '628111:0@s.whatsapp.net'
const ME_USER_JID = '628111@s.whatsapp.net'
const PEER_JID = '628222@s.whatsapp.net'

const waitFor = async (predicate, label, timeoutMs = 30000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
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

/** A history-sync notification proto: Message field 12, protocol type 5, payload field 6. */
const historyProtoBytes = () => {
	const notification = new ProtoWriter().varintField(6, 1).varintField(7, 1).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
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
 * A registered companion client (device 1 of 628111) with the
 * messages service started, plus a phone-side provider (device
 * 0) that can encrypt to it. The phone's first stanza travels
 * as a pre-key message, exactly like a first history push.
 */
const startPhoneRig = async (serviceOptions = {}) => {
	const rig = await startFakeServer({ script: rigScript })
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
			me: { id: ME_DEVICE_JID, name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const service = new MessagesService(client.session, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: async () => {},
		...serviceOptions
	})
	service.start()
	const phone = new EngineSignalProvider()
	await phone.processPeerBundle('628111.1', await bundleFor(client.session.signal, 1001))
	return { rig, client, service, phone }
}

const pushEncrypted = async (rig, provider, peerId, from, id, protoBytes) => {
	const encrypted = await provider.encryptForPeer(peerId, protoBytes)
	rig.sendNode({
		tag: 'message',
		attrs: { from, id },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
	})
}

const receiptsFor = (rig, id) => rig.receivedNodes.filter((node) => node.tag === 'receipt' && node.attrs?.id === id)

const histSyncFor = (rig, id) => receiptsFor(rig, id).find((node) => node.attrs?.type === 'hist_sync')

const storedRecord = (service, id) =>
	service.messageStore.get(PHONE_JID, id) ?? service.messageStore.get(ME_USER_JID, id) ?? service.messageStore.get(PEER_JID, id)

test('HB-1035 add.14 facet 1: phone history chunk without a host processor commits and draws a hist_sync receipt to the normalized user JID', async () => {
	const { rig, client, service, phone } = await startPhoneRig()
	try {
		await pushEncrypted(rig, phone, '628111.1', PHONE_JID, 'HIST-1', historyProtoBytes())
		await waitFor(() => histSyncFor(rig, 'HIST-1') !== undefined, 'hist_sync receipt at the rig')
		const histSync = histSyncFor(rig, 'HIST-1')
		assert.equal(histSync.attrs.to, ME_USER_JID, 'hist_sync is addressed to the device-stripped user JID')
		assert.ok(storedRecord(service, 'HIST-1'), 'the history chunk committed to the store')
		assert.equal(
			receiptsFor(rig, 'HIST-1').filter((node) => node.attrs?.type === undefined).length,
			0,
			'own-device history draws no delivery receipt (HB-684), only hist_sync'
		)
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 1: a handled history chunk draws hist_sync after its commit', async () => {
	let handled = 0
	const { rig, client, service, phone } = await startPhoneRig({
		historySyncProcessor: {
			handleNotification: async () => {
				handled += 1
				return true
			}
		}
	})
	try {
		await pushEncrypted(rig, phone, '628111.1', PHONE_JID, 'HIST-2', historyProtoBytes())
		await waitFor(() => histSyncFor(rig, 'HIST-2') !== undefined, 'hist_sync receipt at the rig')
		assert.equal(handled, 1, 'the host processor saw the chunk')
		assert.equal(storedRecord(service, 'HIST-2')?.historySync, true, 'the durable history marker committed')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 1: a refused history chunk commits no handled marker and draws no hist_sync', async () => {
	const { rig, client, service, phone } = await startPhoneRig({
		historySyncProcessor: { handleNotification: async () => false }
	})
	try {
		await pushEncrypted(rig, phone, '628111.1', PHONE_JID, 'HIST-3', historyProtoBytes())
		// Give the pipeline ample time to (not) answer: the
		// refusal path is synchronous after decrypt, so a
		// hist_sync would have left well inside this window.
		await new Promise((resolve) => setTimeout(resolve, 750))
		assert.equal(histSyncFor(rig, 'HIST-3'), undefined, 'no hist_sync for an uncommitted chunk')
		// HB-609 addendum 105: the refusal now leaves a
		// durable refusal marker (the cap counter) — but
		// never a handled commit: no historySync flag, no
		// hist_sync, and the chunk stays unprocessed.
		const marker = storedRecord(service, 'HIST-3')
		assert.equal(marker?.historySync, undefined, 'no handled-history commit for a refused chunk')
		assert.equal(marker?.historyRefusals, 1, 'the refusal is counted durably')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 1: a peer-sent history chunk draws the delivery receipt first, then hist_sync', async () => {
	const { rig, client, service } = await startPhoneRig()
	try {
		const peer = new EngineSignalProvider()
		await peer.processPeerBundle('628111.1', await bundleFor(client.session.signal, 1007))
		await pushEncrypted(rig, peer, '628111.1', PEER_JID, 'HIST-4', historyProtoBytes())
		await waitFor(() => histSyncFor(rig, 'HIST-4') !== undefined, 'hist_sync receipt at the rig')
		const receipts = receiptsFor(rig, 'HIST-4')
		const deliveryIndex = receipts.findIndex((node) => node.attrs?.type === undefined)
		const histIndex = receipts.findIndex((node) => node.attrs?.type === 'hist_sync')
		assert.ok(deliveryIndex >= 0, 'the delivery receipt left')
		assert.ok(histIndex > deliveryIndex, 'hist_sync follows the delivery receipt')
		assert.equal(receipts[histIndex].attrs.to, PEER_JID)
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add.14 facet 1: an ordinary text message draws no hist_sync receipt', async () => {
	const { rig, client, service, phone } = await startPhoneRig()
	try {
		const peer = new EngineSignalProvider()
		await peer.processPeerBundle('628111.1', await bundleFor(client.session.signal, 1009))
		await pushEncrypted(rig, peer, '628111.1', PEER_JID, 'TEXT-1', buildOutgoing({ text: 'halo' }).protoBytes)
		await waitFor(() => receiptsFor(rig, 'TEXT-1').length === 1, 'delivery receipt at the rig')
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(histSyncFor(rig, 'TEXT-1'), undefined, 'no hist_sync for ordinary content')
		void phone
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})
