// fix320-g40.test.mjs — batch 3.0.20 group G40 (run-2744, focus 2
// socket connection/pairing) regressions:
//
//   HB-611 addendum 2 (item 587, parent fix verified here):
//   finishPairing stored the provisional pairing markers with the
//   registered credentials, so the next reconnect treated the
//   session as provisional and a restart dropped `me` entirely.
//   HB-732 addendum 2 (item 590): client credential saves were
//   not serialized — a slow first save landed after a newer one
//   and regressed the store to the older snapshot.
//   HB-1012 addendum 6 (item 591): a pinned version candidate
//   had no [2, 3000] shape gate — [3, 3000, 1] won the
//   cross-validation maximum and wedged the monotonic version
//   memory for the life of the process.
//   HB-895 addendum 9 (item 592): closeTransportQuietly waited
//   on a host close() without a bound — a close that never
//   settles left a zombie session with no recovery.
//
// Trials mirror the run-2744 adjudication probe and fail without
// their fix; controls pin the behaviour that must not change.
// Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { BUNDLED_WA_VERSION, fetchLatestBaileysVersion, fetchLatestWaVersion } from '../dist/esm/client/wa-version.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await tick(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const registeredCreds = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		...extra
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

	if (child === 'link_code_companion_reg') {
		return replyIq(node, [
			{
				tag: 'link_code_companion_reg',
				attrs: { stage: 'companion_hello' },
				content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF-2744') }]
			}
		])
	}

	return replyIq(node)
}

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await tick(20)
		}
	}
}

const appVersionPin = { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } }

// ---------- HB-611 addendum 2 (item 587) ----------

test('fix320-provisional-markers-stripped-on-completion (HB-611 addendum 2): completePairing from marker-carrying creds stores no markers and reconnects registered', async () => {
	const rig = await startFakeServer({ script: rigScript })
	let stored
	const store = {
		load: async () => stored,
		save: async (creds) => {
			stored = creds
		},
		clear: async () => {
			stored = undefined
		},
		peek: () => stored
	}
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		pairingMode: 'code',
		reconnect: { enabled: true, backoff: { baseMs: 50, factor: 1, maxMs: 100 } },
		payloadOptions: appVersionPin
	})
	try {
		await client.connect()
		await client.requestPairingCode('628123456789')
		const live = client.creds()
		assert.notEqual(live.pairingCode, undefined, 'the pairing-code request staged provisional markers')
		// The reasonable host path: complete pairing from the live
		// creds() snapshot plus the server-issued identity. The
		// snapshot still carries every provisional marker.
		await client.completePairing({
			identityKey: { public: live.identityKey.publicKey, private: live.identityKey.privateKey },
			noiseKey: { public: live.noiseKey.publicKey, private: live.noiseKey.privateKey },
			registrationId: live.registrationId,
			me: { id: '628123456789@s.whatsapp.net', name: 'Rig User' },
			advSecretKey: live.advSecretKey,
			pairingCode: live.pairingCode,
			pairingEphemeralKeyPair: {
				public: live.pairingEphemeralKeyPair.publicKey,
				private: live.pairingEphemeralKeyPair.privateKey
			},
			pairingCodeRef: live.pairingCodeRef,
			pairingCodeGeneratedAt: live.pairingCodeGeneratedAt
		})
		assert.equal(client.session.state(), 'registered')
		const persisted = store.peek()
		assert.equal(persisted.me?.id, '628123456789@s.whatsapp.net')
		assert.equal(persisted.pairingCode, undefined, 'registered credentials never carry pairingCode')
		assert.equal(persisted.pairingEphemeralKeyPair, undefined, 'registered credentials never carry pairingEphemeralKeyPair')
		assert.equal(persisted.pairingCodeRef, undefined, 'registered credentials never carry pairingCodeRef')
		assert.equal(persisted.pairingCodeGeneratedAt, undefined, 'registered credentials never carry pairingCodeGeneratedAt')

		// A reconnect must come back as a registered login, not
		// fall back to awaiting-code on the surviving markers.
		await tick(300)
		rig.connections.at(-1).close()
		await waitFor(
			() => rig.connections.length >= 2 && client.session.state() === 'registered',
			'reconnect as registered',
			15_000
		)
		await tick(200)
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---------- HB-732 addendum 2 (item 590) ----------

test('fix320-creds-save-serialized (HB-732 addendum 2): a slow first save cannot land after a newer snapshot', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const landed = []
	let stored
	const store = {
		load: async () => stored,
		save: async (creds) => {
			// The ts222 save is slow: without serialization the
			// ts333 save lands first and the late ts222 write
			// regresses the store behind the client's back.
			if (creds.lastAccountSyncTimestamp === 222) {
				await tick(1200)
			}

			landed.push(creds.lastAccountSyncTimestamp)
			stored = creds
		},
		clear: async () => {
			stored = undefined
		},
		peek: () => stored
	}
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds({ lastAccountSyncTimestamp: 111 }),
		credsStore: store,
		reconnect: { enabled: false },
		payloadOptions: appVersionPin
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await tick(300)
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }]
		})
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 222, 'client mark 222')
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '333' } }]
		})
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 333, 'client mark 333')
		await waitFor(() => store.peek()?.lastAccountSyncTimestamp === 333, 'store mark 333')
		// Outlast the slow ts222 write: unserialized, it lands
		// inside this window and the store regresses to 222.
		await tick(1600)
		assert.equal(client.creds()?.lastAccountSyncTimestamp, 333)
		assert.equal(store.peek()?.lastAccountSyncTimestamp, 333, 'the store never regresses to the older snapshot')
		// HB-1035 addendum 60 (fix1739): the restored
		// registration resync (and the key-gap re-fire) can
		// re-persist the collections after mark 222 lands,
		// saving the same 222 snapshot a second time. The
		// serialization invariant is order, not save count:
		// landed marks never decrease and end at 333.
		const landedMarks = landed.filter((ts) => ts === 222 || ts === 333)
		assert.ok(landedMarks.length >= 2, 'both marks landed')
		assert.equal(landedMarks[0], 222)
		assert.equal(landedMarks.at(-1), 333)
		assert.ok(
			landedMarks.every((ts, index) => index === 0 || ts >= landedMarks[index - 1]),
			'saves land in issue order (a same-mark re-persist is not a regression)'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---------- HB-1012 addendum 6 (item 591) ----------

const versionFetchStub = (pinBody, swRevision = 1056665814) => async (url) => {
	const body = url.includes('sw.js') ? `self.__x={"client_revision":${swRevision}}` : pinBody
	return { ok: true, status: 200, text: async () => body, body: null }
}

test('fix320-pin-version-shape-gate (HB-1012 addendum 6): a pin outside [2, 3000, x] is not a version candidate', async () => {
	// Poisoned shape: primary 3. The component gate alone let
	// this through as "latest".
	const poisoned = await fetchLatestBaileysVersion({ fetchImpl: versionFetchStub('const version = [3, 3000, 1]') })
	assert.equal(poisoned.isLatest, false, 'a [3, 3000, 1] pin is never reported as latest')
	assert.deepEqual(poisoned.version, [...BUNDLED_WA_VERSION])

	// Poisoned shape: secondary other than 3000.
	const wrongSecondary = await fetchLatestBaileysVersion({
		fetchImpl: versionFetchStub('const version = [2, 3001, 1056665999]')
	})
	assert.equal(wrongSecondary.isLatest, false)
	assert.deepEqual(wrongSecondary.version, [...BUNDLED_WA_VERSION])

	// Control: a well-shaped pin still reads as latest.
	const healthy = await fetchLatestBaileysVersion({
		fetchImpl: versionFetchStub('const version = [2, 3000, 1056665815]')
	})
	assert.equal(healthy.isLatest, true)
	assert.deepEqual(healthy.version, [2, 3000, 1056665815])

	// A poisoned line does not shadow a healthy pin below it.
	const mixed = await fetchLatestBaileysVersion({
		fetchImpl: versionFetchStub('const version = [3, 3000, 1]\nconst version = [2, 3000, 1056665815]')
	})
	assert.equal(mixed.isLatest, true)
	assert.deepEqual(mixed.version, [2, 3000, 1056665815])

	// Cross-validation: the poisoned pin can no longer beat the
	// live sw.js revision (pre-fix this combined to 3.3000.1 and
	// the monotonic memory wedged it).
	const combined = await fetchLatestWaVersion({ fetchImpl: versionFetchStub('const version = [3, 3000, 1]') })
	assert.equal(combined.isLatest, true)
	assert.deepEqual(combined.version, [2, 3000, 1056665814], 'the live sw.js revision governs, not the poisoned pin')

	// Control: a healthy fresher pin still wins the maximum.
	const combinedHealthy = await fetchLatestWaVersion({
		fetchImpl: versionFetchStub('const version = [2, 3000, 1056665815]')
	})
	assert.deepEqual(combinedHealthy.version, [2, 3000, 1056665815])
})

// ---------- HB-895 addendum 9 (item 592) ----------

const failureCloseRig = async (closeNeverSettles) => {
	const rig = await startFakeServer({ script: rigScript })
	let failOnce = true
	const factory = (url) => {
		const inner = new WsTransport({ url })
		return {
			get state() {
				return inner.state
			},
			connect: () => inner.connect(),
			send: (data) => inner.send(data),
			sendTracked: async (data) => {
				if (failOnce) {
					failOnce = false
					throw new Error('write failed')
				}

				return inner.sendTracked(data)
			},
			close: closeNeverSettles ? () => new Promise(() => {}) : () => inner.close(),
			dispose: () => inner.dispose(),
			onData: (handler) => inner.onData(handler),
			onClose: (handler) => inner.onClose(handler),
			onError: (handler) => inner.onError(handler)
		}
	}
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		transportFactory: factory,
		reconnect: { enabled: true, backoff: { baseMs: 50, factor: 1, maxMs: 100 } },
		payloadOptions: appVersionPin
	})
	let closeEvents = 0
	client.events.on('close', () => {
		closeEvents += 1
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	// A failed tracked send poisons the session and failure-
	// closes the transport — the real trigger for the bounded
	// close path.
	await client.session
		.sendNodeTracked({ tag: 'iq', attrs: { id: 'f1', type: 'get', to: '@s.whatsapp.net' }, content: [{ tag: 'ping', attrs: {} }] })
		.catch(() => {})
	return { rig, client, closeEvents: () => closeEvents }
}

test('fix320-failure-close-bounded (HB-895 addendum 9): a close() that never settles still drives recovery', async () => {
	const { rig, client, closeEvents } = await failureCloseRig(true)
	try {
		await waitFor(() => rig.connections.length >= 2, 'reconnect after the bounded failure close', 12_000)
		await waitFor(() => client.session.state() === 'registered', 'registered again after recovery', 12_000)
		await tick(300)
		assert.equal(closeEvents(), 1, 'the close path ran exactly once')
		assert.equal(client.session.state(), 'registered', 'no zombie session')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-895 addendum 9 control: a settling close() recovers without waiting for the bound', async () => {
	const { rig, client, closeEvents } = await failureCloseRig(false)
	try {
		await waitFor(() => rig.connections.length >= 2, 'prompt reconnect on a settling close', 3000)
		await waitFor(() => client.session.state() === 'registered', 'registered again after recovery', 8000)
		assert.equal(closeEvents(), 1)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-732/HB-1012/HB-895 addenda: no unhandled rejections leaked', async () => {
	await tick(100)
	assert.equal(unhandled, 0)
})
