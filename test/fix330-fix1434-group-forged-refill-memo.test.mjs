// fix330-fix1434 — HB-1090 addendum 3: a group member's
// validly signed envelope at iteration state+1000 with a
// garbage body paid the full 1001-step chain fill (2002 MACs)
// on every identical repeat — the failed state is never
// saved and the group path had no negative memo. The refill
// refusal is now memoised under a key binding the envelope
// bytes and the stored chain state (MACs counted through
// the engine's calculateMAC surface).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const require = createRequire(new URL('../dist/esm/', import.meta.url))
const libsignal = require('libsignal')

let macs = 0
const originalMac = libsignal.crypto.calculateMAC
libsignal.crypto.calculateMAC = (...args) => {
	macs += 1
	return originalMac(...args)
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const GROUP = '120363000000000000@g.us'
const S_ID = '6284002'
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

const attempt = async (receiver, body) => {
	macs = 0
	let code = 'ok'
	try {
		await receiver.decryptFromGroup(GROUP, S_ID, body)
	} catch (err) {
		code = codeOf(err)
	}
	return { code, macs }
}

test('HB-1090 add. 3: forged group refill is memoised', async () => {
	const senderStore = new InMemorySignalStore()
	const sender = new EngineSignalProvider(senderStore)
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const created = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, S_ID, created.distributionMessage)

	const first = await sender.encryptForGroup(GROUP, enc.encode('first'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, S_ID, first)), 'first')

	// Forge: iteration state+1000 (receiver state is at 1),
	// garbage ciphertext, validly signed with the sender's
	// own signing key (the group-member threat).
	const ownState = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	const header = Buffer.alloc(8)
	header.writeUInt32BE(created.keyId, 0)
	header.writeUInt32BE(1001, 4)
	const garbage = Buffer.alloc(48, 7)
	const signature = libsignal.curve.calculateSignature(Buffer.from(ownState.signingPrivateKey), Buffer.concat([header, garbage]))
	const forged = new TextEncoder().encode(
		JSON.stringify({
			v: 1,
			keyId: created.keyId,
			iteration: 1001,
			ciphertext: garbage.toString('base64'),
			signature: Buffer.from(signature).toString('base64')
		})
	)

	const firstTry = await attempt(receiver, forged)
	assert.equal(firstTry.code, 'signal/invalid-ciphertext')
	assert.ok(firstTry.macs >= 2000, `the first forged envelope pays the fill (macs=${firstTry.macs})`)

	const secondTry = await attempt(receiver, forged)
	assert.equal(secondTry.code, 'signal/invalid-ciphertext', 'the verdict is unchanged')
	assert.equal(secondTry.macs, 0, 'the identical repeat answers from the memo without re-filling')

	// A signature-broken envelope never reaches the fill
	// (control: the memo did not widen the verdict).
	const brokenSig = new TextEncoder().encode(
		JSON.stringify({
			v: 1,
			keyId: created.keyId,
			iteration: 1001,
			ciphertext: garbage.toString('base64'),
			signature: Buffer.alloc(64, 3).toString('base64')
		})
	)
	const broken = await attempt(receiver, brokenSig)
	assert.equal(broken.code, 'signal/invalid-ciphertext')
	assert.equal(broken.macs, 0)

	// Genuine traffic at iteration 1001 pays the fill once,
	// decrypts, and its replay answers replayed-message.
	// The envelope is crafted by stepping the sender's own
	// chain directly (the sender-side encrypt of 1001
	// messages is the same derivation, only slower).
	const senderState = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	let chainKey = Buffer.from(senderState.chainKey)
	let messageKey
	for (let at = senderState.iteration; at <= 1001; at += 1) {
		messageKey = libsignal.crypto.calculateMAC(chainKey, Buffer.from([0x01]))
		chainKey = libsignal.crypto.calculateMAC(chainKey, Buffer.from([0x02]))
	}
	const derived = libsignal.crypto.deriveSecrets(messageKey, Buffer.alloc(32), Buffer.from('WhisperMessageKeys'))
	const genuineCiphertext = libsignal.crypto.encrypt(derived[0], Buffer.from(enc.encode('g1001')), Buffer.from(derived[2].subarray(0, 16)))
	const genuineSignature = libsignal.curve.calculateSignature(
		Buffer.from(senderState.signingPrivateKey),
		Buffer.concat([header, Buffer.from(genuineCiphertext)])
	)
	const genuine = new TextEncoder().encode(
		JSON.stringify({
			v: 1,
			keyId: created.keyId,
			iteration: 1001,
			ciphertext: Buffer.from(genuineCiphertext).toString('base64'),
			signature: Buffer.from(genuineSignature).toString('base64')
		})
	)
	macs = 0
	const plain = await receiver.decryptFromGroup(GROUP, S_ID, genuine)
	assert.equal(dec.decode(plain), 'g1001', 'the genuine far-iteration message decrypts')
	assert.ok(macs >= 2000, `the genuine fill is paid once (macs=${macs})`)

	const replay = await attempt(receiver, genuine)
	assert.equal(replay.code, 'signal/replayed-message')
	assert.equal(replay.macs, 0)
})
