// fix330-fix1418 — HB-1015 addendum 42: the duplicate-key JSON
// scan was absent at the remaining store consumers. The
// engine's loadSession over a host store parsed dup-key text
// last-wins (`{"_sessions":{},"_sessions":<genuine>}` loaded
// and encrypted; the reverse order answered corrupt-session)
// while the bundled stores refuse the same text, and
// decodeTcTokenEntry read the second token / resurrected an
// expired timestamp. loadSession now refuses dup-key text as
// corrupt-session, the derived parses (peerSessionInfo,
// pre-checks, restore) stay silent over it, and the tc-token
// decode answers unreadable.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { TcTokenManager } from '../dist/esm/services/chats.js'

const enc = new TextEncoder()
const R_ID = '6284001'
const S_ID = '6284002'
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

async function buildPair() {
	const storeR = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(storeR)
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const bundleR = await receiver.ownPreKeyBundle({ oneTimeCount: 1 })
	const identityR = await receiver.identityKeyPair()
	const registrationR = await receiver.registrationId()
	const oneTime = bundleR.preKeys[0]
	await sender.processPeerBundle(R_ID, {
		registrationId: registrationR,
		identityKey: identityR.publicKey,
		signedPreKey: { keyId: bundleR.signedPreKey.keyId, publicKey: bundleR.signedPreKey.keyPair.publicKey, signature: bundleR.signedPreKey.signature },
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	})
	const pk = await sender.encryptForPeer(R_ID, enc.encode('first'))
	await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
	const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
	await sender.decryptFromPeer(R_ID, reply.kind, reply.body)
	const addresses = await storeR.sessionAddresses()
	const raw = await storeR.loadSession(addresses[0])
	return { storeR, receiver, address: addresses[0], raw }
}

const hostStoreWith = (base, address, text) => {
	const wrap = (name) => (...args) => base[name](...args)
	return {
		loadIdentity: wrap('loadIdentity'),
		saveIdentity: wrap('saveIdentity'),
		loadRegistrationId: wrap('loadRegistrationId'),
		saveRegistrationId: wrap('saveRegistrationId'),
		loadPreKey: wrap('loadPreKey'),
		savePreKey: wrap('savePreKey'),
		removePreKey: wrap('removePreKey'),
		preKeyIds: wrap('preKeyIds'),
		loadSignedPreKey: wrap('loadSignedPreKey'),
		saveSignedPreKey: wrap('saveSignedPreKey'),
		signedPreKeyIds: wrap('signedPreKeyIds'),
		loadSession: async (id) => (id === address ? text : base.loadSession(id)),
		saveSession: wrap('saveSession'),
		loadPeerIdentity: wrap('loadPeerIdentity'),
		savePeerIdentity: wrap('savePeerIdentity'),
		removeSession: wrap('removeSession'),
		removePeerIdentity: wrap('removePeerIdentity'),
		loadPreKeyHighWater: wrap('loadPreKeyHighWater'),
		savePreKeyHighWater: wrap('savePreKeyHighWater'),
		loadSenderKeyState: wrap('loadSenderKeyState'),
		saveSenderKeyState: wrap('saveSenderKeyState'),
		senderKeyStateKeys: wrap('senderKeyStateKeys'),
		loadSessionPruneTombstones: wrap('loadSessionPruneTombstones'),
		saveSessionPruneTombstones: wrap('saveSessionPruneTombstones')
	}
}

test('HB-1015 add. 42: dup-key session text refuses corrupt-session in both key orders', async () => {
	const { storeR, address, raw } = await buildPair()
	const sessions = JSON.parse(raw)._sessions
	const sessionsText = JSON.stringify(sessions)
	const dupWins = `{"_sessions":{},"_sessions":${sessionsText}}`
	const dupLoses = `{"_sessions":${sessionsText},"_sessions":{}}`

	for (const [label, text] of [['dupWins', dupWins], ['dupLoses', dupLoses]]) {
		const host = new EngineSignalProvider(hostStoreWith(storeR, address, text))
		let code = 'ok'
		try {
			await host.encryptForPeer(S_ID, enc.encode('halo'))
		} catch (err) {
			code = codeOf(err)
		}
		assert.equal(code, 'signal/corrupt-session', `${label}: the verdict no longer depends on key order`)
		assert.equal(await host.peerSessionInfo(S_ID), undefined, `${label}: peerSessionInfo stays silent over dup-key text`)
	}
})

test('HB-1015 add. 42: the genuine record still encrypts (control)', async () => {
	const { receiver } = await buildPair()
	const out = await receiver.encryptForPeer(S_ID, enc.encode('halo'))
	assert.ok(out.body.length > 0)
	assert.ok((await receiver.peerSessionInfo(S_ID)) !== undefined)
})

test('HB-1015 add. 42: dup-key tc-token text reads unreadable', async () => {
	const NOW_S = 1_700_000_000
	const PEER = '628222@s.whatsapp.net'
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => entries.set(key, value)
	}
	const manager = new TcTokenManager({ store, now: () => NOW_S * 1000, query: async () => undefined })
	const tokenA = Buffer.from([1]).toString('base64')
	const tokenB = Buffer.from([2]).toString('base64')

	entries.set(`tctoken:${PEER}`, `{"token":"${tokenA}","token":"${tokenB}","timestamp":${NOW_S},"senderTimestamp":${NOW_S}}`)
	assert.equal(await manager.readTcToken(PEER), undefined, 'the second token no longer wins')

	entries.set(
		`tctoken:${PEER}`,
		`{"token":"${tokenA}","timestamp":${NOW_S - 40 * 24 * 3600},"timestamp":${NOW_S},"senderTimestamp":${NOW_S}}`
	)
	assert.equal(await manager.readTcToken(PEER), undefined, 'an expired-then-live timestamp pair does not resurrect the token')

	entries.set(`tctoken:${PEER}`, JSON.stringify({ token: tokenA, timestamp: NOW_S, senderTimestamp: NOW_S }))
	const entry = await manager.readTcToken(PEER)
	assert.deepEqual(entry?.token, new Uint8Array([1]), 'control: a clean entry still reads')
})
