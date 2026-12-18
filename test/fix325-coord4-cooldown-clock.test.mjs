// fix325-coord4-cooldown-clock.test.mjs — batch 3.0.25
// COORD4 item 308 (HB-721 addendum 8).
//
// The local 429 cooldown failed open when the injected
// clock threw: the gate proceeded to the server and
// noteRateLimit left the cooldown unarmed, so a host loop
// hammered a server that already said when to come back.
// The gate fails closed, and a cooldown whose arming
// clock failed arms at the first answering read.
//
// fix1342 (HB-1061 addendum 12) moved the cooldown
// deadline to monotonic time, so expiry below waits out
// a short real cooldown instead of advancing the
// injected wall clock; the fail-closed legs are
// unchanged.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const genuineIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const ID_PUB = Buffer.from(genuineIdentity.publicKey.slice(1)).toString('base64')
const ID_PRIV = Buffer.from(genuineIdentity.privateKey).toString('base64')
const NOISE_PUB = Buffer.from(genuineNoise.publicKey.slice(1)).toString('base64')
const NOISE_PRIV = Buffer.from(genuineNoise.privateKey).toString('base64')

const rateLimitedResponse = () => ({
	tag: 'iq',
	attrs: { type: 'error' },
	content: [{ tag: 'error', attrs: { code: '429', retry_after_ms: '400' } }]
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const store = new MemoryCredsStore()
	let current = normalizeCredentials({
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42
	})
	let nowMs = 1_000_000
	let clockThrows = false
	const queried = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node) => {
				queried.push(node)
				return rateLimitedResponse()
			},
			sendNode: () => {}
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
		now: () => {
			if (clockThrows) {
				throw new Error('clock unavailable')
			}

			return nowMs
		}
	})
	return {
		manager,
		queried,
		setClockThrows: (value) => {
			clockThrows = value
		},
		advance: (ms) => {
			nowMs += ms
		}
	}
}

test('item 308 / HB-721 add. 8: a throwing clock inside the cooldown refuses locally, no server call', async () => {
	const harness = makeHarness()
	await assert.rejects(() => harness.manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(harness.queried.length, 1)
	harness.setClockThrows(true)
	await assert.rejects(() => harness.manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(harness.queried.length, 1, 'the gate failed closed instead of spending a server call')
	harness.setClockThrows(false)
	await sleep(450)
	await assert.rejects(() => harness.manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(harness.queried.length, 2, 'past the cooldown the server is asked again')
})

test('item 308 / HB-721 add. 8: a cooldown whose arming clock threw arms at the first answering read', async () => {
	const store = new MemoryCredsStore()
	let current = normalizeCredentials({
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42
	})
	let nowMs = 1_000_000
	let clockThrows = false
	const queried = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node) => {
				queried.push(node)
				// The clock dies after the gate read it, before
				// noteRateLimit arms the cooldown.
				clockThrows = true
				return rateLimitedResponse()
			},
			sendNode: () => {}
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
		now: () => {
			if (clockThrows) {
				throw new Error('clock unavailable')
			}

			return nowMs
		}
	})
	await assert.rejects(() => manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(queried.length, 1)
	clockThrows = false
	await assert.rejects(() => manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(queried.length, 1, 'the deferred cooldown refuses locally once the clock answers')
	await sleep(450)
	await assert.rejects(() => manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(queried.length, 2, 'the armed cooldown expires after its real span')
})
