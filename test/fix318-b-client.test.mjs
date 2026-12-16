// fix318-b-client.test.mjs — batch 3.0.18 cluster B regressions.
//
// - HB-1028 (HIGH): the QR ref chain counted every emit (the first
//   included) against the pairing machine's 6-reissue cap while the
//   ref queue holds up to 32, so the 7th emit threw
//   session/challenge-reissue-exhausted out of the rotation timer as
//   an uncaughtException — or, on the iq route, wedged the chain
//   with no close. The chain now ends with the structured 408
//   qr-refs-exhausted close instead.
// - HB-975 addendum 10: applyMigration pre-validation did not mirror
//   the identity map's link shape, the adapter key/value length
//   caps, or the adapter collection caps, so a hand-built result was
//   refused only after partial writes landed (or the summary counted
//   sessions eviction had dropped). All are refused up front with
//   migration/bad-result and zero writes.
// Fully offline against the fake-server rig / recording targets.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content
})

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [
		{
			tag: 'pair-device',
			attrs: {},
			content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') }))
		}
	]
})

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

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

const qrClient = async (qrTimeoutMs = 30) => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs,
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return { rig, client, qrs }
}

const closeInfo = (client, timeoutMs = 5000) =>
	Promise.race([
		new Promise((resolve) => client.events.on('close', resolve)),
		new Promise((_, reject) => setTimeout(() => reject(new Error('close never fired')), timeoutMs))
	])

test('HB-1028: a ref chain past the reissue cap closes 408 instead of crashing the timer', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		// Batch 3.0.25 amendment (HB-542 add. 4): the QR
		// lifetime now floors at 1000 ms, so the 30 ms pin
		// rotates at 1 s per ref — seven budgeted emissions
		// plus the exhausting tick need ~7 s, past the
		// default 5 s close window.
		const closed = closeInfo(client, 20000)
		await pushNode(
			rig,
			pairDeviceStanza('7001', ['ref-1', 'ref-2', 'ref-3', 'ref-4', 'ref-5', 'ref-6', 'ref-7', 'ref-8'])
		)
		const info = await closed
		// HB-1028 add. 1: the budget is 1 issuance + 6
		// reissues = 7 emissions; the 8th ref closes 408.
		assert.equal(qrs.length, 7, 'the seven budgeted challenges were issued')
		assert.ok(qrs[6].value.includes('#ref-7,'))
		assert.equal(info.unexpected, true)
		assert.equal(info.code, 408)
		assert.equal(info.reason, 'qr-refs-exhausted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1028: budget spent before the chain starts closes 408 on the first emit, no wedge', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		// HB-1028 add. 1: spend the full budget — 1 issuance
		// + 6 reissues = 7 host-supplied challenges.
		for (let i = 0; i < 7; i += 1) {
			client.session.supplyChallenge({ kind: 'qr', value: `host-qr-${i}` })
		}

		assert.equal(qrs.length, 7)
		const closed = closeInfo(client)
		await pushNode(rig, pairDeviceStanza('7002', ['ref-late']))
		const info = await closed
		assert.equal(qrs.length, 7, 'no eighth challenge was issued')
		assert.equal(info.code, 408)
		assert.equal(info.reason, 'qr-refs-exhausted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1028 control: a short ref chain still cycles and exhausts with 408', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		const closed = closeInfo(client)
		await pushNode(rig, pairDeviceStanza('7003', ['ref-a', 'ref-b']))
		const info = await closed
		assert.equal(qrs.length, 2)
		assert.equal(info.code, 408)
		assert.equal(info.reason, 'qr-refs-exhausted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-975 addendum 10 ---------------------------------------------------

const bytes = (length, fill) => new Uint8Array(length).fill(fill)
// HB-625 addendum 19 / HB-795 addendum 30: migration proves
// pair consistency and identity != noise.
const sessionSa = new InMemorySignalStore()
const sessionSb = new InMemorySignalStore()
const sessionA = new EngineSignalProvider(sessionSa)
const sessionB = new EngineSignalProvider(sessionSb)
const rawBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: rawBundle.signedPreKey.keyId, publicKey: rawBundle.signedPreKey.keyPair.publicKey, signature: rawBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: rawBundle.preKeys[0].keyId, publicKey: rawBundle.preKeys[0].keyPair.publicKey }
	})
await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const SESSION_TEXT = await sessionSa.loadSession('628222.1')
const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuineProvider.identityKeyPair()
const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const pair = () => ({ publicKey: genuineIdentity.publicKey.slice(1), privateKey: genuineIdentity.privateKey })
const noisePair = () => ({ publicKey: genuineNoise.publicKey.slice(1), privateKey: genuineNoise.privateKey })
const pub33 = (fill) => {
	const key = bytes(33, fill)
	key[0] = 0x05
	return key
}

const baseResult = () => ({
	creds: { identityKey: pair(), noiseKey: noisePair(), registrationId: 1234 },
	preKeys: [{ keyId: 2, keyPair: { publicKey: genuineBundle.preKeys[0].keyPair.publicKey.slice(1), privateKey: genuineBundle.preKeys[0].keyPair.privateKey } }],
	signedPreKey: { keyId: 7, keyPair: { publicKey: genuineBundle.signedPreKey.keyPair.publicKey.slice(1), privateKey: genuineBundle.signedPreKey.keyPair.privateKey }, signature: genuineBundle.signedPreKey.signature },
	sessions: [{ address: '111.1', serialized: SESSION_TEXT }],
	peerIdentities: [{ identifier: '222.1', identityKey: pub33(9) }],
	senderKeys: [
		{
			stateKey: 'peer:g:111.1',
			state: {
				keyId: 3,
				iteration: 3,
				chainKey: bytes(32, 3),
				signingPublicKey: genuineIdentity.publicKey,
			signingPrivateKey: genuineIdentity.privateKey,
				skippedMessageKeys: []
			}
		}
	],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [{ pnJid: '628111@s.whatsapp.net', lidJid: '628999@lid' }],
	report: []
})

const recordingTargets = () => {
	const calls = []
	const record = (name) => async (...args) => {
		calls.push([name, ...args])
	}

	// HB-975 addendum 60: applyMigration refuses a target it
	// cannot prove empty, so the fixture carries load methods
	// answering "nothing stored" for every probed slot. Loads
	// are not recorded: `calls` tracks writes only.
	const empty = async () => undefined
	const emptyList = async () => []

	return {
		calls,
		credsStore: { save: record('creds'), load: empty },
		signalStore: {
			saveIdentity: record('identity'),
			saveRegistrationId: record('registrationId'),
			savePreKey: record('preKey'),
			saveSignedPreKey: record('signedPreKey'),
			saveSession: record('session'),
			savePeerIdentity: record('peerIdentity'),
			saveSenderKeyState: record('senderKey'),
			savePreKeyHighWater: record('highWater'),
			loadIdentity: empty,
			loadRegistrationId: empty,
			preKeyIds: emptyList,
			signedPreKeyIds: emptyList,
			sessionAddresses: emptyList,
			peerIdentityIds: emptyList,
			senderKeyStateKeys: emptyList,
			loadPreKeyHighWater: empty
		},
		identityMap: new IdentityMap()
	}
}

const rejectsBadResultBeforeAnyWrite = async (result, label) => {
	const targets = recordingTargets()
	await assert.rejects(applyMigration(result, targets), (err) => {
		assert.ok(!(err instanceof TypeError), `${label}: expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, 'migration/bad-result', label)
		return true
	})
	assert.equal(targets.calls.length, 0, `${label}: nothing was written`)
}

test('HB-975 add. 10 control: a well-formed result still applies and links', async () => {
	const targets = recordingTargets()
	const summary = await applyMigration(baseResult(), targets)
	assert.deepEqual(summary, { preKeys: 1, signedPreKey: true, sessions: 1, peerIdentities: 1, senderKeys: 1, lidMappings: 1 })
	assert.equal(targets.identityMap.lidFor('628111@s.whatsapp.net'), '628999@lid')
})

test('HB-975 add. 10: malformed lid pairs are refused before any write', async () => {
	const cases = [
		['non-numeric pn user', { pnJid: 'abc@s.whatsapp.net', lidJid: '628999@lid' }],
		['swapped sides', { pnJid: '628999@lid', lidJid: '628111@s.whatsapp.net' }],
		['33-digit pn user', { pnJid: `${'1'.repeat(33)}@s.whatsapp.net`, lidJid: '628999@lid' }],
		['33-digit lid user', { pnJid: '628111@s.whatsapp.net', lidJid: `${'9'.repeat(33)}@lid` }],
		['non-numeric lid user', { pnJid: '628111@s.whatsapp.net', lidJid: 'xyz@lid' }]
	]
	for (const [label, mapping] of cases) {
		const result = baseResult()
		result.lidMappings = [mapping]
		await rejectsBadResultBeforeAnyWrite(result, label)
	}
})

test('HB-975 add. 10: over-length key parts and values are refused before any write', async () => {
	const long = 'x'.repeat(1100)
	const cases = [
		[
			'session address 1100',
			(result) => {
				result.sessions = [{ address: long, serialized: SESSION_TEXT }]
			}
		],
		[
			'session address with NUL',
			(result) => {
				result.sessions = [{ address: '111\0.1', serialized: SESSION_TEXT }]
			}
		],
		[
			'serialized 8MiB+1',
			(result) => {
				result.sessions = [{ address: '111.1', serialized: 'x'.repeat(8 * 1024 * 1024 + 1) }]
			}
		],
		[
			'peer identifier 1100',
			(result) => {
				result.peerIdentities = [{ identifier: long, identityKey: pub33(9) }]
			}
		],
		[
			'sender stateKey 1100',
			(result) => {
				result.senderKeys[0].stateKey = long
			}
		],
		[
			'distribution message past the encoded value cap',
			(result) => {
				result.senderKeys[0].state.distributionMessage = bytes(6 * 1024 * 1024, 5)
			}
		]
	]
	for (const [label, mutate] of cases) {
		const result = baseResult()
		mutate(result)
		await rejectsBadResultBeforeAnyWrite(result, label)
	}
})

test('HB-975 add. 10: collections past the store caps are refused before any write', async () => {
	const overSessions = baseResult()
	overSessions.sessions = Array.from({ length: 2001 }, (_, i) => ({ address: `${100000 + i}.1`, serialized: SESSION_TEXT }))
	await rejectsBadResultBeforeAnyWrite(overSessions, '2001 distinct sessions')

	const overSenderKeys = baseResult()
	overSenderKeys.senderKeys = Array.from({ length: 1001 }, (_, i) => ({
		stateKey: `peer:g:${100000 + i}.1`,
		state: {
			keyId: 3,
			iteration: 3,
			chainKey: bytes(32, 3),
			signingPublicKey: genuineIdentity.publicKey,
			signingPrivateKey: genuineIdentity.privateKey,
			skippedMessageKeys: []
		}
	}))
	await rejectsBadResultBeforeAnyWrite(overSenderKeys, '1001 distinct sender keys')

	// At the cap the result still applies, and duplicates collapse
	// before the cap is counted (2001 entries, 2000 distinct).
	const atCap = baseResult()
	atCap.sessions = Array.from({ length: 2001 }, (_, i) => ({
		address: `${100000 + Math.min(i, 1999)}.1`,
		serialized: SESSION_TEXT
	}))
	const targets = recordingTargets()
	const summary = await applyMigration(atCap, targets)
	assert.equal(summary.sessions, 2000)
})
