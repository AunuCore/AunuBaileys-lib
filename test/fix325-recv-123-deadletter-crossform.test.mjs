// Fix 3.0.25 regression tests — HB-614 addendum 19:
// a retry re-send re-spells its target to the
// requesting device, so the dead letter a pre-send
// failure recorded sat under the device form
// (628222:5@…) while the rollback named the stored
// bare form (628222@…). The exact-spelling match in
// dropDeadLetter missed it: the false dead letter
// stood and its retraction never left. The rollback
// now matches across the chat's address forms.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const COMPANION = '628222:5@s.whatsapp.net'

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

test('HB-614 add. 19: a companion-form retry rollback retracts the device-form dead letter', async () => {
	const signal = {
		encryptForPeer: async () => {
			throw new SignalError('no-session', 'no session for slot')
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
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
	const record = { id: 'M1', chatId: PEER, fromMe: true, from: SELF, timestamp: 1700000000, content: { text: 'ours' } }
	const store = {
		// The record sits under the bare form only: the
		// lookup finds it there (storedChat = bare), while
		// the re-send re-spells its target to the
		// requesting companion device.
		get: (chatId, id) => (chatId === PEER && id === 'M1' ? record : undefined),
		getInbound: () => undefined,
		upsert: () => {}
	}
	const bus = new TypedBus()
	const ev = { deadLetters: [], retracted: [] }
	bus.on('messages.dead-letter', (event) => ev.deadLetters.push(event.entry))
	bus.on('messages.dead-letter-retracted', (event) => ev.retracted.push(event.entry))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store, lockTimeoutMs: 50 })
	service.start()
	const [settled] = port.inject({
		tag: 'receipt',
		attrs: { type: 'retry', from: COMPANION, id: 'M1' },
		content: [{ tag: 'retry', attrs: { count: '1' } }]
	})
	await settled
	await waitFor(() => ev.retracted.length === 1, 'the false dead letter is retracted')
	assert.equal(ev.retracted[0].chatId, COMPANION)
	service.dispose()
})
