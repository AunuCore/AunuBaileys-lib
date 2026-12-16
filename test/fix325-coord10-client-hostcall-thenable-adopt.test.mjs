// fix325-coord10-client-hostcall-thenable-adopt.test.mjs —
// batch 3.0.25 COORD10 item 358 (HB-676 addendum 139).
//
// hostCall returned the host result from an async method, so
// a foreign thenable was assimilated natively and whatever
// its then() handed back was discarded — a thenable whose
// operation succeeds but whose then() returns a rejected
// promise orphaned that rejection (proven on the store.load
// and transport.connect paths). hostCall and raceWithBound
// now adopt the host result like every sibling boundary.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const tick = async () => {
	await new Promise((resolve) => setTimeout(resolve, 10))
	await new Promise((resolve) => setTimeout(resolve, 10))
}

// A thenable whose operation fulfils with `value` but whose
// then() hands back a rejected promise — native assimilation
// discards that return and orphans the rejection.
const hostileThenable = (value) => ({
	then(onFulfilled) {
		onFulfilled(value)
		return Promise.reject(new Error('then() return rejection'))
	}
})

const unregisteredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	}
}

const makeStore = (loadImpl) => {
	const store = {
		saved: undefined,
		load: loadImpl,
		save: async (creds) => {
			store.saved = creds
		},
		clear: async () => {
			store.saved = undefined
		}
	}
	return store
}

test('item 358 / HB-676 add. 139: a hostile thenable from store.load orphans no rejection', async () => {
	const rig = await startFakeServer()
	// A plain function, not async: an async wrapper would
	// assimilate the thenable natively before hostCall ever
	// saw it.
	const store = makeStore(() => hostileThenable(undefined))
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: unregisteredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		const before = unhandled
		await client.connect()
		await tick()
		assert.equal(unhandled, before, 'the then() return rejection was settled, not orphaned')
		assert.ok(rig.clientPayloads.length >= 1, 'the connect still completed')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 358 / HB-676 add. 139: a hostile thenable from transport.connect orphans no rejection', async () => {
	const rig = await startFakeServer()
	const store = makeStore(async () => store.saved)
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: unregisteredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false },
		transportFactory: (transportUrl) => {
			const transport = new WsTransport({ url: transportUrl })
			const connect = transport.connect.bind(transport)
			transport.connect = () => hostileThenable(connect())
			return transport
		}
	})
	try {
		const before = unhandled
		await client.connect()
		await tick()
		assert.equal(unhandled, before, 'the then() return rejection was settled, not orphaned')
		assert.ok(rig.clientPayloads.length >= 1, 'the connect still completed')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 358 control: a native promise from store.load connects cleanly', async () => {
	const rig = await startFakeServer()
	const store = makeStore(async () => store.saved)
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: unregisteredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		const before = unhandled
		await client.connect()
		await tick()
		assert.equal(unhandled, before)
		assert.ok(rig.clientPayloads.length >= 1)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
