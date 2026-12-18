// fix327-c1-encrypt-info-domain.test.mjs — batch
// 3.0.27 C1 items 6 (HB-636 add.53, fix1072), 7
// (HB-636 add.54, fix1073) and 68 (HB-636 add.56,
// fix1134): the encrypt closed-only pre-check and
// peerSessionInfo drew their verdicts from a cheap
// subset of the load guard's domain. An all-closed
// corrupt record answered encrypt no-session (the
// caller rebuilds instead of purging the corruption),
// and peerSessionInfo reported a healthy INFO for
// records whose genuine decrypt answers
// corrupt-session. Both surfaces now answer to the
// load guard's full domain.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()
const ZERO32_B64 = Buffer.alloc(32).toString('base64')

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const infoOf = async (provider) => {
	const info = await provider.peerSessionInfo(A_PEER)
	return info === undefined ? 'undefined' : 'INFO'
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

const wrapStore = (base, overrides = {}) => new Proxy(base, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const openEntryOf = (record) => {
	const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
	assert.ok(open)
	return open
}

const currentChainOf = (record) => {
	const open = openEntryOf(record)
	const chain = open._chains[open.currentRatchet.lastRemoteEphemeralKey]
	assert.ok(chain)
	return chain
}

const smallOrderB64 = () => {
	const bytes = Buffer.alloc(33)
	bytes[0] = 0x05
	bytes[1] = 1
	return bytes.toString('base64')
}

const rig = async (mutate) => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bBase = new InMemorySignalStore()
	let planted
	const bStore = wrapStore(bBase, {
		loadSession: async (address) => (planted !== undefined ? planted : bBase.loadSession(address))
	})
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_PEER, enc.encode('m0'))
	await b.decryptFromPeer(A_PEER, m0.kind, m0.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('m3'))
	await a.encryptForPeer(B_PEER, enc.encode('m2-skip'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m3.body)), 'm3')
	const genuine = await bBase.loadSession(`${A_PEER}.0`)
	assert.ok(genuine)
	const record = JSON.parse(genuine)
	if (mutate !== undefined) {
		mutate(record)
		planted = JSON.stringify(record)
	}
	return { a, b, m1 }
}

const allClosed = (mutate) => (record) => {
	mutate(record)
	for (const entry of Object.values(record._sessions)) {
		entry.indexInfo.closed = 1700000000000
	}
}

const corruptFacets = {
	'zero rootKey': (record) => {
		openEntryOf(record).currentRatchet.rootKey = ZERO32_B64
	},
	'zero chain material': (record) => {
		currentChainOf(record).chainKey.key = ZERO32_B64
	},
	'more than 256 chains': (record) => {
		const open = openEntryOf(record)
		for (let index = 0; index < 260; index += 1) {
			const key = Buffer.alloc(33)
			key[0] = 0x05
			key[1] = (index % 250) + 2
			key[2] = Math.floor(index / 250) + 1
			key[32] = 7
			open._chains[key.toString('base64')] = {
				chainType: 2,
				chainKey: { counter: -1, key: Buffer.alloc(32, 9).toString('base64') },
				messageKeys: {}
			}
		}
	},
	'small-order remoteIdentityKey': (record) => {
		openEntryOf(record).indexInfo.remoteIdentityKey = smallOrderB64()
	},
	'previousCounter as a string': (record) => {
		openEntryOf(record).currentRatchet.previousCounter = 'x'
	},
	'baseKeyType 3': (record) => {
		openEntryOf(record).indexInfo.baseKeyType = 3
	},
	'skipped slot at the chain counter': (record) => {
		const chain = currentChainOf(record)
		chain.messageKeys[String(chain.chainKey.counter)] = Buffer.alloc(32, 4).toString('base64')
	},
	'current receiving chain removed': (record) => {
		const open = openEntryOf(record)
		delete open._chains[open.currentRatchet.lastRemoteEphemeralKey]
	},
	'ephemeral pair mismatch': (record) => {
		openEntryOf(record).currentRatchet.ephemeralKeyPair.privKey = Buffer.alloc(32, 11).toString('base64')
	},
	'chain counter as a string': (record) => {
		currentChainOf(record).chainKey.counter = '2'
	},
	'pending pre-key on a theirs entry': (record) => {
		const open = openEntryOf(record)
		open.indexInfo.baseKeyType = 2
		open.pendingPreKey = { baseKey: open.indexInfo.baseKey, signedKeyId: 1 }
	},
	'open entry without a sending chain': (record) => {
		const open = openEntryOf(record)
		delete open._chains[open.currentRatchet.ephemeralKeyPair.pubKey]
	}
}

test('items 6/7 control: a healthy record encrypts and reports INFO', async () => {
	const { b } = await rig()
	assert.equal(await infoOf(b), 'INFO')
	assert.equal(await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('x'))), 'NO-THROW')
})

test('item 6 control: a healthy all-closed record answers no-session and still decrypts', async () => {
	const { b, m1 } = await rig(allClosed(() => {}))
	assert.equal(await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('x'))), 'signal/no-session')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'm1')
	assert.equal(await infoOf(b), 'undefined')
})

for (const [name, mutate] of Object.entries(corruptFacets)) {
	test(`item 7/68: peerSessionInfo stays silent for ${name}`, async () => {
		const { b, m1 } = await rig(mutate)
		// Pre-fix: INFO for most facets while the genuine
		// decrypt answers corrupt-session.
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'signal/corrupt-session')
		assert.equal(await infoOf(b), 'undefined')
	})

	// Two facets bind the OPEN entry only in the load
	// guard (a closed entry legitimately holds no sending
	// chain and no current receiving chain), so an
	// all-closed record carrying them is a healthy
	// archive, not corruption: no-session stays correct.
	if (name !== 'current receiving chain removed' && name !== 'open entry without a sending chain') {
		test(`item 6/68: encrypt names corrupt-session for an all-closed record with ${name}`, async () => {
			const { b } = await rig(allClosed(mutate))
			// Pre-fix: signal/no-session for most facets.
			assert.equal(await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('x'))), 'signal/corrupt-session')
		})
	}
}
