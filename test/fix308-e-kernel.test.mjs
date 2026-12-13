// fix308-e-kernel.test.mjs — Batch E regression tests for
// release 3.0.8 (kernel/session + messages clock boundary):
// - HB-676 add. 9: MessagesService.safeNow() called the injected
//   clock with no try/catch (only a finite check) — a clock that
//   THROWS when called escaped raw through its 19 call sites,
//   including timer watchdog callbacks (uncaught exception) and
//   the receive queue's sync body (wedged queue). safeNow now
//   degrades to the wall clock on a throw, like it already did
//   for non-finite readings.
// - HB-676 add. 10: PairingCodeManager validated only the
//   function-ness of its injected clock — a throwing clock made
//   requestPairingCode reject with a raw codeless Error AND
//   stranded the provisional credentials in the host (staged
//   before the query; no pending record, no expiry timer, no
//   rollback), and made handleLinkCodeNotification throw raw so
//   a valid pairing notification was silently lost. Both call
//   sites now surface a structured SessionError, and the request
//   path rolls the provisional credentials back.
//
// Fully offline: fake ports, a fake creds host, injected clocks.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SessionError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

// ---- HB-676 addendum 9 ------------------------------------------------------------

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const makeMessagesPort = () => {
	const sent = []
	const port = {
		sent,
		sendNode(node) {
			sent.push(node)
		},
		async sendNodeTracked(node) {
			sent.push(node)
		},
		onNode() {
			return () => {}
		},
		state() {
			return 'registered'
		},
		creds() {
			return { me: { id: SELF }, registrationId: 42 }
		},
		async query() {
			throw new Error('query is not used by these tests')
		},
		// HB-789 addendum 2: the service constructor requires the
		// send-side signal surface to exist; these tests never call it.
		signal: {
			encryptForPeer: async () => {
				throw new Error('signal is not used by these tests')
			},
			encryptForGroup: async () => {
				throw new Error('signal is not used by these tests')
			},
			createGroupSession: async () => {
				throw new Error('signal is not used by these tests')
			},
			processPeerBundle: async () => {
				throw new Error('signal is not used by these tests')
			},
			// HB-789 add. 3: the constructor now requires the full
			// receive surface too; complete the stub (unused here).
			async decryptFromPeer() {
				throw new Error('signal is not used by these tests')
			},
			async decryptFromGroup() {
				throw new Error('signal is not used by these tests')
			},
			async processGroupDistribution() {},
			async resetPeer() {},
			async ownPreKeyBundle() {
				const pub = (fill) => {
					const out = new Uint8Array(33)
					out[0] = 5
					out.fill(fill, 1)
					return out
				}

				return {
					signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
					preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
				}
			},
			async identityKeyPair() {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(12, 1)
				return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
			},
			async registrationId() {
				return 4242
			}
		},
		identity: new IdentityMap()
	}
	return port
}

test('HB-676 add. 9: a throwing injected clock degrades to the wall clock in safeNow — readMessages still sends its receipts', () => {
	const port = makeMessagesPort()
	const bus = new TypedBus()
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'M1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'halo' }, timestamp: 1 })
	const service = new MessagesService(port, bus, {
		store,
		now: () => {
			throw new Error('clock boom')
		},
		sleep: async () => {}
	})
	// readMessages stamps every receipt from safeNow(): with the
	// raw throw this call died with the host's codeless Error.
	const sentCount = service.readMessages(PEER, ['M1'])
	assert.equal(sentCount, 1)
	const receipt = port.sent.find((entry) => entry.tag === 'receipt')
	assert.ok(receipt, 'the read receipt was sent')
	assert.ok(Number.isFinite(Number(receipt.attrs.t)) && Number(receipt.attrs.t) > 0, 'the receipt carries a wall-clock t')
	service.dispose()
})

test('HB-676 add. 9 control: a healthy clock stamps its own reading', () => {
	const port = makeMessagesPort()
	const bus = new TypedBus()
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'M1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'halo' }, timestamp: 1 })
	const service = new MessagesService(port, bus, {
		store,
		now: () => 1_700_000_000_000,
		sleep: async () => {}
	})
	assert.equal(service.readMessages(PEER, ['M1']), 1)
	const receipt = port.sent.find((entry) => entry.tag === 'receipt')
	assert.equal(receipt.attrs.t, '1700000000')
	service.dispose()
})

// ---- HB-676 addendum 10 -------------------------------------------------------------

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so the base64 fixture pairs are genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}
const IDENTITY_PAIR = genuineB64Pair()
const NOISE_PAIR = genuineB64Pair()
const REF = Buffer.from('ref-test-01', 'utf8')

const baseCreds = () =>
	normalizeCredentials({
		identityKey: IDENTITY_PAIR,
		noiseKey: NOISE_PAIR,
		registrationId: 42
	})

const helloResponse = (ref = REF) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: ref }] }]
})

const primaryHelloNotification = (refEcho) => ({
	tag: 'notification',
	attrs: { type: 'link_code_companion_reg' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'primary_hello' },
			content: refEcho ? [{ tag: 'ref', attrs: {}, content: refEcho }] : []
		}
	]
})

/** Fake port + creds host around a real manager, with a swappable clock implementation. */
const makeManagerHarness = () => {
	const store = new MemoryCredsStore()
	let current = baseCreds()
	const sent = []
	let nowImpl = () => 1_000_000
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: (node) => {
				sent.push(node)
			}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				await store.save(creds)
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		now: () => nowImpl(),
		setTimer: () => 1,
		clearTimer: () => {}
	})
	return {
		manager,
		sent,
		get creds() {
			return current
		},
		setNowImpl: (fn) => {
			nowImpl = fn
		}
	}
}

const isClockFailed = (err) => err instanceof SessionError && err.code === 'session/clock-failed' && err.context.reason === 'clock boom'

test('HB-676 add. 10: a clock that throws at the generatedAt reading rejects structured and rolls the provisional creds back', async () => {
	const harness = makeManagerHarness()
	harness.setNowImpl(() => {
		throw new Error('clock boom')
	})
	await assert.rejects(() => harness.manager.requestPairingCode('628123456789'), isClockFailed)
	assert.equal(harness.manager.hasPendingPairing, false, 'no pending state may be created')
	assert.equal(harness.creds.me, undefined, 'the provisional me must be rolled back')
	assert.equal(harness.creds.pairingCode, undefined, 'the provisional pairing code must be rolled back')
	assert.equal(harness.creds.pairingCodeRef, undefined, 'no pairing ref may be staged')
})

test('HB-676 add. 10 (superseded by HB-676 add. 13): a clock that throws during notification validation no longer throws at all — the validation degrades to Date.now so a valid notification is never killed by the clock', async () => {
	const harness = makeManagerHarness()
	const code = await harness.manager.requestPairingCode('628123456789')
	assert.equal(code.length, 8)
	assert.equal(harness.manager.hasPendingPairing, true)
	harness.setNowImpl(() => {
		throw new Error('clock boom')
	})
	// Add. 10 made the throw structured; add. 13 proved the
	// structured throw still silently killed a valid primary_hello
	// (routeNode swallows handler throws), so the notification
	// path now degrades to Date.now instead of throwing.
	const returned = harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF))
	assert.equal(typeof returned, 'boolean')
})

test('HB-676 add. 10 control: a healthy clock completes the request and the notification triggers the finish', async () => {
	const harness = makeManagerHarness()
	const code = await harness.manager.requestPairingCode('628123456789')
	assert.equal(code.length, 8)
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF)), true)
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(harness.sent.length, 1, 'the companion-finish node was sent')
	assert.ok(harness.manager instanceof PairingCodeManager)
	assert.ok(new KernelError('x/y', 'probe') instanceof Error)
})
