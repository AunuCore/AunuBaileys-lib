// Fix 3.0.26 regression tests — HB-789 addendum 4 (item 142):
// an object-shaped but dead signalProvider ({}, a revoked
// Proxy) passed createClient's shape check and then failed
// every handshake, burning the pairing budget on a
// configuration that can never connect. The provider's method
// surface is now validated live at construction. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { UnconnectedSignalProvider } from '../dist/esm/signal/provider.js'
import { makeClient, makeRig } from './helpers/fix326-b2-rig.mjs'

const isBadClientOptions = (err) => err instanceof KernelError && err.code === 'config/bad-client-options'

test('HB-789 add. 4: an empty-object signalProvider refuses at construction', () => {
	const rig = makeRig()
	assert.throws(() => makeClient(rig, { signalProvider: {} }), isBadClientOptions)
})

test('HB-789 add. 4: a revoked signalProvider refuses at construction', () => {
	const rig = makeRig()
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	assert.throws(() => makeClient(rig, { signalProvider: proxy }), isBadClientOptions)
})

test('HB-789 add. 4: a provider missing one required method refuses at construction', () => {
	const rig = makeRig()
	const provider = new UnconnectedSignalProvider()
	const partial = { kind: provider.kind }
	for (const method of [
		'identityKeyPair',
		'registrationId',
		'generatePreKeys',
		'generateSignedPreKey',
		'ownPreKeyBundle',
		'processPeerBundle',
		'resetPeer',
		'peerSessionInfo',
		'decryptFromPeer',
		'createGroupSession',
		'rotateGroupSession',
		'processGroupDistribution',
		'encryptForGroup',
		'decryptFromGroup'
	]) {
		partial[method] = provider[method].bind(provider)
	}

	// encryptForPeer deliberately absent.
	assert.throws(() => makeClient(rig, { signalProvider: partial }), isBadClientOptions)
})

test('HB-789 add. 4: a complete provider constructs', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { signalProvider: new UnconnectedSignalProvider() })
	await client.end().catch(() => {})
})
