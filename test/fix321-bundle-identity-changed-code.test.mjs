// Fix 3.0.21 regression tests — HB-570 addendum 2: a bundle from
// a reinstalled peer (new identity, valid bundle) was refused as
// the generic signal/session-init-failed, indistinguishable from
// a corrupt bundle. The trust refusal is the one failure whose
// recovery is resetPeer, and the verdict must say so.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const bundleFor = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

test('HB-570 add. 2: a reinstalled peer bundle is refused as signal/identity-changed', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle('628222', await bundleFor(b))
	const first = await a.encryptForPeer('628222', new TextEncoder().encode('before reinstall'))
	assert.equal(new TextDecoder().decode(await b.decryptFromPeer('628111', first.kind, first.body)), 'before reinstall')

	// The peer reinstalls: new identity and registration, a valid
	// bundle. The TOFU pin refuses it — with the identity-changed
	// verdict, not the generic session-init failure.
	const reinstalled = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(a.processPeerBundle('628222', await bundleFor(reinstalled)), (err) => {
		assert.equal(err.code, 'signal/identity-changed')
		return true
	})

	// The documented recovery works: resetPeer, then the same
	// bundle builds a session.
	await a.resetPeer('628222')
	await a.processPeerBundle('628222', await bundleFor(reinstalled))
	const second = await a.encryptForPeer('628222', new TextEncoder().encode('after reset'))
	assert.equal(new TextDecoder().decode(await reinstalled.decryptFromPeer('628111', second.kind, second.body)), 'after reset')
})

test('HB-570 add. 2 control: a corrupt bundle keeps its invalid-bundle verdict', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleFor(b)
	bundle.signedPreKey.signature = new Uint8Array(64).fill(0x5a)
	await assert.rejects(a.processPeerBundle('628222', bundle), (err) => err.code === 'signal/invalid-bundle')
})
