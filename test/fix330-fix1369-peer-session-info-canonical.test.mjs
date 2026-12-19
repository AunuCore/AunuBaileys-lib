// fix330-fix1369 — HB-975 addendum 89: peerSessionInfo bound
// indexInfo.baseKey to its map key by string equality, while
// the load guard binds decoded bytes — a record whose
// indexInfo.baseKey carries a surplus '=' spelling decodes to
// the same key, loads, encrypts and decrypts normally, yet
// peerSessionInfo answered "unknown". The binding now compares
// canonical decoded bytes in both the open-entry arm and the
// closed-entry arm (facet K2-T2).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const R_ID = '6284001'
const S_ID = '6284002'

async function buildPair() {
	const storeR = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(storeR)
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	let held
	for (let i = 0; i < 2; i += 1) {
		await sender.resetPeer(R_ID).catch(() => undefined)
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
		const pk = await sender.encryptForPeer(R_ID, enc.encode(`rekey-${i}`))
		await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
		const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
		await sender.decryptFromPeer(R_ID, reply.kind, reply.body)
		held = await sender.encryptForPeer(R_ID, enc.encode('held'))
	}
	const addresses = await storeR.sessionAddresses()
	const raw = await storeR.loadSession(addresses[0])
	return { storeR, receiver, sender, held, address: addresses[0], raw }
}

// A host store whose loadSession answers the mutated record
// text; everything else delegates to the real store.
const hostStoreWith = (base, address, mutated) => {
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
		loadSession: async (id) => (id === address ? mutated : base.loadSession(id)),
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

const mutateBaseKeys = (raw, { open = false, closed = false, corrupt = false } = {}) => {
	const record = JSON.parse(raw)
	for (const entry of Object.values(record._sessions)) {
		const isOpen = entry.indexInfo.closed === -1
		if ((isOpen && open) || (!isOpen && closed)) {
			entry.indexInfo.baseKey = corrupt ? `${entry.indexInfo.baseKey.slice(0, -2)}AA` : `${entry.indexInfo.baseKey}=`
		}
	}
	return JSON.stringify(record)
}

test('HB-975 add. 89: surplus-padding indexInfo.baseKey on the open entry still reports info', async () => {
	const { storeR, receiver, held, address, raw } = await buildPair()
	const before = await receiver.peerSessionInfo(S_ID)
	assert.ok(before !== undefined, 'control: canonical spelling reports info')

	const mutated = mutateBaseKeys(raw, { open: true })
	const host = new EngineSignalProvider(hostStoreWith(storeR, address, mutated))
	const info = await host.peerSessionInfo(S_ID)
	assert.ok(info !== undefined, 'the surplus spelling is in the load domain and must report info')
	assert.equal(info.registrationId, before.registrationId)
	assert.equal(info.baseKey, before.baseKey, 'the reported baseKey is the canonical map key')

	const plain = await host.decryptFromPeer(S_ID, held.kind, held.body)
	assert.equal(dec.decode(plain), 'held', 'decrypt speaks through the same record')
})

test('HB-975 add. 89 (K2-T2): surplus-padding indexInfo.baseKey on a closed entry does not poison the record', async () => {
	const { storeR, address, raw } = await buildPair()
	const record = JSON.parse(raw)
	const closedCount = Object.values(record._sessions).filter((entry) => entry.indexInfo.closed !== -1).length
	assert.ok(closedCount >= 1, 'the rig holds a closed entry')

	const mutated = mutateBaseKeys(raw, { closed: true })
	const host = new EngineSignalProvider(hostStoreWith(storeR, address, mutated))
	const info = await host.peerSessionInfo(S_ID)
	assert.ok(info !== undefined, 'a closed entry with a surplus spelling is not corrupt')
})

test('HB-975 add. 89: a baseKey naming different bytes still answers unknown', async () => {
	const { storeR, address, raw } = await buildPair()
	const mutated = mutateBaseKeys(raw, { open: true, corrupt: true })
	const host = new EngineSignalProvider(hostStoreWith(storeR, address, mutated))
	assert.equal(await host.peerSessionInfo(S_ID), undefined, 'different key bytes stay outside the domain')
})
