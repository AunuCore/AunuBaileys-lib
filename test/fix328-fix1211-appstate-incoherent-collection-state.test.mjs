// fix328-fix1211 — HB-593 addendum 8: an app-state collection
// state whose hash is not the LT fold of its indexValueMap
// (or version 0 with entries) was accepted at the creds and
// patcher-seeding boundaries; the poisoned hash then
// fork-refused the same-version server snapshot that could
// heal it, wedging the collection. The creds boundary now
// heals by dropping the incoherent entry (the ceiling-base
// pattern) and the patcher refuses it. Trials fail without
// the fix; controls pin coherent states.

import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { AppStatePatcher, deriveAppStateKeyMaterial } from '../dist/esm/services/appstate.js'

const genPair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'),
		private: Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url')
	}
}
const baseCreds = () => ({
	identityKey: genPair(),
	noiseKey: genPair(),
	registrationId: 42,
	me: { id: '628123456789@s.whatsapp.net' }
})

const hmacSha256 = (key, data) => createHmac('sha256', key).update(data).digest()
const expandMac = (valueMac) => {
	const out = new Uint8Array(128)
	for (let block = 0; block < 4; block++) out.set(hmacSha256(valueMac, new Uint8Array([block])), block * 32)
	return out
}
const mixHash = (hash, expanded, sign) => {
	const out = new Uint8Array(128)
	const hv = new DataView(hash.buffer, hash.byteOffset, hash.byteLength)
	const ev = new DataView(expanded.buffer, expanded.byteOffset, expanded.byteLength)
	const ov = new DataView(out.buffer)
	for (let limb = 0; limb < 64; limb++) ov.setUint16(limb * 2, (hv.getUint16(limb * 2, false) + sign * ev.getUint16(limb * 2, false)) & 0xffff, false)
	return out
}
const foldMap = (map) => {
	let hash = new Uint8Array(128)
	for (const valueMac of Object.values(map)) hash = mixHash(hash, expandMac(Buffer.from(valueMac, 'base64')), 1)
	return Buffer.from(hash).toString('base64')
}

const macA = Buffer.alloc(32, 0x11).toString('base64')
const idxA = Buffer.alloc(32, 0xaa).toString('base64')
const map = { [idxA]: macA }
const trueHash = foldMap(map)
const wrongHash = Buffer.alloc(128, 0x07).toString('base64')

test('fix1211: incoherent hash is healed out of normalized creds', () => {
	const creds = normalizeCredentials({ ...baseCreds(), appStateCollections: { regular: { version: 5, hash: wrongHash, indexValueMap: map } } })
	assert.equal(creds.appStateCollections.regular, undefined)
})

test('fix1211: zero hash with a non-empty map is healed out', () => {
	const creds = normalizeCredentials({
		...baseCreds(),
		appStateCollections: { regular: { version: 5, hash: Buffer.alloc(128).toString('base64'), indexValueMap: map } }
	})
	assert.equal(creds.appStateCollections.regular, undefined)
})

test('fix1211: version 0 with entries is healed out even when the fold is true', () => {
	const creds = normalizeCredentials({ ...baseCreds(), appStateCollections: { regular: { version: 0, hash: trueHash, indexValueMap: map } } })
	assert.equal(creds.appStateCollections.regular, undefined)
})

test('fix1211 control: coherent state survives normalize and snapshot', () => {
	const creds = normalizeCredentials({ ...baseCreds(), appStateCollections: { regular: { version: 5, hash: trueHash, indexValueMap: map } } })
	assert.equal(creds.appStateCollections.regular.hash, trueHash)
	const snapshot = snapshotCredentials(creds)
	assert.equal(snapshot.appStateCollections.regular.hash, trueHash)
})

test('fix1211 control: version 5 with the empty-map fold survives', () => {
	const creds = normalizeCredentials({
		...baseCreds(),
		appStateCollections: { regular: { version: 5, hash: Buffer.alloc(128).toString('base64'), indexValueMap: {} } }
	})
	assert.equal(creds.appStateCollections.regular.version, 5)
})

const keyId = Buffer.from([1, 2, 3, 4])
const keyData = Buffer.alloc(32, 0x5a)
const mkPatcher = (state) =>
	new AppStatePatcher(
		{ query: async () => { throw new Error('no network in test') } },
		{
			keys: () => deriveAppStateKeyMaterial(keyId, keyData),
			keysFor: () => deriveAppStateKeyMaterial(keyId, keyData),
			state: () => state
		}
	)
const incoherentState = { version: 5, hash: Buffer.from(wrongHash, 'base64'), indexValueMap: new Map([[idxA, Buffer.from(macA, 'base64')]]) }
const coherentState = { version: 5, hash: Buffer.from(trueHash, 'base64'), indexValueMap: new Map([[idxA, Buffer.from(macA, 'base64')]]) }

test('fix1211: patcher refuses to seed or adopt an incoherent state', () => {
	assert.throws(
		() => mkPatcher(incoherentState).buildPatchNode({ collection: 'regular', index: ['mute', '628123456789@s.whatsapp.net'], operation: 'SET', actionField: 2, actionInner: new Uint8Array([1, 2]), apiVersion: 3 }),
		(err) => err.code === 'service/invalid-request'
	)
	assert.throws(
		() => mkPatcher(undefined).resyncCollection('regular', incoherentState),
		(err) => err.code === 'service/invalid-request'
	)
})

test('fix1211 control: patcher builds and adopts a coherent state', () => {
	const node = mkPatcher(coherentState).buildPatchNode({ collection: 'regular', index: ['mute', '628123456789@s.whatsapp.net'], operation: 'SET', actionField: 2, actionInner: new Uint8Array([1, 2]), apiVersion: 3 })
	assert.equal(typeof node, 'object')
	const patcher = mkPatcher(undefined)
	patcher.resyncCollection('regular', coherentState)
	assert.equal(patcher.collectionState('regular').version, 5)
})
