// Fix 3.0.21 regression tests — HB-1045 addendum 2: the base-key
// snapshot/reset candidate set was only [peerKey, legacy bare], so a
// session living only in the alternate address-form slot (e.g. the
// LID form established before the PN<->LID link was known) was never
// snapshotted at BASE_KEY_CHECK_RETRY and never reset at the retry
// limit. The stuck ratchet kept serving every later message.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_LID = '100000000000001@lid'
const PEER_ID = '628222.0'
const PEER_LID_ID = 'lid-100000000000001.0'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 100; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const bundleFor = async (provider, oneTimeKeyId) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: {
			keyId: oneTimeKeyId ?? bundle.preKeys[0].keyId,
			publicKey: bundle.preKeys[0].keyPair.publicKey
		}
	}
}

const beBytes = (value, length) => {
	const out = new Uint8Array(length)
	let remaining = value
	for (let i = length - 1; i >= 0; i--) {
		out[i] = remaining & 0xff
		remaining = Math.floor(remaining / 256)
	}

	return out
}

const makeService = (signal) => {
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
	const events = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, events, service }
}

/**
 * Our session with the peer lives ONLY in `sessionSlot`; the peer's
 * retry receipts (registration matching, so the stale-registration
 * reset stays out) run the re-send loop to its cap. At the limit the
 * stuck-ratchet guard must reset the slot that actually holds the
 * session.
 */
const runRetryLoop = async (sessionSlot) => {
	const alice = new EngineSignalProvider()
	const bob = new EngineSignalProvider()
	await alice.processPeerBundle(sessionSlot, await bundleFor(bob))
	await bob.processPeerBundle('628111.0', await bundleFor(alice, 100))
	const registration = await bob.registrationId()
	const { port, events, service } = makeService(alice)
	port.identity.link(PEER, PEER_LID)
	const sent = await service.send(PEER, { text: 'base-key alt slot' })
	const framesBefore = port.sent.filter((node) => node.tag === 'message').length
	for (let i = 0; i < 6; i++) {
		port.inject({
			tag: 'receipt',
			attrs: { type: 'retry', from: PEER, id: sent.id },
			content: [{ tag: 'registration', attrs: {}, content: beBytes(registration, 4) }]
		})
		await settle()
	}

	await waitFor(() => events.retryNotFound.some((event) => event.reason === 'retry-limit'), 'retry-limit')
	const info = await alice.peerSessionInfo(sessionSlot)
	const resends = port.sent.filter((node) => node.tag === 'message').length - framesBefore
	service.dispose()
	return { resends, sessionAfter: info === undefined ? 'gone' : 'present' }
}

test('HB-1045 add. 2: a stuck session in the alternate-form slot is reset at the retry limit', async () => {
	const alt = await runRetryLoop(PEER_LID_ID)
	assert.equal(alt.sessionAfter, 'gone', `alternate-form session must be reset (resends=${alt.resends})`)
})

test('HB-1045 add. 2 control: the canonical slot still resets at the retry limit', async () => {
	const control = await runRetryLoop(PEER_ID)
	assert.equal(control.sessionAfter, 'gone', `canonical session must be reset (resends=${control.resends})`)
})
