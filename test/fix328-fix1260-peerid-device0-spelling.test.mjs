// fix328-fix1260-peerid-device0-spelling.test.mjs
// HB-1027 add.10: the bare peer-id spelling mapped to
// device 1 while an explicit .0 named the primary
// device — one device split into two provider
// addresses, splitting sessions, TOFU pins, and
// resetPeer across spellings.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const enc = new TextEncoder()
const codeOf = async (fn) => {
	try {
		await fn()
		return 'OK'
	} catch (err) {
		return err?.code ?? 'unknown'
	}
}
const mkPeer = (b, id, reg) => ({
	registrationId: reg,
	identityKey: id.publicKey,
	signedPreKey: { keyId: b.signedPreKey.keyId, publicKey: b.signedPreKey.keyPair.publicKey, signature: b.signedPreKey.signature },
	oneTimePreKey: b.preKeys[0] ? { keyId: b.preKeys[0].keyId, publicKey: b.preKeys[0].keyPair.publicKey } : undefined
})

test('fix1260: bare and .0 are one canonical address, .1 stays distinct', () => {
	assert.equal(parsePeerId('628111').address, '628111.0')
	assert.equal(parsePeerId('628111.0').address, '628111.0')
	assert.equal(parsePeerId('628111.00').address, '628111.0')
	assert.equal(parsePeerId('628111.1').address, '628111.1')
	assert.equal(parsePeerId('628111').deviceId, 0)
})

test('fix1260: a session built under .0 encrypts under the bare spelling', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const ab = await a.ownPreKeyBundle({ oneTimeCount: 5 })
	await b.processPeerBundle('628111.0', mkPeer(ab, await a.identityKeyPair(), await a.registrationId()))
	assert.equal(await codeOf(() => b.encryptForPeer('628111', enc.encode('x'))), 'OK')
	assert.ok((await b.peerSessionInfo('628111')) !== undefined)
	assert.ok((await b.peerSessionInfo('628111.0')) !== undefined)
})

test('fix1260: the TOFU pin no longer splits across bare and .0', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const ab = await a.ownPreKeyBundle({ oneTimeCount: 5 })
	await b.processPeerBundle('628111.0', mkPeer(ab, await a.identityKeyPair(), await a.registrationId()))
	const impostor = new EngineSignalProvider(new InMemorySignalStore())
	const ib = await impostor.ownPreKeyBundle({ oneTimeCount: 5 })
	const impostorPeer = mkPeer(ib, await impostor.identityKeyPair(), await impostor.registrationId())
	assert.equal(await codeOf(() => b.processPeerBundle('628111', impostorPeer)), 'signal/identity-changed')
})

test('fix1260: resetPeer under the bare spelling removes the .0 session', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const ab = await a.ownPreKeyBundle({ oneTimeCount: 5 })
	await b.processPeerBundle('628111.0', mkPeer(ab, await a.identityKeyPair(), await a.registrationId()))
	await b.resetPeer('628111')
	assert.equal(await b.peerSessionInfo('628111.0'), undefined)
	assert.equal(await codeOf(() => b.encryptForPeer('628111.0', enc.encode('x'))), 'signal/no-session')
})
