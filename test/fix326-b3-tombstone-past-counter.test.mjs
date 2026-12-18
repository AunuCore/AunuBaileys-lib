// fix326-b3-tombstone-past-counter.test.mjs — batch 3.0.26
// B3 item 154 (HB-627 addendum 24): pruning a closed
// receiving chain flipped an impossible past-counter
// message from the closed-chain veto (invalid-ciphertext)
// into a decrypt-failed strike. A whole-chain tombstone now
// reproduces the veto for counters past its final counter.
// The tombstone here comes from a real provider prune.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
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
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const readVarint = (buf, offset) => {
	let value = 0n
	let shift = 0n
	let at = offset
	while (true) {
		const byte = buf[at]
		at += 1
		value |= BigInt(byte & 0x7f) << shift
		if ((byte & 0x80) === 0) break
		shift += 7n
	}
	return { value, next: at }
}

const writeVarint = (value) => {
	const bytes = []
	let remaining = BigInt(value)
	while (true) {
		const byte = Number(remaining & 0x7fn)
		remaining >>= 7n
		if (remaining === 0n) {
			bytes.push(byte)
			break
		}
		bytes.push(byte | 0x80)
	}
	return bytes
}

// Rebuild a ratchet body naming a chosen ephemeral key at a
// chosen counter (field 3 omitted: previousCounter 0).
const craftBody = (body, ephemeralBytes, counter) => {
	const end = body.length - 8
	let ciphertext
	let at = 1
	while (at < end) {
		const tag = readVarint(body, at)
		const field = Number(tag.value >> 3n)
		const wire = Number(tag.value & 7n)
		at = tag.next
		if (wire === 0) {
			at = readVarint(body, at).next
		} else if (wire === 2) {
			const length = readVarint(body, at)
			const size = Number(length.value)
			if (field === 4) ciphertext = body.subarray(length.next, length.next + size)
			at = length.next + size
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}
	assert.ok(ciphertext)
	const out = [body[0]]
	out.push(0x0a, ...writeVarint(ephemeralBytes.length), ...ephemeralBytes)
	out.push(0x10, ...writeVarint(counter))
	out.push(0x22, ...writeVarint(ciphertext.length), ...ciphertext)
	out.push(...body.subarray(end))
	return new Uint8Array(out)
}

test('item 154: a past-counter message on a pruned whole chain keeps the veto verdict', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bStore = new InMemorySignalStore()
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_PEER, enc.encode('m0'))
	await b.decryptFromPeer(A_PEER, m0.kind, m0.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'm1')

	// Grow the record past the 64-chain prune budget with
	// closed clone chains (counter 5, no material), oldest
	// first.
	const genuine = await bStore.loadSession(`${A_PEER}.0`)
	assert.ok(genuine)
	const record = JSON.parse(genuine)
	const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
	assert.ok(open)
	const clonePubs = []
	for (let i = 0; i < 65; i += 1) {
		const pub = engine.curve.generateKeyPair().pubKey
		clonePubs.push(new Uint8Array(pub))
		open._chains[Buffer.from(pub).toString('base64')] = {
			chainType: 2,
			chainKey: { counter: 5 },
			messageKeys: {}
		}
	}
	await bStore.saveSession(`${A_PEER}.0`, JSON.stringify(record))
	const oldestClone = clonePubs[0]
	const pastCounterBody = craftBody(m1.body, oldestClone, 6)

	// Before the prune, the closed-chain veto answers.
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', pastCounterBody)),
		'signal/invalid-ciphertext',
		'control: pre-prune verdict is the veto'
	)

	// A genuine decrypt saves the record; the prune drops
	// the oldest clone chains and leaves whole-chain
	// tombstones.
	const m2 = await a.encryptForPeer(B_PEER, enc.encode('m2'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m2.body)), 'm2')
	const tombstones = await bStore.loadSessionPruneTombstones(`${A_PEER}.0`)
	const tombstone = (tombstones ?? []).find((entry) => entry.chainId === Buffer.from(oldestClone).toString('base64'))
	assert.ok(tombstone !== undefined && tombstone.wholeChain && tombstone.evictedThrough === 5, 'a real prune tombstone exists')

	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', pastCounterBody)),
		'signal/invalid-ciphertext',
		'post-prune verdict is still the veto, not a strike'
	)
})
