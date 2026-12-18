// fix326-b3-pkmsg-own-identity.test.mjs — batch 3.0.26 B3
// item 71 (HB-570 addendum 6): a pkmsg whose envelope
// identity (field 3) is our own identity key decrypted and
// committed our key as the peer's TOFU pin, locking the
// genuine peer out. The pkmsg path now refuses it before
// any session or pin state is touched.

import assert from 'node:assert/strict'
import test from 'node:test'

import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

// Craft a pkmsg to B's bundle from a process holding B's
// own identity material (a seeded companion or a compromised
// copy): the envelope identity is B's identity key itself.
const craftSelfPkmsg = async (b, bBundle) => {
	const identity = await b.identityKeyPair()
	const sessions = new Map()
	const storage = {
		loadSession: async (id) => sessions.get(id),
		storeSession: async (id, record) => {
			sessions.set(id, record)
		},
		isTrustedIdentity: async () => true,
		loadPreKey: async () => undefined,
		removePreKey: async () => {},
		loadSignedPreKey: async () => {
			throw new Error('no signed pre-key on the crafting side')
		},
		getOurRegistrationId: async () => 4242,
		getOurIdentity: async () => ({ pubKey: Buffer.from(identity.publicKey), privKey: Buffer.from(identity.privateKey) })
	}
	const address = new engine.ProtocolAddress(B_PEER, 1)
	const builder = new engine.SessionBuilder(storage, address)
	await builder.initOutgoing({
		registrationId: bBundle.registrationId,
		identityKey: Buffer.from(bBundle.identityKey),
		signedPreKey: {
			keyId: bBundle.signedPreKey.keyId,
			publicKey: Buffer.from(bBundle.signedPreKey.publicKey),
			signature: Buffer.from(bBundle.signedPreKey.signature)
		},
		preKey: {
			keyId: bBundle.oneTimePreKey.keyId,
			publicKey: Buffer.from(bBundle.oneTimePreKey.publicKey)
		}
	})
	const cipher = new engine.SessionCipher(storage, address)
	const { body } = await cipher.encrypt(Buffer.from('crafted self pkmsg'))
	return new Uint8Array(body)
}

test('item 71: a pkmsg carrying our own identity key is refused and pins nothing', async () => {
	const bStore = new InMemorySignalStore()
	const b = new EngineSignalProvider(bStore)
	const bBundle = await bundleOf(b)
	const selfPkmsg = await craftSelfPkmsg(b, bBundle)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', selfPkmsg)), 'signal/invalid-ciphertext')
	assert.equal(await bStore.loadPeerIdentity(`${A_PEER}.0`), undefined, 'no pin was committed')
	assert.equal(await bStore.loadSession(`${A_PEER}.0`), undefined, 'no session was stored')
})

test('item 71 control: the genuine peer still onboards after the refusal', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bBundle = await bundleOf(b)
	const selfPkmsg = await craftSelfPkmsg(b, bBundle)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', selfPkmsg)), 'signal/invalid-ciphertext')
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const sent = await a.encryptForPeer(B_PEER, enc.encode('genuine hello'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, sent.kind, sent.body)), 'genuine hello')
})
