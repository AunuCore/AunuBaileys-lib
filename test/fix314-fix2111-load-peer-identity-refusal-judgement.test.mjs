// fix2111 (HB-660 addendum 18): loadPeerIdentity had no
// refusal judgement, so a definitive failed read (false/null
// or a definitive record) read as
// signal/corrupt-peer-identity. It now refuses
// signal/store-failed; a stored pin reprocesses the bundle.
// Fully offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const PEER = '628222'
const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const REFUSALS = [
	['false', false],
	['null', null],
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'io failure' }]
]

const setup = async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await bob.identityKeyPair()
	const registrationId = await bob.registrationId()
	const signed = await bob.generateSignedPreKey(1)
	const preKeys = await bob.generatePreKeys(1, 1)
	const bundle = {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	}
	await alice.processPeerBundle(PEER, bundle)
	return { aliceStore, bundle }
}

for (const [label, answer] of REFUSALS) {
	test(`fix2111: loadPeerIdentity ${label} refuses store-failed, not corrupt-peer-identity`, async () => {
		const { aliceStore, bundle } = await setup()
		const provider = new EngineSignalProvider(wrapStore(aliceStore, {
			loadPeerIdentity: async () => answer
		}))
		await assert.rejects(provider.processPeerBundle(PEER, bundle), (err) => err.code === 'signal/store-failed')
	})
}

test('fix2111 control: a stored pin reprocesses the bundle', async () => {
	const { aliceStore, bundle } = await setup()
	await new EngineSignalProvider(aliceStore).processPeerBundle(PEER, bundle)
})
