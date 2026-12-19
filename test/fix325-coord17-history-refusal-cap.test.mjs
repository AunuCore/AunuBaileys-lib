// fix325-coord17-history-refusal-cap.test.mjs — batch
// 3.0.25 COORD17 item 428 (HB-609 addendum 105): a
// history chunk the host processor permanently refused
// (handled=false) cycled forever — decline, redelivery,
// decrypt failure on the consumed key, recovery receipt,
// fresh resend, refusal again — with no cap and no
// dead-letter point. Refusals now count durably per
// chunk; at the cap the chunk is dead-lettered and
// acked closed. Fully offline against the fake-server
// rig with real Signal ciphertext from a phone-side
// provider.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { ProtoWriter, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const ME_DEVICE_JID = '628111:1@s.whatsapp.net'
const PHONE_JID = '628111:0@s.whatsapp.net'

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const historyProtoBytes = () => {
	const notification = new ProtoWriter().varintField(6, 1).varintField(7, 1).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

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

const pushEncrypted = async (rig, provider, id) => {
	const encrypted = await provider.encryptForPeer('628111.1', historyProtoBytes())
	rig.sendNode({
		tag: 'message',
		attrs: { from: PHONE_JID, id },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
	})
}

const acksFor = (rig, id) => rig.receivedNodes.filter((node) => node.tag === 'ack' && node.attrs?.id === id)
const histSyncFor = (rig, id) =>
	rig.receivedNodes.some((node) => node.tag === 'receipt' && node.attrs?.id === id && node.attrs?.type === 'hist_sync')

test('item 428: a permanently refused history chunk dead-letters at the cap and stops cycling', async () => {
	let processorCalls = 0
	const { rig, client, service, phone } = await startPhoneRig({
		historySyncProcessor: {
			handleNotification: async () => {
				processorCalls += 1
				return false
			}
		}
	})
	try {
		for (let i = 1; i <= 5; i++) {
			await pushEncrypted(rig, phone, 'HIST-REFUSED')
			await waitFor(() => processorCalls === i, `processor refusal ${i}`)
			if (i < 5) {
				await sleep(60)
				assert.equal(acksFor(rig, 'HIST-REFUSED').length, 0, `refusal ${i} declines the ack for redelivery`)
				assert.equal(service.deadLetters().length, 0, `refusal ${i} is below the cap`)
			}
		}

		await waitFor(() => service.deadLetters().length === 1, 'dead letter at the refusal cap')
		assert.equal(service.deadLetters()[0].errorCode, 'messages/history-refusal-limit')
		await waitFor(() => acksFor(rig, 'HIST-REFUSED').length >= 1, 'the capped chunk is acked closed')
		assert.equal(histSyncFor(rig, 'HIST-REFUSED'), false, 'a refused chunk draws no hist_sync')
		// The loop is over: another redelivery is
		// recognised, not re-offered to the processor.
		await pushEncrypted(rig, phone, 'HIST-REFUSED')
		await sleep(300)
		assert.equal(processorCalls, 5, 'the processor is not re-asked past the cap')
		assert.equal(service.deadLetters().length, 1, 'exactly one dead letter')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 428 control: a chunk refused below the cap is still handled when the processor recovers', async () => {
	let processorCalls = 0
	const { rig, client, service, phone } = await startPhoneRig({
		historySyncProcessor: {
			handleNotification: async () => {
				processorCalls += 1
				return processorCalls >= 3
			}
		}
	})
	try {
		await pushEncrypted(rig, phone, 'HIST-RECOVERS')
		await waitFor(() => processorCalls === 1, 'first refusal')
		await pushEncrypted(rig, phone, 'HIST-RECOVERS')
		await waitFor(() => processorCalls === 2, 'second refusal')
		await pushEncrypted(rig, phone, 'HIST-RECOVERS')
		await waitFor(() => histSyncFor(rig, 'HIST-RECOVERS'), 'handled chunk draws hist_sync')
		assert.equal(service.deadLetters().length, 0, 'no dead letter below the cap')
	} finally {
		service.dispose()
		await client.end().catch(() => {})
		await rig.close()
	}
})
