// fix329-fix1335 — HB-1035 addendum 59: the group
// retry-receipt distribution failure was emitted
// even after the hop had been abandoned — the
// retry-receipt-failed signal already told the
// host, and the late distribution-failed double-
// reported a hop nobody was waiting on (the 1:1
// twin guards this since HB-885 addendum 11). The
// group emit now takes the same abandon guard; the
// cap rollback still runs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

const validBundle = {
	ownPreKeyBundle: async () => ({
		signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
		preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
	}),
	identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
	registrationId: async () => 42
}

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { receiptFailed: [], distributionFailed: [], retryNotFound: [] }
	bus.on('messages.receipt-failed', (p) => events.receiptFailed.push(p))
	bus.on('messages.distribution-failed', (p) => events.distributionFailed.push(p))
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) },
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, inject }
}

const runCase = async (encryptDelayMs) => {
	let encryptCalls = 0
	const signal = {
		encryptForPeer: async () => {
			encryptCalls += 1
			if (encryptCalls === 1) return { kind: 'msg', body: new Uint8Array([1]) }
			await sleep(encryptDelayMs)
			throw new SignalError('encrypt-failed', 'the encrypt failed')
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		peerSessionInfo: async () => undefined,
		...validBundle
	}
	const h = makeSvc(signal)
	try {
		await h.svc.send(GROUP, { text: 'halo grup' }, { messageId: 'K3G', groupMembers: [PEER] })
		const receipt = { tag: 'receipt', attrs: { from: GROUP, participant: PEER, id: 'K3G', type: 'retry' }, content: [] }
		await h.inject(receipt)
		await sleep(2500)
		return h.events
	} finally {
		h.svc.dispose()
	}
}

test('HB-1035 add. 59: a distribution failing after the hop abandoned does not double-report', async () => {
	const events = await runCase(400)
	assert.equal(events.receiptFailed.length, 1, 'the abandoned hop reported once')
	assert.equal(events.distributionFailed.length, 0, 'no late distribution-failed after abandonment')
})

test('HB-1035 add. 59: a distribution failing inside the hop still reports', async () => {
	const events = await runCase(10)
	assert.equal(events.distributionFailed.length, 1, 'the in-hop failure reports as distribution-failed')
})
