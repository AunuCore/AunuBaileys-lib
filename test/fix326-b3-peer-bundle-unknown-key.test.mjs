// fix326-b3-peer-bundle-unknown-key.test.mjs — batch
// 3.0.26 B3 item 76 (HB-729 addendum 35): validateBundle
// ignored unknown keys — a typo'd oneTimePrekey silently
// downgraded the session to SPK-only. The bundle and its
// sub-objects now carry closed key sets.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()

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

// The pkmsg field 1 (one-time pre-key id) of an outgoing
// pre-key message, or 0 when absent.
const pkmsgField1 = (body) => {
	let at = 1
	const readVarint = () => {
		let value = 0n
		let shift = 0n
		while (true) {
			const byte = body[at]
			at += 1
			value |= BigInt(byte & 0x7f) << shift
			if ((byte & 0x80) === 0) return value
			shift += 7n
		}
	}
	while (at < body.length) {
		const tag = readVarint()
		const field = Number(tag >> 3n)
		const wire = Number(tag & 7n)
		if (wire === 0) {
			const value = readVarint()
			if (field === 1) return Number(value)
		} else if (wire === 2) {
			const length = Number(readVarint())
			at += length
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}
	return 0
}

test('item 76: a typo oneTimePrekey is refused instead of downgrading to SPK-only', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(b)
	const typo = { ...bundle, oneTimePrekey: bundle.oneTimePreKey }
	delete typo.oneTimePreKey
	assert.equal(await codeOf(() => a.processPeerBundle(B_PEER, typo)), 'signal/invalid-bundle')
})

test('item 76: unknown keys on the signed and one-time sub-objects are refused', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(b)
	assert.equal(
		await codeOf(() => a.processPeerBundle(B_PEER, { ...bundle, signedPreKey: { ...bundle.signedPreKey, extra: 1 } })),
		'signal/invalid-bundle'
	)
	assert.equal(
		await codeOf(() => a.processPeerBundle(B_PEER, { ...bundle, oneTimePreKey: { ...bundle.oneTimePreKey, extra: 1 } })),
		'signal/invalid-bundle'
	)
})

test('item 76 control: the genuine bundle builds a session that consumes the one-time key', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(b)
	await a.processPeerBundle(B_PEER, bundle)
	const sent = await a.encryptForPeer(B_PEER, enc.encode('b3 bundle control'))
	assert.equal(sent.kind, 'pkmsg')
	assert.equal(pkmsgField1(sent.body), bundle.oneTimePreKey.keyId, 'the one-time key rides the pkmsg')
	const plain = await b.decryptFromPeer(A_PEER, sent.kind, sent.body)
	assert.equal(new TextDecoder().decode(plain), 'b3 bundle control')
})
