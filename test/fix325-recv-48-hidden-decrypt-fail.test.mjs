// Fix 3.0.25 regression tests — HB-1064: a decrypt
// failure on a stanza the sender marked hidden (an enc
// of type 'reaction', or decrypt-fail='hide') surfaced
// on messages.decrypt-failure indistinguishable from a
// visible message failure, so hosts rendered failure
// placeholders for reactions the sender never meant to
// be visible. The event now carries hidden: true for
// those stanzas; accounting is unchanged. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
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

const makeService = () => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			throw new SignalError('decrypt-failed', 'cannot decrypt')
		},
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
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const ev = { decryptFail: [], validation: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.validation-failure', (event) => ev.validation.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { port, ev, service }
}

const nodeWithEnc = (id, encAttrs) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: encAttrs, content: new Uint8Array([9, 9]) }]
})

test('HB-1064: a failing reaction stanza surfaces its decrypt failure as hidden', async () => {
	const s = makeService()
	s.port.inject({
		tag: 'message',
		attrs: { from: PEER, id: 'R1', type: 'reaction' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
	})
	await waitFor(() => s.ev.decryptFail.length === 1, 'failure surfaces')
	assert.equal(s.ev.decryptFail[0].hidden, true)
	s.service.dispose()
})

test('HB-1064: a decrypt-fail=hide enc surfaces its failure as hidden', async () => {
	const s = makeService()
	s.port.inject(nodeWithEnc('H1', { v: '2', type: 'msg', 'decrypt-fail': 'hide' }))
	await waitFor(() => s.ev.decryptFail.length === 1, 'failure surfaces')
	assert.equal(s.ev.decryptFail[0].hidden, true)
	s.service.dispose()
})

test('HB-1064 control: an ordinary failing enc carries no hidden mark', async () => {
	const s = makeService()
	s.port.inject(nodeWithEnc('M1', { v: '2', type: 'msg' }))
	await waitFor(() => s.ev.decryptFail.length === 1, 'failure surfaces')
	// fix1285 (HB-1064 addendum 2): the verdict always
	// carries its candidate's mark explicitly, so a
	// public verdict reads hidden: false, not an absent
	// field.
	assert.equal(s.ev.decryptFail[0].hidden, false)
	s.service.dispose()
})
