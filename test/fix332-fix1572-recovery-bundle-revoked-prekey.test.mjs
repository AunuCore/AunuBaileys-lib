// fix332-fix1572 — batch 3.0.32 item 4 (HB-1004 addendum 368,
// run-3071): bare shape probes in buildRecoveryReceiptContent
// threw on a revoked preKeys[0]; the builder's catch answered
// undefined for the whole build, the valid preKeys[1] was
// never tried, and the recovery path ended at
// session-reset-failed/recovery-bundle-unavailable with no
// retry receipt ever sent. Guarded probes plus a per-candidate
// read guard now skip the revoked candidate like any broken
// one. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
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

const makeService = (preKeys) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			throw new SignalError('no-session', 'probe load-phase failure')
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys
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
	const events = []
	bus.on('messages.session-reset-failed', (payload) => events.push(payload?.code ?? ''))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, service, events }
}

const settle = async (results) => {
	for (const result of results) await result
}
const encStanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const retryFramesOf = (harness) => harness.port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry').length
const validPreKey = () => ({ keyId: 2, keyPair: { publicKey: pub(10) } })

test('fix1572: a revoked preKeys[0] does not shadow the valid preKeys[1] recovery bundle', async () => {
	const harness = makeService([revoked(), validPreKey()])
	try {
		await settle(harness.port.inject(encStanza('F1572-A')))
		assert.equal(retryFramesOf(harness), 1, 'the bundled retry receipt must leave')
		assert.ok(!harness.events.includes('messages/recovery-bundle-unavailable'))
	} finally {
		harness.service.dispose()
	}
})

test('fix1572 control: a broken plain preKeys[0] is skipped the same way', async () => {
	const harness = makeService([{}, validPreKey()])
	try {
		await settle(harness.port.inject(encStanza('F1572-B')))
		assert.equal(retryFramesOf(harness), 1)
	} finally {
		harness.service.dispose()
	}
})

test('fix1572 control: no usable pre-key candidate still answers recovery-bundle-unavailable', async () => {
	const harness = makeService([revoked()])
	try {
		await settle(harness.port.inject(encStanza('F1572-C')))
		assert.equal(retryFramesOf(harness), 0)
		assert.ok(harness.events.includes('messages/recovery-bundle-unavailable'))
	} finally {
		harness.service.dispose()
	}
})
