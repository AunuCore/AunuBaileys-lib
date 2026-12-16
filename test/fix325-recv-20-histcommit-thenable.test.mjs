// Fix 3.0.25 regression tests — HB-676 addendum 122:
// noteHistoryCommitted discarded the port's returned
// thenable. The port type is void, so an async host
// implementation is type-legal, and its rejection
// became an orphaned unhandled rejection the try/catch
// never sees. The thenable now settles like every other
// void host seam on the receive path. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

// Protocol message type 5 with a history-sync
// notification at field 6 (syncType 2 = recent).
const historyProto = () => {
	const notification = new ProtoWriter()
		.bytesField(1, new Uint8Array(32).fill(1))
		.varintField(2, 100)
		.bytesField(3, new Uint8Array(32).fill(2))
		.bytesField(4, new Uint8Array(32).fill(3))
		.stringField(5, '/v/history.enc')
		.varintField(6, 2)
		.varintField(7, 1)
		.finish()
	return new ProtoWriter().bytesField(12, new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()).finish()
}

const makeService = (noteHistorySyncCommitted) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => historyProto(),
		decryptFromGroup: async () => buildMessageProto({ text: 'g' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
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
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		noteHistorySyncCommitted,
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, service }
}

test('HB-676 add. 122: a rejecting async port note settles without an unhandled rejection', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		let noteCalls = 0
		const s = makeService(() => {
			noteCalls += 1
			return Promise.reject(new Error('port boom'))
		})
		s.port.inject({
			tag: 'message',
			attrs: { from: SELF, id: 'H1' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
		})
		await waitFor(() => noteCalls >= 1, 'port note called')
		await settle(150)
		assert.deepEqual(unhandled, [])
		s.service.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})
