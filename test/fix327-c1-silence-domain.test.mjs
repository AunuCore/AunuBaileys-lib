// fix327-c1-silence-domain.test.mjs — batch 3.0.27 C1
// items 1 (HB-636 add.52, fix1067) and 45 (HB-636
// add.55, fix1111): the decrypt pre-check silence domain
// must mirror the load guard's domain in both
// directions. A record the load guard refuses as
// corrupt-session must never draw the pre-check's
// invalid-ciphertext (ack-drop) verdict; a record the
// load guard accepts (non-canonical base64 spelling on
// a non-lookup field, which deserialize decodes
// leniently) must keep the pre-check's verdicts instead
// of falling through to a strike-class decrypt-failed.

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

const craftFarBody = (body, counter) => {
	const end = body.length - 8
	let ephemeral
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
			const bytes = body.subarray(length.next, length.next + size)
			if (field === 1) ephemeral = bytes
			if (field === 4) ciphertext = bytes
			at = length.next + size
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}
	assert.ok(ephemeral && ciphertext)
	const out = [body[0]]
	out.push(0x0a, ...writeVarint(ephemeral.length), ...ephemeral)
	out.push(0x10, ...writeVarint(counter))
	out.push(0x22, ...writeVarint(ciphertext.length), ...ciphertext)
	out.push(...body.subarray(end))
	return new Uint8Array(out)
}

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
	return { a, b, m1, m3 }
}

const closedClone = (mutateClone) => (record) => {
	const open = openEntryOf(record)
	const clone = JSON.parse(JSON.stringify(open))
	clone.indexInfo.closed = 1700000000000
	const altKey = Object.keys(open._chains).find((key) => key !== open.indexInfo.baseKey)
	assert.ok(altKey)
	clone.indexInfo.baseKey = altKey
	mutateClone(clone)
	record._sessions[altKey] = clone
}

test('item 1 control: a healthy record still answers invalid-ciphertext far-future', async () => {
	const { b, m3 } = await rig()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))), 'signal/invalid-ciphertext')
})

const corruptFacets = {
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
	'open entry without a sending chain': (record) => {
		const open = openEntryOf(record)
		delete open._chains[open.currentRatchet.ephemeralKeyPair.pubKey]
	},
	'zero chain material on a closed entry': closedClone((clone) => {
		clone._chains[clone.currentRatchet.lastRemoteEphemeralKey].chainKey.key = ZERO32_B64
	}),
	'small-order remoteIdentityKey on a closed entry': closedClone((clone) => {
		clone.indexInfo.remoteIdentityKey = smallOrderB64()
	}),
	'registrationId 0 on a closed entry': closedClone((clone) => {
		clone.registrationId = 0
	})
}

for (const [name, mutate] of Object.entries(corruptFacets)) {
	test(`item 1: ${name} silences the pre-check (load guard answers)`, async () => {
		const { b, m1, m3 } = await rig(mutate)
		assert.equal(
			await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
			'signal/corrupt-session',
			'far-future takes the load guard verdict, not the ack-drop'
		)
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'signal/corrupt-session')
	})
}

const nonCanonicalFacets = {
	'rootKey with surplus padding': (record) => {
		const open = openEntryOf(record)
		open.currentRatchet.rootKey = `${open.currentRatchet.rootKey}=`
	},
	'chain material with surplus padding': (record) => {
		const chain = currentChainOf(record)
		chain.chainKey.key = `${chain.chainKey.key.replace(/=+$/, '')}==`
	},
	'remoteIdentityKey with surplus padding': (record) => {
		const open = openEntryOf(record)
		open.indexInfo.remoteIdentityKey = `${open.indexInfo.remoteIdentityKey}=`
	},
	'ephemeral pubKey with surplus padding': (record) => {
		const open = openEntryOf(record)
		open.currentRatchet.ephemeralKeyPair.pubKey = `${open.currentRatchet.ephemeralKeyPair.pubKey}=`
	},
	'lastRemoteEphemeralKey with surplus padding': (record) => {
		const open = openEntryOf(record)
		open.currentRatchet.lastRemoteEphemeralKey = `${open.currentRatchet.lastRemoteEphemeralKey}=`
	},
	'indexInfo baseKey with surplus padding': (record) => {
		const open = openEntryOf(record)
		open.indexInfo.baseKey = `${open.indexInfo.baseKey}=`
	}
}

for (const [name, mutate] of Object.entries(nonCanonicalFacets)) {
	test(`item 45: ${name} keeps the pre-check verdicts`, async () => {
		const { b, m1, m3 } = await rig(mutate)
		// The load guard accepts the record (deserialize
		// decodes the spelling leniently), so the genuine
		// message still decrypts...
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'm1')
		// ...and the far-future message keeps the
		// pre-check's validation verdict instead of a
		// strike-class decrypt-failed from the engine.
		// Pre-fix: signal/decrypt-failed.
		assert.equal(
			await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
			'signal/invalid-ciphertext'
		)
	})
}
