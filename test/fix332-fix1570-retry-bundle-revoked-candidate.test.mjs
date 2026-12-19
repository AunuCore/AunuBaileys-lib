// fix332-fix1570 — batch 3.0.32 item 2 (HB-1004 addendum 366,
// run-3071): bare instanceof probes in parseRetryReceiptKeys
// (and its uintFromBytesBE/rawKeyBytes/prefixedKeyBytes
// helpers) threw on revoked candidate content; the bundle
// parse's outer catch answered no-bundle for the whole
// receipt, so a valid <keys>/<identity> candidate behind the
// revoked one was never tried and the peer's recovery bundle
// silently never injected. Guarded probes now skip the
// unprobeable candidate like any malformed one. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const revoked = () => {
	const revocable = Proxy.revocable({}, {})
	revocable.revoke()
	return revocable.proxy
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = () => {
	const calls = { injectBundle: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {
			calls.injectBundle += 1
		},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) results.push(handler(node))
			return results
		}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, service, calls }
}

const settle = async (results) => {
	for (const result of results) await result
}

const keysNode = (typeContent, identityContent = pub(21)) => ({
	tag: 'keys',
	attrs: {},
	content: [
		{ tag: 'type', attrs: {}, content: typeContent },
		{ tag: 'identity', attrs: {}, content: identityContent },
		{
			tag: 'skey',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: new Uint8Array([0, 1]) },
				{ tag: 'value', attrs: {}, content: pub(22) },
				{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
			]
		},
		{
			tag: 'prekey',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: new Uint8Array([0, 2]) },
				{ tag: 'value', attrs: {}, content: pub(23) }
			]
		}
	]
})
const retryReceipt = (id, keysList) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry', t: '1700000000' },
	content: [{ tag: 'registration', attrs: {}, content: new Uint8Array([0x10, 0x92]) }, ...keysList]
})

test('fix1570: a revoked type candidate does not shadow the valid keys behind it', async () => {
	const harness = makeService()
	try {
		await settle(harness.port.inject(retryReceipt('F1570-A', [keysNode(revoked()), keysNode(new Uint8Array([5]))])))
		assert.equal(harness.calls.injectBundle, 1)
	} finally {
		harness.service.dispose()
	}
})

test('fix1570: a revoked identity candidate does not shadow the valid identity behind it', async () => {
	const harness = makeService()
	try {
		const keys = keysNode(new Uint8Array([5]))
		keys.content.splice(1, 0, { tag: 'identity', attrs: {}, content: revoked() })
		await settle(harness.port.inject(retryReceipt('F1570-B', [keys])))
		assert.equal(harness.calls.injectBundle, 1)
	} finally {
		harness.service.dispose()
	}
})

test('fix1570 control: a malformed string type candidate is skipped the same way', async () => {
	const harness = makeService()
	try {
		await settle(harness.port.inject(retryReceipt('F1570-C', [keysNode('x'), keysNode(new Uint8Array([5]))])))
		assert.equal(harness.calls.injectBundle, 1)
	} finally {
		harness.service.dispose()
	}
})

test('fix1570 control: a receipt with no valid bundle injects nothing', async () => {
	const harness = makeService()
	try {
		await settle(harness.port.inject(retryReceipt('F1570-D', [keysNode(revoked())])))
		assert.equal(harness.calls.injectBundle, 0)
	} finally {
		harness.service.dispose()
	}
})
