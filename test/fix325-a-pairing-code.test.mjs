// fix325-a-pairing-code.test.mjs — batch 3.0.25 group A
// items 60, 229 (manager face), and the pairing-code face of
// item 97 (HB-1043 addendum 9, HB-1004 addendum 288, HB-729
// addendum 23).
//
// A port query that never settles must not wedge the
// pairing-code request past its bound, and a rate-limit
// verdict arms a local cooldown that later requests honour
// without spending server calls.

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

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01', 'utf8') }] }]
})

const makeHarness = ({ queryImpl } = {}) => {
	const store = new MemoryCredsStore()
	let current = normalizeCredentials({
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42
	})
	const timers = new Map()
	let timerSeq = 0
	let nowMs = 1_000_000
	const queried = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node, timeoutMs) => {
				queried.push({ node, timeoutMs })
				return queryImpl ? queryImpl(node) : helloResponse()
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
		now: () => nowMs,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return {
		manager,
		queried,
		timers,
		setNow: (value) => {
			nowMs = value
		},
		fireTimers: () => {
			for (const [id, entry] of [...timers]) {
				timers.delete(id)
				entry.fn()
			}
		}
	}
}

const flush = async () => {
	for (let i = 0; i < 5; i += 1) {
		await new Promise((resolve) => setImmediate(resolve))
	}
}

test('item 60 / HB-1043 add. 9: a never-settling port query refuses at the bound instead of wedging', async () => {
	const harness = makeHarness({ queryImpl: () => new Promise(() => {}) })
	const pending = harness.manager.requestPairingCode('628123456789')
	const watched = pending.then(
		() => 'resolved',
		(err) => err
	)
	await flush()
	assert.equal(harness.queried.length, 1)
	assert.ok(harness.timers.size >= 1, 'the bound timer is armed')
	harness.fireTimers()
	const outcome = await watched
	assert.ok(
		outcome instanceof KernelError && outcome.code === 'session/pairing-query-timeout',
		`expected pairing-query-timeout, got ${outcome?.code ?? outcome}`
	)
})

test('item 60 control: a settling port query returns its code and clears the bound', async () => {
	const harness = makeHarness()
	const code = await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(code, 'ABCD1234')
	// Only the ref-expiry timer remains; the query bound was
	// cleared on settle (firing what is left must not reject
	// anything already resolved).
	assert.equal(harness.timers.size, 1)
})

test('item 229 (manager) / HB-1004 add. 288: a rate-limit verdict arms a cooldown later requests honour', async () => {
	const harness = makeHarness({
		queryImpl: async () => ({
			tag: 'iq',
			attrs: { type: 'error', from: '@s.whatsapp.net' },
			content: [{ tag: 'error', attrs: { code: '429', retry_after: '120' } }]
		})
	})
	await assert.rejects(() => harness.manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(harness.queried.length, 1)

	// Inside the cooldown the manager refuses locally — no
	// server call, structured verdict with the remaining ms.
	await assert.rejects(
		() => harness.manager.requestPairingCode('628123456789'),
		(err) => err.code === 'session/rate-limited' && err.retryAfterMs > 0 && err.retryAfterMs <= 120000
	)
	assert.equal(harness.queried.length, 1, 'the cooldown spent no server call')

	// Past the cooldown the server is asked again.
	harness.setNow(1_000_000 + 121_000)
	await assert.rejects(() => harness.manager.requestPairingCode('628123456789'), isCode('session/rate-limited'))
	assert.equal(harness.queried.length, 2)
})

test('item 97 (pairing-code face) / HB-729 add. 23: typo\'d manager keys refuse structured', () => {
	const port = { query: async () => helloResponse(), sendNode: () => {} }
	const host = { getCreds: () => undefined, setCreds: () => {}, saveCreds: async () => {}, isRegistered: () => false }
	assert.throws(() => new PairingCodeManager({ port, host, timeoutMS: 5 }), isCode('session/bad-pairing-code-options'))
	const manager = new PairingCodeManager({ port, host, timeoutMs: 60000 })
	assert.ok(manager)
})
