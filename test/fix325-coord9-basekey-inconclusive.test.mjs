// fix325-coord9-basekey-inconclusive.test.mjs — batch
// 3.0.25 COORD9 item 350 (HB-905 addendum 4): at the
// retry limit, a session-info read that timed out
// (inconclusive) still consumed the base-key snapshot,
// so the next receipt — even with a fast, conclusive
// read — had no evidence left and the stuck session
// was never reset. An inconclusive read now keeps the
// snapshot; the decision defers to the next conclusive
// read. Fully offline.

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

const runToLimit = async (rig) => {
	const sent = await rig.service.send(PEER, { text: 'stuck ratchet' })
	const framesBefore = messageFrames(rig.port).length
	for (let i = 1; i <= 5; i++) {
		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => messageFrames(rig.port).length === framesBefore + i, `re-send ${i}`)
	}

	return sent
}

test('item 350: an inconclusive session-info read at the limit keeps the snapshot for the next conclusive read', async () => {
	const rig = makeRig()
	try {
		const sent = await runToLimit(rig)
		// The limit receipt reads session info too slowly
		// (300ms against the 100ms bound): inconclusive.
		rig.state.slowInfo = true
		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => limitEvents(rig.ev).length === 1, 'first retry-limit')
		assert.deepEqual(rig.state.resets, [], 'an inconclusive read resets nothing')
		// The next receipt reads fast and conclusively:
		// the base key never moved, so the stuck session
		// resets now.
		rig.state.slowInfo = false
		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => limitEvents(rig.ev).length === 2, 'second retry-limit')
		await waitFor(() => rig.state.resets.length >= 2, 'stuck session reset')
		assert.ok(rig.state.resets.includes('628222.0'), 'the canonical slot resets')
		assert.ok(rig.state.resets.includes('628222.1'), 'the legacy slot resets')
	} finally {
		rig.service.dispose()
	}
})

test('item 350 control: a conclusive read at the limit resets at once and spends the snapshot', async () => {
	const rig = makeRig()
	try {
		const sent = await runToLimit(rig)
		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => limitEvents(rig.ev).length === 1, 'retry-limit')
		await waitFor(() => rig.state.resets.length >= 2, 'stuck session reset at the limit')
		const resetsAtLimit = rig.state.resets.length
		rig.port.inject(retryReceipt(sent.id))
		await waitFor(() => limitEvents(rig.ev).length === 2, 'second retry-limit')
		await sleep(60)
		assert.equal(rig.state.resets.length, resetsAtLimit, 'the spent snapshot resets nothing twice')
	} finally {
		rig.service.dispose()
	}
})
