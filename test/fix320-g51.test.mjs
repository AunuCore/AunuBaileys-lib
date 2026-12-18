// fix320-g51.test.mjs — batch 3.0.20 group G51 (run-2755, focus 6
// auth-state/store) regression, item 698:
//
//   HB-924 addendum 2: the late-save repair judged a timed-out
//   save by identity alone (registrationId, me.id, pairingCode,
//   identity public key). A save that lost its timeout race and
//   landed after a newer save carrying only a fresher session
//   mark (lastAccountSyncTimestamp / lastPropHash, HB-1035
//   addendum 6) therefore skipped the repair, and the store
//   silently regressed to the stale snapshot while memory held
//   the new one — the exact divergence HB-924 exists to close,
//   reached through its own repair predicate. The repair now
//   judges by full snapshot equality (every field
//   snapshotCredentials carries), at both repair sites (client
//   and pairing-code manager), so a late landing whose content
//   differs from live in ANY field re-persists the live set,
//   while a late landing identical to live still draws no
//   spurious repair.
//
// Trials mirror the run-2755 probe (real client over the
// fake-server rig, credsLoadTimeoutMs=100, the mark-222 save
// stalled well past the bound) plus the manager-site facet, and fail without
// the fix; controls pin the behaviour that must not change
// (ordered saves converge, a stalled save with no successor
// converges without a repair write). Fully offline.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { PairingCodeManager, generateX25519KeyPair, snapshotCredentials } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 3000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

// ---- client site (HB-924 addendum 2 filed probe) ----------------------------

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		lastAccountSyncTimestamp: 111
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}

	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}

	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}

	return replyIq(node)
}

// Host creds store: the save carrying mark 222 stalls (a store
// that hangs, then recovers); every landing is recorded in order.
const makeStallingStore = (stallMs) => {
	const state = { stored: undefined, landings: [] }
	return {
		state,
		async load() {
			return state.stored
		},
		async save(creds) {
			const mark = creds.lastAccountSyncTimestamp
			if (mark === 222 && stallMs > 0) {
				await sleep(stallMs)
			}

			state.stored = creds
			state.landings.push(mark)
		},
		async clear() {
			state.stored = undefined
		}
	}
}

const pushDirty = async (rig, timestamp) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode({
				tag: 'ib',
				attrs: { from: '@s.whatsapp.net' },
				content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: String(timestamp) } }]
			})
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

const startClient = async (store) => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		credsStore: store,
		credsLoadTimeoutMs: 100,
		reconnect: { enabled: false }
	})
	await client.connect()
	await waitFor(() => client.creds()?.lastPropHash === 'hash-1', 'init props hash persisted')
	store.state.landings.length = 0
	return { rig, client }
}

test('HB-924 addendum 2 (fix320-late-save-same-identity-repair): a late save with a stale mark is repaired over with the live mark', async () => {
	const store = makeStallingStore(1200)
	const { rig, client } = await startClient(store)
	try {
		await pushDirty(rig, 222)
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 222, 'mark 222 live')
		// Past the 100ms save bound (the mark-222 save has lost its
		// race and the chain has released), well before its stall
		// lands: the mark-333 save lands first.
		await sleep(180)
		await pushDirty(rig, 333)
		await waitFor(() => store.state.stored?.lastAccountSyncTimestamp === 333, 'mark 333 landed first', 5000)
		await waitFor(() => store.state.landings.includes(222), 'stale mark 222 landed late', 5000)
		// The repair re-persists the live mark after the late
		// landing; identity alone is identical throughout.
		await waitFor(
			() => store.state.landings.filter((mark) => mark === 333).length >= 2,
			'repair landing after the late stale save',
			5000
		)
		assert.equal(client.creds()?.lastAccountSyncTimestamp, 333, 'live mark is 333')
		assert.equal(store.state.stored?.lastAccountSyncTimestamp, 333, 'store converges back to the live mark')
		assert.equal(store.state.landings.at(-1), 333, 'the repair landing is last')
		assert.ok(
			store.state.landings.indexOf(222) < store.state.landings.lastIndexOf(333),
			`the repair lands after the stale save; landings: ${JSON.stringify(store.state.landings)}`
		)
	} finally {
		await client.end().catch(() => undefined)
		await rig.close().catch(() => undefined)
	}
})

test('HB-924 addendum 2 control: without a stall both marks land in order', async () => {
	const store = makeStallingStore(0)
	const { rig, client } = await startClient(store)
	try {
		await pushDirty(rig, 222)
		await waitFor(() => store.state.stored?.lastAccountSyncTimestamp === 222, 'mark 222 landed')
		await pushDirty(rig, 333)
		await waitFor(() => store.state.stored?.lastAccountSyncTimestamp === 333, 'mark 333 landed')
		await sleep(150)
		assert.equal(client.creds()?.lastAccountSyncTimestamp, 333)
		assert.equal(store.state.stored?.lastAccountSyncTimestamp, 333, 'store matches live')
		assert.equal(store.state.landings.filter((mark) => mark === 222).length, 1, 'no repair write for an ordered save')
	} finally {
		await client.end().catch(() => undefined)
		await rig.close().catch(() => undefined)
	}
})

test('HB-924 addendum 2 control: a stalled save with no successor converges without a repair write', async () => {
	const store = makeStallingStore(400)
	const { rig, client } = await startClient(store)
	try {
		await pushDirty(rig, 222)
		await waitFor(() => store.state.stored?.lastAccountSyncTimestamp === 222, 'late mark 222 landed', 5000)
		await sleep(200)
		assert.equal(client.creds()?.lastAccountSyncTimestamp, 222)
		assert.equal(store.state.stored?.lastAccountSyncTimestamp, 222, 'the late landing IS the live set')
		assert.equal(store.state.landings.filter((mark) => mark === 222).length, 1, 'a late landing identical to live draws no spurious repair')
	} finally {
		await client.end().catch(() => undefined)
		await rig.close().catch(() => undefined)
	}
})

// ---- manager site (same predicate, PairingCodeManager) ----------------------

const mgrBaseCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return snapshotCredentials({
		identityKey: { publicKey: identity.publicKey, privateKey: identity.privateKey },
		noiseKey: { publicKey: noise.publicKey, privateKey: noise.privateKey },
		registrationId: 1111,
		lastAccountSyncTimestamp: 111
	})
}

// The companion-hello query rejects, so the request rolls back to
// the pre-request snapshot; the rollback save stalls and loses
// its race. The host then moves live to the same identity with a
// fresher mark and persists it before the rollback lands late.
const runManagerScenario = async (stallMs) => {
	const base = mgrBaseCreds()
	const state = { stored: undefined, landings: [] }
	let current = base
	let saveCalls = 0
	const host = {
		getCreds: () => current,
		setCreds: (creds) => {
			current = creds
		},
		saveCreds: async (creds) => {
			saveCalls += 1
			if (saveCalls === 1 && stallMs > 0) {
				await sleep(stallMs)
			}

			state.stored = creds
			state.landings.push(creds.lastAccountSyncTimestamp)
		},
		isRegistered: () => current?.me !== undefined && current.pairingCode === undefined
	}
	const port = {
		query: async () => {
			throw new Error('boom-query-failed')
		},
		sendNode: () => {}
	}
	const mgr = new PairingCodeManager({ port, host, timeoutMs: 120_000, saveTimeoutMs: 50 })
	await assert.rejects(() => mgr.requestPairingCode('628123456789'))
	current = snapshotCredentials({ ...base, lastAccountSyncTimestamp: 333 })
	await host.saveCreds(current)
	return { state, getCurrent: () => current }
}

test('HB-924 addendum 2 (fix320-late-save-same-identity-repair): manager repair judges content, not identity', async () => {
	const { state } = await runManagerScenario(300)
	await waitFor(() => state.landings.includes(111), 'stale rollback landed late')
	await waitFor(
		() => state.landings.filter((mark) => mark === 333).length >= 2,
		'manager repair landing after the late rollback'
	)
	assert.equal(state.stored?.lastAccountSyncTimestamp, 333, 'store converges back to the live mark')
	assert.equal(state.landings.at(-1), 333, 'the repair landing is last')
})

test('HB-924 addendum 2 control: manager fast rollback needs no repair', async () => {
	const { state } = await runManagerScenario(0)
	await sleep(150)
	assert.equal(state.stored?.lastAccountSyncTimestamp, 333, 'store matches live')
	assert.equal(state.landings.filter((mark) => mark === 333).length, 1, 'no repair write for an ordered save')
})

// ---- full-snapshot equality field coverage ----------------------------------

test('HB-924 addendum 2: snapshot equality covers every persisted field', async () => {
	const { sameCredentialsSnapshot } = await import('../dist/esm/kernel/session/creds.js')
	assert.equal(typeof sameCredentialsSnapshot, 'function', 'the repair predicate is a full-snapshot equality')
	// HB-795 add. 43 (3.0.22): snapshots prove pair consistency,
	// so the fixture pairs are genuine X25519 pairs (one per fill).
	const genuine = new Map()
	const pair = (fill) => {
		if (!genuine.has(fill)) {
			const { publicKey, privateKey } = generateKeyPairSync('x25519')
			genuine.set(fill, {
				publicKey: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
				privateKey: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
			})
		}

		const stored = genuine.get(fill)
		return { publicKey: Buffer.from(stored.publicKey), privateKey: Buffer.from(stored.privateKey) }
	}
	const base = snapshotCredentials({
		identityKey: pair(0x11),
		noiseKey: pair(0x21),
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		advSecretKey: Buffer.from(Array.from({ length: 32 }, (_, i) => (0x31 + i * 7) & 0xff)),
		accountDetails: Buffer.from([1, 2, 3]),
		lastAccountSyncTimestamp: 111,
		lastPropHash: 'hash-1'
	})
	assert.equal(sameCredentialsSnapshot(base, snapshotCredentials(base)), true, 'identical snapshots compare equal')
	const variants = {
		registrationId: { ...base, registrationId: 4243 },
		'me.id': { ...base, me: { id: '62867890@s.whatsapp.net', name: 'Rig User' } },
		'me.name': { ...base, me: { id: '6212345@s.whatsapp.net', name: 'Other Name' } },
		'me absent': { ...base, me: undefined },
		advSecretKey: { ...base, advSecretKey: Buffer.from(Array.from({ length: 32 }, (_, i) => (0x32 + i * 7) & 0xff)) },
		'advSecretKey absent': { ...base, advSecretKey: undefined },
		accountDetails: { ...base, accountDetails: Buffer.from([1, 2, 4]) },
		lastAccountSyncTimestamp: { ...base, lastAccountSyncTimestamp: 222 },
		'lastAccountSyncTimestamp absent': { ...base, lastAccountSyncTimestamp: undefined },
		lastPropHash: { ...base, lastPropHash: 'hash-2' },
		'lastPropHash absent': { ...base, lastPropHash: undefined }
	}
	for (const [field, variant] of Object.entries(variants)) {
		assert.equal(sameCredentialsSnapshot(base, snapshotCredentials(variant)), false, `a ${field} difference is not the same snapshot`)
	}

	// HB-795 add. 43 (3.0.22): a private-only difference cannot
	// pass snapshotCredentials (the pair would be mismatched), so
	// the private fields' equality coverage is judged on the
	// predicate directly — it compares content, and a private
	// difference alone must still read as a different snapshot.
	assert.equal(
		sameCredentialsSnapshot(base, { ...base, identityKey: { publicKey: base.identityKey.publicKey, privateKey: pair(0x7f).privateKey } }),
		false,
		'a identity private difference is not the same snapshot'
	)
	assert.equal(
		sameCredentialsSnapshot(base, { ...base, noiseKey: { publicKey: base.noiseKey.publicKey, privateKey: pair(0x7e).privateKey } }),
		false,
		'a noise private difference is not the same snapshot'
	)

	const provisional = snapshotCredentials({
		identityKey: pair(0x11),
		noiseKey: pair(0x21),
		registrationId: 4242,
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: pair(0x41),
		pairingCodeRef: Buffer.from([9, 9]),
		pairingCodeGeneratedAt: 1700000000000
	})
	assert.equal(sameCredentialsSnapshot(provisional, snapshotCredentials(provisional)), true, 'identical provisional snapshots compare equal')
	const provisionalVariants = {
		pairingCode: { ...provisional, pairingCode: 'EFGH5678' },
		pairingEphemeralKeyPair: { ...provisional, pairingEphemeralKeyPair: pair(0x42) },
		pairingCodeRef: { ...provisional, pairingCodeRef: Buffer.from([9, 8]) },
		pairingCodeGeneratedAt: { ...provisional, pairingCodeGeneratedAt: 1700000001000 }
	}
	for (const [field, variant] of Object.entries(provisionalVariants)) {
		assert.equal(sameCredentialsSnapshot(provisional, snapshotCredentials(variant)), false, `a ${field} difference is not the same snapshot`)
	}
})

test('no unhandled rejections', async () => {
	await sleep(10)
	assert.equal(unhandled, 0)
})
