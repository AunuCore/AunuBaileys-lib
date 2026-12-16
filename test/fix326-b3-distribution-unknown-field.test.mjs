// fix326-b3-distribution-unknown-field.test.mjs — batch
// 3.0.26 B3 item 75 (HB-982 addendum 148): the group
// distribution envelope accepted unknown fields, so a
// smuggled field rode into an installed sender-key state.
// The envelope field set is now closed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const B_ID = '628222.0'
const GROUP = '120363001@g.us'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const groupRig = async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const signing = engine.curve.generateKeyPair()
	const keyId = 424242
	const chainKey0 = new Uint8Array(32).fill(9)
	const envelope = {
		v: 1,
		keyId,
		iteration: 0,
		chainKey: Buffer.from(chainKey0).toString('base64'),
		signingPublicKey: Buffer.from(signing.pubKey).toString('base64')
	}
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		keyId,
		iteration: 0,
		chainKey: chainKey0,
		signingPublicKey: new Uint8Array(signing.pubKey),
		signingPrivateKey: new Uint8Array(signing.privKey),
		skippedMessageKeys: [],
		distributionMessage: enc.encode(JSON.stringify(envelope))
	})
	return { alice, bob, envelope }
}

test('item 75: a distribution carrying an unknown field is refused', async () => {
	const { bob, envelope } = await groupRig()
	const poisoned = enc.encode(JSON.stringify({ ...envelope, extra: 1 }))
	assert.equal(await codeOf(() => bob.processGroupDistribution(GROUP, B_ID, poisoned)), 'signal/invalid-distribution')
})

test('item 75: a distribution smuggling a signingPrivateKey field is refused', async () => {
	const { bob, envelope } = await groupRig()
	const poisoned = enc.encode(JSON.stringify({ ...envelope, signingPrivateKey: 'AAAA' }))
	assert.equal(await codeOf(() => bob.processGroupDistribution(GROUP, B_ID, poisoned)), 'signal/invalid-distribution')
})

test('item 75 control: the genuine distribution installs and decrypts', async () => {
	const { alice, bob, envelope } = await groupRig()
	await bob.processGroupDistribution(GROUP, B_ID, enc.encode(JSON.stringify(envelope)))
	const msg = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'b3 dist control' }).protoBytes)
	const plain = await bob.decryptFromGroup(GROUP, B_ID, msg)
	assert.ok(new TextDecoder().decode(plain).includes('b3 dist control'))
})
