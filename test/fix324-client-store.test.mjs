// fix324-client-store.test.mjs — batch 3.0.24 items 118, 119,
// 120 (HB-948 addenda 6/7, HB-872 addendum 1).
//
// Shared-store verdicts: the store receives a copy it may
// retain without aliasing the repair snapshot, the save-chain
// state is one chain across the ESM and CJS copies even over
// a frozen store, and version resolution never degrades below
// a remembered floor.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { after } from 'node:test'

import { BUNDLED_WA_VERSION, createClient, createConnectVersionResolver } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const requireCjs = createRequire(import.meta.url)
const { createClient: createClientCjs } = requireCjs('../dist/cjs/client/index.js')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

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

const registeredRaw = (id) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id, name: 'Rig User' }
	}
}

const replyIq = (node) => {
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

const keyShare = (fill) => [{ keyId: new Uint8Array(4).fill(fill), keyData: Uint8Array.from({ length: 32 }, (_, i) => (fill * 37 + i * 13 + 7) & 0xff) }]

test('HB-948 add. 6: a store mutating its retained save argument cannot rewrite the repair snapshot', async () => {
	const rig = await startFakeServer({ script: replyIq })
	let releaseGate
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const store = {
		saved: undefined,
		retained: [],
		saveCount: 0,
		load: async () => store.saved,
		save: async (creds) => {
			store.saveCount += 1
			store.retained.push(creds)
			if (store.saveCount === 1) {
				await gate
			}

			store.saved = creds
		},
		clear: async () => {
			store.saved = undefined
		}
	}
	const makeClient = (id) =>
		createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			credsStore: store,
			initialCreds: registeredRaw(id),
			credsLoadTimeoutMs: 150,
			fetchLatestVersion: async () => [2, 3000, 1056665813],
			reconnect: { enabled: false }
		})
	const first = makeClient('6211111@s.whatsapp.net')
	const second = makeClient('6222222@s.whatsapp.net')
	try {
		await first.connect()
		const shareFirst = first.noteAppStateSyncKeyShare(keyShare(1)).catch(() => {})
		await waitFor(() => store.saveCount >= 1, 'the first save is gated in flight')
		await first.end().catch(() => {})
		await second.connect()
		await second.noteAppStateSyncKeyShare(keyShare(2))
		await waitFor(() => store.saved?.me?.id === '6222222@s.whatsapp.net', 'the second save lands')
		// The host store now mutates the argument it retained.
		const retainedSecond = store.retained.find((creds) => creds.me?.id === '6222222@s.whatsapp.net')
		assert.ok(retainedSecond, 'the store retained the second save argument')
		retainedSecond.me.id = '6299999@s.whatsapp.net'
		releaseGate()
		await shareFirst
		// The gated first save lands late and regresses the
		// store; the repair must re-persist the second
		// client's true snapshot, not the mutated argument.
		await waitFor(() => store.saveCount >= 3, 'the regression repair saves')
		await sleep(300)
		assert.equal(store.saved?.me?.id, '6222222@s.whatsapp.net', 'the repair persisted the true snapshot')
	} finally {
		releaseGate()
		await first.end().catch(() => {})
		await second.end().catch(() => {})
		await rig.close()
	}
})

test('HB-948 add. 7: ESM and CJS clients share one save chain over a frozen store', async () => {
	const rig = await startFakeServer({ script: replyIq })
	let releaseGate
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const backing = { saved: undefined, saveCount: 0 }
	const store = Object.freeze({
		load: async () => backing.saved,
		save: async (creds) => {
			backing.saveCount += 1
			if (backing.saveCount === 1) {
				await gate
			}

			backing.saved = creds
		},
		clear: async () => {
			backing.saved = undefined
		}
	})
	const options = (id) => ({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: registeredRaw(id),
		credsLoadTimeoutMs: 150,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	const esmClient = createClient(options('6211111@s.whatsapp.net'))
	const cjsClient = createClientCjs(options('6222222@s.whatsapp.net'))
	try {
		await esmClient.connect()
		const shareEsm = esmClient.noteAppStateSyncKeyShare(keyShare(1)).catch(() => {})
		await waitFor(() => backing.saveCount >= 1, 'the ESM save is gated in flight')
		await cjsClient.connect()
		await cjsClient.noteAppStateSyncKeyShare([...keyShare(2), ...keyShare(3)])
		await waitFor(() => backing.saved?.me?.id === '6222222@s.whatsapp.net', 'the CJS save lands')
		// The ESM client ends while its save is still gated:
		// a successor owns the store, so only the shared
		// chain's regression repair may answer the late
		// landing (the ended client's own late-save repair
		// stands down by design).
		await esmClient.end().catch(() => {})
		releaseGate()
		await shareEsm
		// The late ESM save regresses the store; the shared
		// chain's repair must restore the CJS snapshot (two
		// app-state keys) instead of leaving the ESM one.
		await waitFor(() => backing.saveCount >= 3, 'the cross-copy repair saves')
		await sleep(300)
		assert.equal(backing.saved?.me?.id, '6222222@s.whatsapp.net', 'the final snapshot is the CJS one')
		assert.equal(backing.saved?.appStateSyncKeys?.length, 2, 'the CJS key set survives')
	} finally {
		releaseGate()
		await esmClient.end().catch(() => {})
		await cjsClient.end().catch(() => {})
		await rig.close()
	}
})

test('HB-872 add. 1: version resolution degrades to the remembered floor, never below it', async () => {
	// HB-872 addendum 2 (batch 3.0.26 item 55): adoption is
	// capped at the bundled revision + MAX_REVISION_ADVANCE
	// (100_000_000) — the old 2000000000 fixture is now an
	// implausible store value the resolver rightly refuses.
	// The remembered floor sits halfway into the advance
	// window: above the bundled floor, inside the cap.
	const remembered = [2, 3000, BUNDLED_WA_VERSION[2] + 50_000_000]
	let memory = JSON.stringify({ version: remembered })
	const storage = {
		read: async () => memory,
		write: async (text) => {
			memory = text
		}
	}
	const malformed = createConnectVersionResolver({ storage, fetchLatest: async () => [-1] })
	assert.deepEqual(await malformed.resolve(), remembered, 'a malformed fetch verdict degrades to the remembered floor')
	assert.deepEqual(malformed.lastKnown(), remembered)
	const older = createConnectVersionResolver({ storage, fetchLatest: async () => [2, 3000, 100] })
	assert.deepEqual(await older.resolve(), remembered, 'an older fetch verdict never lowers the floor')
	const raised = [2, 3000, remembered[2] + 1]
	const newer = createConnectVersionResolver({ storage, fetchLatest: async () => raised })
	assert.deepEqual(await newer.resolve(), raised, 'a newer fetch verdict still raises the floor')
	assert.deepEqual(newer.lastKnown(), raised)
})
