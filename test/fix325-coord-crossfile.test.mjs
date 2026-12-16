// Fix 3.0.25 coordinator cross-file regression tests:
// - HB-1035 addendum 30 (item 218, messages.ts slice): the
//   key-share branch judged the sender (fromSelf) but never
//   told the core intake, so the self-origin gate only ever
//   saw an unstated origin. The origin now travels with the
//   keys through the port wrapper.
// - HB-593 addendum 6 (item 17, creds.ts slice): a stored
//   collection base at the adoption ceiling (0xfffffffe)
//   can never build a patch; the creds boundary heals it
//   by dropping the entry so the next sync resyncs.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const keyShareProtoBytes = () => {
	const keyIdMessage = new ProtoWriter().bytesField(1, Buffer.from('appstate-key-1', 'utf8')).finish()
	const keyDataMessage = new ProtoWriter().bytesField(1, Buffer.alloc(32, 0x2a)).varintField(3, 1765000000).finish()
	const key = new ProtoWriter().bytesField(1, keyIdMessage).bytesField(2, keyDataMessage).finish()
	const share = new ProtoWriter().bytesField(1, key).finish()
	const protocol = new ProtoWriter().varintField(2, 7).bytesField(7, share).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

const makeService = () => {
	const shares = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => keyShareProtoBytes(),
		decryptFromGroup: async () => keyShareProtoBytes(),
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
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		noteAppStateSyncKeyShare: async (keys, origin) => {
			shares.push({ keys, origin })
		},
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, service, shares }
}

const encNode = (attrs) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('HB-1035 add. 30 (item 218 slice): a peer-sent key share reaches the intake with fromSelf false', async () => {
	const { port, service, shares } = makeService()
	await Promise.all(port.inject(encNode({ from: PEER, id: 'KS-PEER-1' })))
	assert.equal(shares.length, 1, 'the share reached the port')
	assert.deepEqual(shares[0].origin, { fromSelf: false }, 'the judged origin travels with the keys')
	service.dispose()
})

test('HB-1035 add. 30 (item 218 slice): an own-device key share reaches the intake with fromSelf true', async () => {
	const { port, service, shares } = makeService()
	await Promise.all(port.inject(encNode({ from: SELF, recipient: PEER, id: 'KS-SELF-1' })))
	assert.equal(shares.length, 1, 'the share reached the port')
	assert.deepEqual(shares[0].origin, { fromSelf: true }, 'our own device is stated as the origin')
	service.dispose()
})

const pair = () => {
	const generated = generateX25519KeyPair()
	return { public: generated.publicKey, private: generated.privateKey }
}

const collectionRecord = (version) => ({
	version,
	hash: Buffer.alloc(128, 7).toString('base64'),
	indexValueMap: {}
})

test('HB-593 add. 6 (item 17 slice): a collection base at the adoption ceiling heals by dropping the entry', () => {
	const creds = normalizeCredentials({
		identityKey: pair(),
		noiseKey: pair(),
		registrationId: 4242,
		me: { id: SELF },
		appStateCollections: {
			regular_low: collectionRecord(0xff_ff_ff_fe),
			regular_high: collectionRecord(0xff_ff_ff_fd)
		}
	})
	assert.equal(creds.appStateCollections.regular_low, undefined, 'the unpatchable ceiling base is dropped for resync')
	assert.equal(creds.appStateCollections.regular_high.version, 0xff_ff_ff_fd, 'a base one step below the ceiling is kept')
})
