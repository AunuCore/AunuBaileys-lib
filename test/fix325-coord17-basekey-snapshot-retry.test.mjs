// fix325-coord17-basekey-snapshot-retry.test.mjs — batch
// 3.0.25 COORD17 item 426 (HB-905 addendum 5): the
// base-key snapshot was taken only at retryCount === 2,
// so an inconclusive session-info read exactly there left
// the series snapshotless forever — at the retry limit
// the stuck session was never reset even though counts
// 3–5 read healthily. The snapshot now lands at the
// first conclusive read at or past the check retry.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 600; i++) {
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

const makeRig = () => {
	const state = { slowInfo: false, resets: [] }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([1]),
		decryptFromGroup: async () => new Uint8Array([1]),
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => {
			state.resets.push(peerId)
		},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => {
			if (state.slowInfo) {
				await sleep(300)
			}

			return { registrationId: 4242, baseKey: 'BK-STUCK' }
		}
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
		lockTimeoutMs: 100
	})
	service.start()
	return { port, ev, service, state }
}

const retryReceipt = (id) => ({
	tag: 'receipt',
	attrs: { type: 'retry', from: PEER, id },
	content: [{ tag: 'retry', attrs: { count: '1' } }]
})
const messageFrames = (port) => port.sent.filter((node) => node.tag === 'message' && node.attrs?.to === PEER)
const limitEvents = (ev) => ev.retryNotFound.filter((event) => event.reason === 'retry-limit')

test('item 426: an inconclusive read at the check retry snapshots at the next conclusive count', async () => {
	const rig = makeRig()
	try {
		const sent = await rig.service.send(PEER, { text: 'stuck ratchet' })
		const framesBefore = messageFrames(rig.port).length
		// Receipt 1: below the check retry, no snapshot.
		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => messageFrames(rig.port).length === framesBefore + 1, 're-send 1')
		// Receipt 2 (the check retry): the session-info
		// read is inconclusive (300 ms against the 100 ms
		// bound) — the old code snapshot nothing here and
		// never again.
		rig.state.slowInfo = true
		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => messageFrames(rig.port).length === framesBefore + 2, 're-send 2')
		rig.state.slowInfo = false
		// Receipts 3–5 read conclusively; the first of
		// them must take the snapshot.
		for (let i = 3; i <= 5; i++) {
			rig.port.inject(retryReceipt(sent.id))
			await waitFor(() => messageFrames(rig.port).length === framesBefore + i, `re-send ${i}`)
		}

		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => limitEvents(rig.ev).length === 1, 'retry-limit')
		await waitFor(() => rig.state.resets.length >= 2, 'stuck session reset from the late snapshot')
		assert.ok(rig.state.resets.includes('628222.0'), 'the canonical slot resets')
		assert.ok(rig.state.resets.includes('628222.1'), 'the legacy slot resets')
	} finally {
		rig.service.dispose()
	}
})

test('item 426 control: a conclusive read at the check retry still resets at the limit', async () => {
	const rig = makeRig()
	try {
		const sent = await rig.service.send(PEER, { text: 'stuck ratchet' })
		const framesBefore = messageFrames(rig.port).length
		for (let i = 1; i <= 5; i++) {
			rig.port.inject(retryReceipt(sent.id))
			await waitFor(() => messageFrames(rig.port).length === framesBefore + i, `re-send ${i}`)
		}

		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => limitEvents(rig.ev).length === 1, 'retry-limit')
		await waitFor(() => rig.state.resets.length >= 2, 'stuck session reset')
	} finally {
		rig.service.dispose()
	}
})
