// fix326-b3-zero-skipped-slot.test.mjs — batch 3.0.26 B3
// item 145 (HB-974 addendum 66): an all-zero skipped
// message-key slot is a publicly derivable decryption key —
// a forged body with a publicly computable MAC decrypted as
// genuine. Zero slots are now refused at the session load
// guard, the save mirrors, the silence domain, and the
// sender-key state guards.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const B_ID = '628222.0'
const GROUP = '120363001@g.us'
const enc = new TextEncoder()
const dec = new TextDecoder()
const ZERO32_B64 = Buffer.alloc(32).toString('base64')

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError || (err && typeof err.code === 'string') ? err.code : `RAW:${String(err)}`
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

const wrapStore = (base, overrides = {}) => ({
	loadIdentity: () => base.loadIdentity(),
	saveIdentity: (id) => base.saveIdentity(id),
	loadRegistrationId: () => base.loadRegistrationId(),
	saveRegistrationId: (id) => base.saveRegistrationId(id),
	loadPreKey: (id) => base.loadPreKey(id),
	savePreKey: (r) => base.savePreKey(r),
	removePreKey: (id) => base.removePreKey(id),
	preKeyIds: () => base.preKeyIds(),
	loadSignedPreKey: (id) => base.loadSignedPreKey(id),
	saveSignedPreKey: (r) => base.saveSignedPreKey(r),
	signedPreKeyIds: () => base.signedPreKeyIds(),
	loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
	loadSession: (a) => base.loadSession(a),
	saveSession: (a, s) => base.saveSession(a, s),
	removeSession: (a) => base.removeSession(a),
	sessionAddresses: () => base.sessionAddresses(),
	loadPeerIdentity: (i) => base.loadPeerIdentity(i),
	savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
	removePeerIdentity: (i) => base.removePeerIdentity(i),
	peerIdentityIds: () => base.peerIdentityIds(),
	loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
	loadSenderKeyState: (k) => base.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
	loadGroupSenderKeyHolders: (g) => base.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => base.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => base.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => base.saveSessionPruneTombstones(a, t),
	...overrides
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

// Session at receiving counter 2 with slot 1 buffered.
const sessionRig = async () => {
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
	await a.encryptForPeer(B_PEER, enc.encode('m2'))
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('m3'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m3.body)), 'm3')
	const genuine = await bBase.loadSession(`${A_PEER}.0`)
	assert.ok(genuine)
	const zeroSlotRecord = () => {
		const record = JSON.parse(genuine)
		const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
		const chain = open._chains[open.currentRatchet.lastRemoteEphemeralKey]
		assert.ok(chain.messageKeys['1'] !== undefined, 'slot 1 is buffered')
		chain.messageKeys['1'] = ZERO32_B64
		return record
	}
	return {
		b,
		bBase,
		m1,
		m3,
		genuine,
		plantZeroSlot: () => {
			planted = JSON.stringify(zeroSlotRecord())
		},
		zeroSlotText: () => JSON.stringify(zeroSlotRecord())
	}
}

test('item 145: the save mirror refuses a session record with an all-zero slot', async () => {
	const { bBase, zeroSlotText } = await sessionRig()
	assert.equal(await codeOf(() => bBase.saveSession(`${A_PEER}.1`, zeroSlotText())), 'signal/invalid-record')
})

test('item 145: the load guard refuses a planted all-zero slot as corrupt-session', async () => {
	const { b, m1, plantZeroSlot } = await sessionRig()
	plantZeroSlot()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'signal/corrupt-session')
})

test('item 145: an all-zero slot silences the pre-check far-future', async () => {
	const { b, m3, plantZeroSlot } = await sessionRig()
	plantZeroSlot()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))), 'signal/corrupt-session')
})

test('item 145 control: the genuine slot still decrypts', async () => {
	const { b, m1 } = await sessionRig()
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'm1')
})

const groupRig = async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bobBase = new InMemorySignalStore()
	const signing = engine.curve.generateKeyPair()
	const keyId = 424242
	const chainKey0 = new Uint8Array(32).fill(9)
	const dist0 = enc.encode(
		JSON.stringify({
			v: 1,
			keyId,
			iteration: 0,
			chainKey: Buffer.from(chainKey0).toString('base64'),
			signingPublicKey: Buffer.from(signing.pubKey).toString('base64')
		})
	)
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		keyId,
		iteration: 0,
		chainKey: chainKey0,
		signingPublicKey: new Uint8Array(signing.pubKey),
		signingPrivateKey: new Uint8Array(signing.privKey),
		skippedMessageKeys: [],
		distributionMessage: dist0
	})
	return { alice, bobBase, signing, keyId, chainKey0, dist0 }
}

test('item 145: the sender-key save mirror refuses an all-zero skipped slot', async () => {
	const { bobBase, signing, keyId, chainKey0 } = await groupRig()
	const chainKey2 = new Uint8Array(
		engine.crypto.calculateMAC(
			Buffer.from(engine.crypto.calculateMAC(Buffer.from(chainKey0), Buffer.from([0x02]))),
			Buffer.from([0x02])
		)
	)
	assert.equal(
		await codeOf(() =>
			bobBase.saveSenderKeyState(`peer:${GROUP}:${B_ID}`, {
				keyId,
				iteration: 2,
				chainKey: chainKey2,
				signingPublicKey: new Uint8Array(signing.pubKey),
				skippedMessageKeys: [{ iteration: 0, messageKey: new Uint8Array(32) }]
			})
		),
		'signal/invalid-record'
	)
})

test('item 145: the group load guard refuses a planted all-zero slot', async () => {
	const { alice, bobBase, signing, keyId, chainKey0, dist0 } = await groupRig()
	const bobStore = wrapStore(bobBase, {
		loadSenderKeyState: async (stateKey) => {
			const loaded = await bobBase.loadSenderKeyState(stateKey)
			if (loaded === undefined) return undefined
			const chainKey2 = new Uint8Array(
				engine.crypto.calculateMAC(
					Buffer.from(engine.crypto.calculateMAC(Buffer.from(chainKey0), Buffer.from([0x02]))),
					Buffer.from([0x02])
				)
			)
			return {
				...loaded,
				iteration: 2,
				chainKey: chainKey2,
				signingPublicKey: new Uint8Array(signing.pubKey),
				skippedMessageKeys: [{ iteration: 0, messageKey: new Uint8Array(32) }]
			}
		}
	})
	const bob = new EngineSignalProvider(bobStore)
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	const msg = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'b3 zero slot' }).protoBytes)
	assert.equal(await codeOf(() => bob.decryptFromGroup(GROUP, B_ID, msg)), 'signal/corrupt-sender-key-state')
})
