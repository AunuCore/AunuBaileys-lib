// Fix 3.0.25 regression tests — HB-636 addendum 43:
// when the canonical session slot had no session and
// an alternate-form candidate slot answered with a
// corrupt-session verdict, the recovery reset the
// canonical slot — peerId only moves on success, so it
// still named the healthy slot — and the corrupt
// candidate record wedged every later send identically.
// The reset now targets the slot that actually threw
// the corrupt verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER_PN = '628222@s.whatsapp.net'
const PEER_LID = '123456@lid'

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

test('HB-636 add. 43: the corrupt candidate slot is reset, not the healthy canonical slot', async () => {
	const resets = []
	const encryptCalls = []
	let healed = false
	const signal = {
		encryptForPeer: async (slot) => {
			encryptCalls.push(slot)
			if (healed) {
				return { kind: 'msg', body: new Uint8Array([1]) }
			}

			if (slot.includes('123456')) {
				throw new SignalError('corrupt-session', 'session record is corrupt')
			}

			throw new SignalError('no-session', 'no session for slot')
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {
			healed = true
		},
		decryptFromPeer: async () => new Uint8Array([1]),
		decryptFromGroup: async () => new Uint8Array([1]),
		processGroupDistribution: async () => {},
		resetPeer: async (slot) => {
			resets.push(slot)
		},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const identity = new IdentityMap()
	identity.link(PEER_PN, PEER_LID)
	const port = {
		signal,
		identity,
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
		// The bundle fetch answers with a bundle node the
		// service parses into processPeerBundle.
		queryNode: async () => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'list',
					attrs: {},
					content: [
						{
							tag: 'user',
							attrs: { jid: PEER_PN },
							content: [
								{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 16, 146]) },
								{ tag: 'identity', attrs: {}, content: pub(12) },
								{
									tag: 'skey',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 1]) },
										{ tag: 'value', attrs: {}, content: pub(7) },
										{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
									]
								},
								{
									tag: 'prekey',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 2]) },
										{ tag: 'value', attrs: {}, content: pub(10) }
									]
								}
							]
						}
					]
				}
			]
		})
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	// The send still fails (this rig's bundle fetch does
	// not complete establishment), but the reset verdict
	// is the behavior under test: it must name the
	// corrupt alternate slot.
	await assert.rejects(service.send(PEER_PN, { text: 'hi' }), (error) => error?.code === 'messages/no-session')
	assert.ok(encryptCalls.some((slot) => slot.includes('123456')), 'the alternate slot was tried')
	// 3.0.28: the recovery re-walks the candidates after
	// the reset, so the corrupt slot may be reset once per
	// walk — the invariant is that every reset names the
	// corrupt alternate slot and the healthy canonical
	// slot is never reset.
	assert.ok(resets.length >= 1, 'the corrupt slot was reset')
	assert.ok(resets.every((slot) => slot.includes('123456')), `only the corrupt alternate slot was reset, got ${resets.join(',')}`)
	service.dispose()
})
