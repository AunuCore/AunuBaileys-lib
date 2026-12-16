// fix324-client-guards.test.mjs — batch 3.0.24 items 15-20, 80
// (HB-1004 addenda 247-250, HB-676 addendum 109, HB-895
// addendum 10, HB-1004 addendum 267).
//
// Revoked-Proxy probes at the client/session boundaries: a
// revoked value used to replace the structured verdict with a
// raw TypeError (Array.isArray / instanceof traps), slip a dead
// callable past a typeof verdict, or cross a port boundary
// without a code. Every case below asserts the structured
// verdict, with a healthy control beside it.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient, composeClientPayload, createConnectVersionResolver, fetchLatestWaVersion } from '../dist/esm/client/index.js'
import { KernelError, SessionError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager, PairingMachine, generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { ReconnectTimer, backoffDelay } from '../dist/esm/kernel/transport/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'
import { stubSignalProvider } from './helpers/signal-provider.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const unregisteredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	}
}

const stubTransport = () => ({
	state: 'open',
	connect: async () => {},
	send: () => {},
	sendTracked: async () => {},
	close: async () => {},
	dispose: () => {},
	onData: () => () => {},
	onClose: () => () => {},
	onError: () => () => {}
})

test('HB-1004 add. 247: revoked options take the structured verdict at client, payload and version boundaries', async () => {
	assert.throws(
		() => createClient(revoked({ url: 'ws://rig.invalid' })),
		(err) => err instanceof KernelError && err.code === 'config/bad-client-options'
	)
	assert.throws(
		() => createClient({ url: 'ws://rig.invalid', routingInfo: revoked(new Uint8Array(4)) }),
		(err) => err instanceof KernelError && err.code === 'config/bad-client-options'
	)
	assert.throws(
		() => createClient({ url: 'ws://rig.invalid', certRootPublicKey: new Proxy(new Uint8Array(32), {}) }),
		(err) => err instanceof KernelError && err.code === 'config/bad-client-options'
	)
	assert.throws(
		() => createConnectVersionResolver(revoked({})),
		(err) => err instanceof KernelError && err.code === 'session/bad-version-options'
	)
	await assert.rejects(
		() => fetchLatestWaVersion(revoked({})),
		(err) => err instanceof KernelError && err.code === 'session/bad-version-options'
	)
	// backoffDelay is a total function: revoked options degrade
	// to the defaults instead of throwing raw.
	assert.equal(backoffDelay(0, revoked({})), 1000)
	assert.equal(backoffDelay(2, { baseMs: 100, factor: 2, maxMs: 10000 }), 400)
	// Control: healthy options construct.
	const client = createClient({ url: 'ws://rig.invalid', routingInfo: new Uint8Array([1, 2]) })
	await client.end()
})

test('HB-1004 add. 248: payload key gate refuses revoked and Proxy-wrapped views structured', () => {
	const registration = {
		signedPreKey: { keyId: 1, publicKey: new Uint8Array(32).fill(7), signature: new Uint8Array(64).fill(3) }
	}
	const creds = normalizeCredentials(unregisteredRaw())
	creds.identityKey.publicKey = revoked(new Uint8Array(32))
	assert.throws(
		() => composeClientPayload(creds, {}, registration),
		(err) => err instanceof KernelError && err.code === 'session/bad-credentials'
	)
	const creds2 = normalizeCredentials(unregisteredRaw())
	assert.throws(
		() =>
			composeClientPayload(creds2, {}, {
				signedPreKey: { keyId: 1, publicKey: new Proxy(new Uint8Array(32), {}), signature: new Uint8Array(64).fill(3) }
			}),
		(err) => err instanceof KernelError && err.code === 'session/bad-credentials'
	)
	// Control: the healthy set composes.
	assert.equal(composeClientPayload(normalizeCredentials(registeredRaw()), {}).username, 6212345)
})

test('HB-1004 add. 248/249: KernelError construction and machine dispatch survive revoked values', () => {
	const err = new SessionError('probe', 'context carries a revoked value', { bad: revoked({ a: 1 }) })
	assert.equal(err.code, 'session/probe')
	const machine = new PairingMachine()
	assert.throws(
		() => machine.dispatch(revoked(() => {})),
		(thrown) => thrown instanceof KernelError && thrown.code === 'session/illegal-transition'
	)
})

test('HB-1004 add. 250: ReconnectTimer and PairingCodeManager refuse revoked callables at construction', () => {
	assert.throws(
		() => new ReconnectTimer({}, revoked(() => {})),
		(err) => err instanceof KernelError && err.code === 'transport/bad-options'
	)
	let calls = 0
	const timer = new ReconnectTimer({ baseMs: 5 }, () => {
		calls += 1
	})
	timer.schedule()
	return sleep(30).then(() => {
		assert.equal(calls, 1)
		timer.stop()
	})
})

const managerRig = (queryImpl) => {
	let live = normalizeCredentials(unregisteredRaw())
	const host = {
		getCreds: () => live,
		setCreds: (creds) => {
			live = creds
		},
		saveCreds: async () => {},
		isRegistered: () => false
	}
	const manager = new PairingCodeManager({
		port: { query: queryImpl, sendNode: () => {} },
		host
	})
	return { manager, host }
}

test('HB-1004 add. 250: PairingCodeManager refuses a revoked port method', () => {
	assert.throws(
		() =>
			new PairingCodeManager({
				port: { query: revoked(async () => ({})), sendNode: () => {} },
				host: { getCreds: () => undefined, setCreds: () => {}, saveCreds: async () => {}, isRegistered: () => false }
			}),
		(err) => err instanceof KernelError && err.code === 'session/bad-pairing-code-options'
	)
})

test('HB-676 add. 109: an unclassified port.query failure wraps as pairing-query-failed', async () => {
	const boom = managerRig(async () => {
		throw new Error('boom')
	})
	await assert.rejects(
		() => boom.manager.requestPairingCode('628123456789'),
		(err) => err instanceof KernelError && err.code === 'session/pairing-query-failed'
	)
	const revokedRig = managerRig(async () => {
		throw revoked(new Error('gone'))
	})
	await assert.rejects(
		() => revokedRig.manager.requestPairingCode('628123456789'),
		(err) => err instanceof KernelError && err.code === 'session/pairing-query-failed'
	)
	// Control: a structured port failure keeps its identity.
	const structured = managerRig(async () => {
		throw new SessionError('query-timeout', 'no answer')
	})
	await assert.rejects(
		() => structured.manager.requestPairingCode('628123456789'),
		(err) => err instanceof KernelError && err.code === 'session/query-timeout'
	)
	await boom.manager.dispose().catch(() => {})
	await revokedRig.manager.dispose().catch(() => {})
	await structured.manager.dispose().catch(() => {})
})

test('HB-1004 add. 267: onNode refuses a revoked handler and accepts a live Proxy handler', async () => {
	const client = createClient({ url: 'ws://rig.invalid' })
	try {
		assert.throws(
			() => client.session.onNode('message', revoked(() => {})),
			(err) => err instanceof KernelError && err.code === 'session/bad-node-handler'
		)
		const off = client.session.onNode(
			'message',
			new Proxy(() => {}, {})
		)
		off()
	} finally {
		await client.end()
	}
})

const validBundle = (overrides = {}) => ({
	signedPreKey: {
		keyId: 1,
		keyPair: { publicKey: new Uint8Array(32).fill(7), privateKey: new Uint8Array(32).fill(9) },
		signature: new Uint8Array(64).fill(3)
	},
	preKeys: [],
	signedPreKeyChanged: false,
	...overrides
})

test('HB-895 add. 10: an async ownPreKeyBundle rejection normalizes to prekey-bundle-failed', async () => {
	for (const failure of [new Error('boom'), revoked(new Error('gone'))]) {
		const client = createClient({
			url: 'ws://rig.invalid',
			initialCreds: unregisteredRaw(),
			transportFactory: () => stubTransport(),
			// HB-789 add. 4: full provider surface; the async rejection is the rig's.
			signalProvider: stubSignalProvider({
				ownPreKeyBundle: async () => {
					throw failure
				}
			}),
			reconnect: { enabled: false }
		})
		await assert.rejects(
			() => client.connect(),
			(err) => err instanceof KernelError && err.code === 'session/prekey-bundle-failed'
		)
		await client.end().catch(() => {})
	}
})

test('HB-1004 add. 247/248: a bundle with revoked preKeys takes the structured bundle verdict', async () => {
	const client = createClient({
		url: 'ws://rig.invalid',
		initialCreds: unregisteredRaw(),
		transportFactory: () => stubTransport(),
		// HB-789 add. 4: full provider surface; the revoked preKeys are the rig's.
		signalProvider: stubSignalProvider({
			ownPreKeyBundle: async () => validBundle({ preKeys: revoked([]) })
		}),
		reconnect: { enabled: false }
	})
	await assert.rejects(
		() => client.connect(),
		(err) => err instanceof KernelError && err.code === 'session/prekey-bundle-failed'
	)
	await client.end().catch(() => {})
})

test('HB-1004 add. 249: a handler throwing a revoked value reports handler-failed and the receive loop continues', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'digest') {
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }] }
			}

			if (child === 'count') {
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [{ tag: 'count', attrs: { value: '50' } }] }
			}

			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const errors = []
		client.events.on('stanza-handler-error', (payload) => errors.push(payload))
		client.session.onNode('message', (node) => {
			if (node.attrs?.id === 'M-REVOKED') {
				throw revoked(new Error('gone'))
			}
		})
		const push = async (id) => {
			const deadline = Date.now() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode({ tag: 'message', attrs: { id, from: '6212345@s.whatsapp.net', type: 'chat' }, content: [] })
					return
				} catch (err) {
					if (Date.now() > deadline) {
						throw err
					}

					await sleep(20)
				}
			}
		}
		await push('M-REVOKED')
		await waitFor(() => errors.length >= 1, 'the revoked handler failure is reported')
		assert.deepEqual(errors[0], { tag: 'message', code: 'session/handler-failed' })
		await sleep(200)
		assert.equal(
			rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === 'M-REVOKED'),
			false,
			'the declined stanza is not acked'
		)
		// The receive loop survived: the next stanza still routes and acks.
		await push('M-OK')
		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === 'M-OK'),
			'the next stanza is acked'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-930 add. 1: ReconnectTimer.reset cancels the pending timer so the next schedule recomputes the delay', async () => {
	let calls = 0
	const timer = new ReconnectTimer({ baseMs: 30, factor: 20, maxMs: 10000 }, () => {
		calls += 1
	})
	try {
		assert.equal(timer.schedule(), 30)
		await waitFor(() => calls === 1, 'the first attempt fires')
		// Attempt 1 arms the grown 600 ms delay.
		assert.equal(timer.schedule(), 600)
		timer.reset()
		assert.equal(timer.pending, false, 'reset cancels the pending timer')
		// The fresh schedule recomputes the base delay instead
		// of reporting the stale armed one.
		// schedule() reporting the fresh 30 ms (not the stale
		// armed 600 ms) is the deterministic discriminator;
		// wall-clock fire timing is load-dependent here.
		assert.equal(timer.schedule(), 30)
		await waitFor(() => calls === 2, 'the reset attempt fires', 5000)
	} finally {
		timer.stop()
	}
})
