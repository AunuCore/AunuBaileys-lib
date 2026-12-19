// fix332-fix1575 — batch 3.0.32 item 7 (HB-636 addendum 58,
// run-3071): the pkmsg mirror walk diverged from the engine
// decoder it mirrors. Facet 1: the kernel walker's stricter
// semantics refused bodies the engine decodes and decrypts
// — a field-0 tag ahead of the judged fields, a wire-3
// group field, and envelopes past 1024 fields —
// ack-dropping genuine messages a relay merely re-framed.
// The mirror walk now takes the engine's semantics
// (uint32-truncated tags, field 0 and groups skipped, the
// span itself as the work bound). Facet 2: the pin-bind
// suspension re-walked the envelope and lost the identity
// material on trimmed-fallback bodies, degrading a corrupt
// record's redelivery verdict from corrupt-session to
// replayed-message; the suspension now rides the mirror's
// own captured material. Fully offline; the engine decoder
// is the oracle for the re-framed bodies.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const require = createRequire(import.meta.url)
const libsignal = require('libsignal')
const proto = require('libsignal/src/WhisperTextProtocol.js')

const enc = new TextEncoder()
const dec = new TextDecoder()
const A_ID = '628111'
const B_ID = '628222'
const verdict = async (promise) => {
	try {
		const value = await promise
		return { ok: true, value }
	} catch (err) {
		return { ok: false, code: err && err.code ? err.code : 'none' }
	}
}
const concat = (...parts) => {
	const total = parts.reduce((sum, part) => sum + part.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}
	return out
}

const setupPair = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const own = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	const bundle = {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: own.signedPreKey.keyId,
			publicKey: own.signedPreKey.keyPair.publicKey,
			signature: own.signedPreKey.signature
		},
		oneTimePreKey: {
			keyId: own.preKeys[0].keyId,
			publicKey: own.preKeys[0].keyPair.publicKey
		}
	}
	await a.processPeerBundle(B_ID, bundle)
	const sent = await a.encryptForPeer(B_ID, enc.encode('hello-run3071'))
	return { a, b, storeA, storeB, body: sent.body, kind: sent.kind }
}

const FIELD0 = new Uint8Array([0x00, 0x2a])
const GROUP99 = new Uint8Array([0x9b, 0x06, 0x08, 0x00, 0x9c, 0x06])
const UNK100 = new Uint8Array([0xa0, 0x06, 0x00])
const repeat = (unit, count) => {
	const out = new Uint8Array(unit.length * count)
	for (let i = 0; i < count; i += 1) out.set(unit, i * unit.length)
	return out
}

const decryptVariant = async (transform) => {
	const pair = await setupPair()
	const body = transform(pair.body)
	const v = await verdict(pair.b.decryptFromPeer(A_ID, 'pkmsg', body))
	return { v, body }
}

const assertDecrypts = async (transform, label) => {
	const { v, body } = await decryptVariant(transform)
	assert.equal(v.ok, true, `${label} must decrypt, got ${v.code}`)
	assert.equal(dec.decode(v.value), 'hello-run3071')
	// Engine oracle: the decoder the mirror mirrors accepts
	// the same re-framed body.
	const decoded = proto.textsecure.PreKeyWhisperMessage.decode(body.subarray(1))
	assert.notEqual(decoded.message, undefined)
}

test('fix1575: a field-0 tag ahead of the envelope fields decrypts', async () => {
	await assertDecrypts((body) => concat(body.subarray(0, 1), FIELD0, body.subarray(1)), 'field0-head')
})

test('fix1575: a wire-3 group field ahead of the envelope fields decrypts', async () => {
	await assertDecrypts((body) => concat(body.subarray(0, 1), GROUP99, body.subarray(1)), 'group99-head')
})

test('fix1575: a wire-3 group field at the envelope tail decrypts', async () => {
	await assertDecrypts((body) => concat(body, GROUP99), 'group99-tail')
})

test('fix1575: an envelope past the kernel 1024-field cap decrypts', async () => {
	await assertDecrypts((body) => concat(body, repeat(UNK100, 1100)), 'fields1106-tail')
})

test('fix1575 control: the clean envelope decrypts', async () => {
	await assertDecrypts((body) => body, 'control-clean')
})

test('fix1575 control: a field-0 tail decrypts', async () => {
	await assertDecrypts((body) => concat(body, FIELD0), 'field0-tail')
})

test('fix1575 control: unknown fields and 1025 fields at the tail decrypt', async () => {
	await assertDecrypts((body) => concat(body, repeat(UNK100, 100)), 'unknown100-tail')
	await assertDecrypts((body) => concat(body, repeat(UNK100, 1019)), 'fields1025-tail')
})

test('fix1575 control: a duplicated judged field is still refused', async () => {
	// Field 6 (signed pre-key id) written twice: the engine's
	// last-wins reader cannot be mirrored safely, so the
	// mirror refuses duplicates exactly as before.
	const { v } = await decryptVariant((body) => concat(body, new Uint8Array([0x30, 0x01])))
	assert.equal(v.ok, false)
	assert.equal(v.code, 'signal/invalid-ciphertext')
})

const pinScenario = async (corrupt, tail) => {
	const pair = await setupPair()
	const first = await verdict(pair.b.decryptFromPeer(A_ID, 'pkmsg', pair.body))
	assert.equal(first.ok, true)
	const addresses = await pair.storeB.sessionAddresses()
	const address = addresses.find((entry) => entry.startsWith(A_ID))
	if (corrupt) {
		const recordText = await pair.storeB.loadSession(address)
		const parsed = JSON.parse(recordText)
		const entry = Object.values(parsed._sessions).find((candidate) => candidate.indexInfo.closed === -1)
		entry.indexInfo.remoteIdentityKey = Buffer.from(libsignal.curve.generateKeyPair().pubKey).toString('base64')
		const saved = await verdict(pair.storeB.saveSession(address, JSON.stringify(parsed)))
		assert.equal(saved.ok, true)
	}
	const body = tail ? concat(pair.body, FIELD0) : pair.body
	return verdict(pair.b.decryptFromPeer(A_ID, 'pkmsg', body))
}

test('fix1575: a corrupt record redelivered with a field-0 tail answers corrupt-session', async () => {
	const again = await pinScenario(true, true)
	assert.equal(again.ok, false)
	assert.equal(again.code, 'signal/corrupt-session')
})

test('fix1575 control: a corrupt record redelivered clean answers corrupt-session', async () => {
	const again = await pinScenario(true, false)
	assert.equal(again.ok, false)
	assert.equal(again.code, 'signal/corrupt-session')
})

test('fix1575 control: a healthy redelivery answers replayed-message', async () => {
	const again = await pinScenario(false, false)
	assert.equal(again.ok, false)
	assert.equal(again.code, 'signal/replayed-message')
})

test('fix1575 control: a healthy field-0-tail redelivery answers replayed-message', async () => {
	const again = await pinScenario(false, true)
	assert.equal(again.ok, false)
	assert.equal(again.code, 'signal/replayed-message')
})
