// fix325-coord9-group-retry-stale-hydrate.test.mjs —
// batch 3.0.25 COORD9 item 351 (HB-698 addendum 43):
// the group retry-receipt branch awaited the holder
// hydration with no generation check afterwards, so a
// dispose+restart landing during the load still let
// the stale handler emit 'distribution-record-missing'
// from the dead generation. The branch now stops
// whole when its generation is stale after the await.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 400; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeRig = (holders) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 42, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([1]),
		decryptFromGroup: async () => new Uint8Array([1]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => {
			await sleep(250)
			return holders
		},
		saveGroupSenderKeyHolders: async () => {}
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
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				handler(node)
			}
		}
	}
	const bus = new TypedBus()
	const ev = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		lockTimeoutMs: 2000
	})
	service.start()
	return { port, ev, service }
}

const groupRetryReceipt = () => ({
	tag: 'receipt',
	attrs: { type: 'retry', from: PEER, to: GROUP, participant: PEER, id: 'G351' },
	content: [{ tag: 'retry', attrs: { count: '1' } }]
})
const framesToPeer = (port) => port.sent.filter((node) => node.tag === 'message' && node.attrs?.to === PEER)

test('item 351: dispose+restart during the holder hydrate draws no stale distribution-record-missing emit', async () => {
	const rig = makeRig({ keyId: 42, holders: ['628222'] })
	try {
		rig.port.inject(groupRetryReceipt())
		await sleep(30)
		rig.service.dispose()
		rig.service.start()
		await sleep(700)
		assert.equal(rig.ev.retryNotFound.length, 0, 'no emit leaves the stale generation')
		assert.equal(framesToPeer(rig.port).length, 0, 'no distribution leaves the stale generation')
	} finally {
		rig.service.dispose()
	}
})

test('item 351 control: without disposal the hydrated holder is answered with a distribution', async () => {
	const rig = makeRig({ keyId: 42, holders: ['628222'] })
	try {
		rig.port.inject(groupRetryReceipt())
		await waitFor(() => framesToPeer(rig.port).length >= 1, 'distribution to the holder')
		assert.equal(rig.ev.retryNotFound.length, 0)
	} finally {
		rig.service.dispose()
	}
})

test('item 351 control: a genuinely missing record in the live generation still emits observably', async () => {
	const rig = makeRig(undefined)
	try {
		rig.port.inject(groupRetryReceipt())
		await waitFor(() => rig.ev.retryNotFound.length === 1, 'observable record-missing drop')
		assert.equal(rig.ev.retryNotFound[0].reason, 'distribution-record-missing')
		assert.equal(framesToPeer(rig.port).length, 0)
	} finally {
		rig.service.dispose()
	}
})
