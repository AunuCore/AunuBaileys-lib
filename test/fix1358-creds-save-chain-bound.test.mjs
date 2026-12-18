// fix1358-creds-save-chain-bound.test.mjs — HB-1059
// addendum 10 (batch 3.0.29 item 91): the client creds save
// chain accepted every save as its own chain node behind a
// store write that never settles — no depth cap, no
// coalescing — so 600 saves behind a wedged store retained
// 600 unsettled writes (invariant A). Saves past the
// pending cap now coalesce into one batch; one flush write
// with the newest snapshot settles it when a slot frees.
// Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content
})

const openClient = async (rig, extra = {}) => {
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false },
		credsLoadTimeoutMs: 20,
		...extra
	})
	await client.connect()
	await waitFor(() => client['isOpen'] === true, 'session open')
	return client
}

test('fix1358: saves behind a wedged store stay bounded and the newest snapshot lands after release', async () => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	let releaseGate
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const landed = []
	let saveCalls = 0
	const wedgedStore = {
		load: async () => undefined,
		save: async (creds) => {
			saveCalls += 1
			await gate
			landed.push(creds)
		},
		clear: async () => {}
	}
	const client = await openClient(rig, { credsStore: wedgedStore })
	try {
		const N = 120
		const runs = []
		for (let i = 0; i < N; i++) {
			runs.push(client['updateSessionCreds']({ lastPropHash: `h${i}` }).catch(() => {}))
		}

		await Promise.all(runs)
		await sleep(50)
		const retained = client['credsSavesInFlight'].size
		assert.ok(retained <= 20, `retained in-flight saves stay bounded behind the wedged store (got ${retained} of ${N})`)
		assert.ok(saveCalls <= 20, `underlying store writes stay bounded (got ${saveCalls} of ${N})`)

		releaseGate()
		await waitFor(() => client['credsSavesInFlight'].size === 0, 'save chain drains after release')
		assert.equal(landed.at(-1)?.lastPropHash, `h${N - 1}`, 'the newest snapshot is what the store converges to')
	} finally {
		releaseGate()
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('fix1358: a healthy store still lands the last of many saves', async () => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const healthy = new MemoryCredsStore()
	const client = await openClient(rig, { credsStore: healthy })
	try {
		const runs = []
		for (let i = 0; i < 30; i++) {
			runs.push(client['updateSessionCreds']({ lastPropHash: `h${i}` }))
		}

		await Promise.all(runs)
		const loaded = await healthy.load()
		assert.equal(loaded?.lastPropHash, 'h29', 'the last save landed')
		assert.equal(client['credsSavesInFlight'].size, 0, 'nothing stays in flight')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
