// fix319-c-signal.test.mjs — 3.0.19 regression tests, signal engine
// cluster:
// - HB-1025 add. 1: skipped messageKeys in one receiving chain were
//   never pruned on save.
// - HB-1018 add. 23: C0/DEL control characters passed the signal
//   identifier guards (groupId, reusePeerId).
// - HB-982 add. 6: signal collections were iterated whole before
//   their caps (sender-key skipped keys, pre-key id enumeration).
// - HB-982 add. 7: exact-length base64 envelope fields were decoded
//   whole before the length check.
// - HB-1025 add. 2: session-record load had no session/chain count
//   caps (prune only ran on save).
// - HB-982 add. 16: oversized identifiers were scanned whole and
//   embedded verbatim into errors.
// - HB-1004 add. 66: a shadowed Uint8Array byteLength getter passed
//   exact-length validation with a far larger real array.
// Fully offline; in-memory stores only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'

const hasCode = (code) => (err) => err && err.code === code
const enc = new TextEncoder()

async function makePair() {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundleB = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundleB.signedPreKey.keyId,
			publicKey: bundleB.signedPreKey.keyPair.publicKey,
			signature: bundleB.signedPreKey.signature
		},
		oneTimePreKey: {
			keyId: bundleB.preKeys[0].keyId,
			publicKey: bundleB.preKeys[0].keyPair.publicKey
		}
	})
	return { a, b, storeA, storeB }
}

test('HB-1025 add. 1: skipped messageKeys in one receiving chain are pruned to the highest 200 on save', async () => {
	const { a, b, storeB } = await makePair()
	const first = await a.encryptForPeer('222', enc.encode('hello'))
	await b.decryptFromPeer('111', first.kind, first.body)
	// Simulate a sparse peer's accumulation: 500 skipped keys in the
	// receiving chain (load cap is 2000, so this record still loads).
	const record = JSON.parse(await storeB.loadSession('111.0'))
	const entry = Object.values(record._sessions)[0]
	const receiving = Object.values(entry._chains).find((chain) => chain.chainType === 2)
	assert.ok(receiving, 'receiving chain exists')
	// Batch 3.0.26 amendment (items 145/22, HB-974 add. 66):
	// an all-zero skipped slot is now refused at both the
	// save and load boundaries, so the accumulation is
	// planted at the load boundary (the fix325-coord15
	// pattern) with in-domain non-zero keys — the prune
	// substance (500 stored slots → highest 200 on the
	// provider's next save) is unchanged.
	const keyB64 = Buffer.alloc(32, 7).toString('base64')
	receiving.chainKey.counter = 500
	for (let counter = 0; counter < 500; counter++) receiving.messageKeys[String(counter)] = keyB64
	const planted = JSON.stringify(record)
	const wrappedB = Object.create(storeB)
	let plantedLive = true
	wrappedB.loadSession = async (address) => (plantedLive && address === '111.0' ? planted : storeB.loadSession(address))
	wrappedB.saveSession = async (address, text) => {
		plantedLive = false
		return storeB.saveSession(address, text)
	}
	const bPlanted = new EngineSignalProvider(wrappedB)
	// Any save through the provider prunes.
	await bPlanted.encryptForPeer('111', enc.encode('reply'))
	const after = JSON.parse(await storeB.loadSession('111.0'))
	const afterEntry = Object.values(after._sessions)[0]
	const afterReceiving = Object.values(afterEntry._chains).find((chain) => chain.chainType === 2)
	const counters = Object.keys(afterReceiving.messageKeys).map(Number)
	assert.equal(counters.length, 200)
	assert.ok(counters.includes(499), 'highest counter retained')
	assert.ok(!counters.includes(0), 'oldest counter pruned')
})

test('HB-1018 add. 23: C0/DEL control characters are refused in groupId and reusePeerId', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(provider.createGroupSession('grp\x00x@g.us'), hasCode('signal/invalid-group-id'))
	await assert.rejects(provider.createGroupSession('grp\x01\x1f\x7fx@g.us'), hasCode('signal/invalid-group-id'))
	await assert.rejects(
		provider.ownPreKeyBundle({ oneTimeCount: 0, reusePeerId: 'peer\x00\x01' }),
		hasCode('signal/invalid-argument')
	)
	// Controls: a normal group id and reusePeerId still work.
	const session = await provider.createGroupSession('120363000000000001@g.us')
	assert.ok(session.distributionMessage.length > 0)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0, reusePeerId: '628111' })
	assert.ok(bundle.signedPreKey.keyId >= 1)
})

test('HB-982 add. 6: sender-key skipped-key iteration and pre-key enumeration stop at their caps', async () => {
	// Array whose length claims 1 while its iterator yields 100_000.
	let yields = 0
	const lying = new Proxy([], {
		get(target, prop, receiver) {
			if (prop === 'length') return 1
			if (prop === Symbol.iterator) {
				return function* () {
					for (let i = 0; i < 100_000; i++) {
						yields += 1
						yield { iteration: i, messageKey: new Uint8Array(32) }
					}
				}
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	const pub = new Uint8Array(33)
	pub[0] = 0x05
	class SkippedStore extends InMemorySignalStore {
		async loadSenderKeyState() {
			return { keyId: 7, iteration: 200_000, chainKey: new Uint8Array(32), signingPublicKey: pub, skippedMessageKeys: lying }
		}
	}
	const provider = new EngineSignalProvider(new SkippedStore())
	const envelope = enc.encode(
		JSON.stringify({
			v: 1,
			// HB-695 add. 9 (batch 3.0.24): the envelope must name the
			// loaded chain (7) for the skipped-key cap guard to run; a
			// foreign chain id takes the no-state fallback verdict.
			keyId: 7,
			iteration: 0,
			ciphertext: Buffer.alloc(16).toString('base64'),
			signature: Buffer.alloc(64).toString('base64')
		})
	)
	await assert.rejects(provider.decryptFromGroup('g', '123.1', envelope), hasCode('signal/corrupt-sender-key-state'))
	assert.ok(yields <= 201, `iterator stopped at cap, yields=${yields}`)

	class IdStore extends InMemorySignalStore {
		async preKeyIds() {
			return Array.from({ length: 10_001 }, (_, i) => i + 1)
		}
	}
	const idProvider = new EngineSignalProvider(new IdStore())
	await assert.rejects(idProvider.ownPreKeyBundle({ oneTimeCount: 1 }), hasCode('signal/corrupt-pre-key'))
})

test('HB-982 add. 7: oversized exact-length base64 fields are refused before decode', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const pub = new Uint8Array(33)
	pub[0] = 0x05
	const signing = Buffer.from(pub).toString('base64')
	const bigDist = enc.encode(
		JSON.stringify({ v: 1, keyId: 1, iteration: 0, chainKey: 'A'.repeat(100_000), signingPublicKey: signing })
	)
	await assert.rejects(provider.processGroupDistribution('g', '123.1', bigDist), (err) => {
		assert.equal(err.code, 'signal/invalid-distribution')
		assert.match(err.message, /exceeds the (maximum encoded length|envelope size cap)/)
		return true
	})
	const bigSig = enc.encode(
		JSON.stringify({
			v: 1,
			keyId: 1,
			iteration: 0,
			ciphertext: Buffer.alloc(16).toString('base64'),
			signature: 'A'.repeat(100_000)
		})
	)
	await assert.rejects(provider.decryptFromGroup('g', '123.1', bigSig), (err) => {
		assert.equal(err.code, 'signal/invalid-ciphertext')
		assert.match(err.message, /exceeds the (maximum encoded length|envelope size cap)/)
		return true
	})
	// Control: a correctly-sized signature reaches the no-state check.
	const okSig = enc.encode(
		JSON.stringify({
			v: 1,
			keyId: 1,
			iteration: 0,
			ciphertext: Buffer.alloc(16).toString('base64'),
			signature: Buffer.alloc(64).toString('base64')
		})
	)
	await assert.rejects(provider.decryptFromGroup('g', '123.1', okSig), hasCode('signal/no-sender-key'))
})

test('HB-1025 add. 2: a session record with thousands of chains is refused at load', async () => {
	const { a, storeA } = await makePair()
	await a.encryptForPeer('222', enc.encode('hello'))
	const record = JSON.parse(await storeA.loadSession('222.0'))
	const entry = Object.values(record._sessions)[0]
	for (let i = 0; i < 5_000; i++) {
		const key = Buffer.alloc(33)
		key[0] = 0x05
		key.writeUInt32BE(i + 1, 29)
		entry._chains[key.toString('base64')] = { chainType: 2, chainKey: { counter: -1 }, messageKeys: {} }
	}
	// The save guard (HB-625 addendum 19) refuses this record at save
	// now, so the load-side refusal is exercised through a load
	// override on a provider constructed over it (HB-975 addendum 53
	// pins slots at construction).
	const mutated = JSON.stringify(record)
	const wrapped = Object.create(storeA)
	wrapped.loadSession = async () => mutated
	const a2 = new EngineSignalProvider(wrapped)
	await assert.rejects(a2.encryptForPeer('222', enc.encode('again')), hasCode('signal/corrupt-session'))
})

test('HB-982 add. 16: oversized identifiers are capped before scanning and truncated in errors', async () => {
	assert.throws(
		() => parsePeerId('a'.repeat(1_000_000)),
		(err) => {
			assert.equal(err.code, 'signal/invalid-peer-id')
			assert.ok(err.message.length < 300, `message truncated, len=${err.message.length}`)
			assert.ok(String(err.context.peerId).length <= 129, 'context truncated')
			return true
		}
	)
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(provider.createGroupSession('a'.repeat(1_000_000)), (err) => {
		assert.equal(err.code, 'signal/invalid-group-id')
		assert.ok(String(err.context.groupId).length <= 129, 'context truncated')
		return true
	})
	// Control: a short invalid id is still echoed verbatim.
	assert.throws(
		() => parsePeerId('bad id'),
		(err) => err.code === 'signal/invalid-peer-id' && err.context.peerId === 'bad id'
	)
	assert.equal(parsePeerId('628123.2').address, '628123.2')
})

test('HB-1004 add. 66: a shadowed byteLength getter does not pass exact-length validation', async () => {
	// signingPublicKey really 50_000 bytes, claiming 33 via an
	// own-property getter; the store hands it back verbatim on load.
	const shadowed = new Uint8Array(50_000)
	shadowed[0] = 0x05
	Object.defineProperty(shadowed, 'byteLength', { get: () => 33 })
	class ShadowStore extends InMemorySignalStore {
		async loadSenderKeyState() {
			return {
				keyId: 1,
				iteration: 0,
				// Batch 3.0.25 amendment (HB-974 add. 57): an
				// all-zero chainKey is now refused as malformed
				// before the length guard this test exercises.
				chainKey: new Uint8Array(32).fill(1),
				signingPublicKey: shadowed,
				skippedMessageKeys: []
			}
		}
	}
	const provider = new EngineSignalProvider(new ShadowStore())
	const envelope = enc.encode(
		JSON.stringify({
			v: 1,
			keyId: 1,
			iteration: 0,
			ciphertext: Buffer.alloc(16).toString('base64'),
			signature: Buffer.alloc(64).toString('base64')
		})
	)
	await assert.rejects(provider.decryptFromGroup('g', '123.1', envelope), hasCode('signal/corrupt-sender-key-state'))
	// Control: a genuine 33-byte signing key passes the shape guard
	// and fails later at signature verification instead.
	const genuine = (await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()).publicKey
	class GenuineStore extends InMemorySignalStore {
		async loadSenderKeyState() {
			return { keyId: 1, iteration: 0, chainKey: new Uint8Array(32).fill(1), signingPublicKey: genuine, skippedMessageKeys: [] }
		}
	}
	const control = new EngineSignalProvider(new GenuineStore())
	await assert.rejects(control.decryptFromGroup('g', '123.1', envelope), (err) => err.code !== 'signal/corrupt-sender-key-state')
})
