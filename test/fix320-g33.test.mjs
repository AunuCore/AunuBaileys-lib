// fix320-g33.test.mjs — batch 3.0.20 group G33 (run-2738, focus signal)
// regressions: encrypt failures burning ratchet counters past the
// peer's 2000-message window, SPK-only pkmsg undecryptable with the
// bundled store, signed pre-key rotation minting over a live id on
// a stale current read, the pin-binding suspension leaking across
// peers, a skipped-key slot at the chain counter resurrecting a
// consumed message key, revoked proxies escaping as raw TypeErrors,
// and describe() echoing host error text without a cap. Fully
// offline against in-memory stores and proxy-wrapped stores.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const text = (value) => new TextEncoder().encode(value)
const untext = (bytes) => new TextDecoder().decode(bytes)
const hasCode = (code) => (err) => err instanceof SignalError && err.code === `signal/${code}`

const peerBundleOf = async (provider, oneTimeCount = 1) => {
	const own = await provider.ownPreKeyBundle({ oneTimeCount })
	const bundle = {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: own.signedPreKey.keyId,
			publicKey: own.signedPreKey.keyPair.publicKey,
			signature: own.signedPreKey.signature
		}
	}
	if (own.preKeys[0]) {
		bundle.oneTimePreKey = { keyId: own.preKeys[0].keyId, publicKey: own.preKeys[0].keyPair.publicKey }
	}
	return bundle
}

// Minimal protobuf field walker (varint + length-delimited) for
// reading the ratchet counter out of an engine ciphertext body.
const walk = (buf) => {
	const fields = []
	let i = 0
	const varint = () => {
		let v = 0n
		let shift = 0n
		while (i < buf.length) {
			const b = buf[i++]
			v |= BigInt(b & 0x7f) << shift
			shift += 7n
			if (!(b & 0x80)) return v
		}
		return v
	}
	while (i < buf.length) {
		const tag = Number(varint())
		const field = tag >> 3
		const wire = tag & 7
		if (wire === 0) fields.push({ field, varint: varint() })
		else if (wire === 2) {
			const len = Number(varint())
			fields.push({ field, bytes: buf.subarray(i, i + len) })
			i += len
		} else break
	}
	return fields
}
const counterOf = (kind, body) => {
	if (kind === 'msg') {
		const f = walk(body.subarray(1, body.length - 8))
		return Number(f.find((x) => x.field === 2)?.varint ?? -1n)
	}
	const outer = walk(body.subarray(1))
	const inner = outer.find((x) => x.field === 4)?.bytes
	if (!inner) return -1
	const f = walk(inner.subarray(1, inner.length - 8))
	return Number(f.find((x) => x.field === 2)?.varint ?? -1n)
}

const wrapStore = (inner, overrides) =>
	new Proxy(inner, {
		get(t, prop, recv) {
			if (Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop](t)
			const v = Reflect.get(t, prop, recv)
			return typeof v === 'function' ? v.bind(t) : v
		}
	})

// ---- HB-660 addendum 8: failed encrypts must not burn ratchet counters ----

test('HB-660 addendum 8 (fix320-encrypt-pin-failure-counter-burn): 2005 pin-commit failures leave the counter at 0 and the peer still decrypts', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const inner = new InMemorySignalStore()
	const state = { pinFails: false }
	const store = wrapStore(inner, {
		savePeerIdentity: (t) => async (id, key) => {
			if (state.pinFails) throw new Error('pin slot down')
			return t.savePeerIdentity(id, key)
		}
	})
	const bob = new EngineSignalProvider(store)
	// First contact arrives as a pkmsg: the decrypt wins the
	// plaintext and stages alice's pin, whose commit then fails.
	await alice.processPeerBundle('bob', await peerBundleOf(bob))
	const first = await alice.encryptForPeer('bob', text('seed'))
	state.pinFails = true
	assert.equal(untext(await bob.decryptFromPeer('alice', first.kind, first.body)), 'seed')
	// Every encrypt now advances the ratchet in the engine and
	// then fails the pin commit. None may keep its advance.
	let failed = 0
	for (let i = 0; i < 2005; i += 1) {
		try {
			await bob.encryptForPeer('alice', text('x'))
		} catch (err) {
			// The pin-commit failure surfaces as the store
			// verdict (signal/store-failed).
			if (err instanceof SignalError && err.code === 'signal/store-failed') failed += 1
		}
	}
	assert.equal(failed, 2005)
	state.pinFails = false
	const delivered = await bob.encryptForPeer('alice', text('hello'))
	assert.equal(counterOf(delivered.kind, delivered.body), 0, 'first delivered message must carry counter 0')
	assert.equal(untext(await alice.decryptFromPeer('bob', delivered.kind, delivered.body)), 'hello')
})

test('HB-660 addendum 8 (fix320-encrypt-pin-failure-counter-burn): a bundle whose pin commit fails leaves no stored session behind', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await peerBundleOf(alice)
	const inner = new InMemorySignalStore()
	const state = { pinFails: true }
	const store = wrapStore(inner, {
		savePeerIdentity: (t) => async (id, key) => {
			if (state.pinFails) throw new Error('pin slot down')
			return t.savePeerIdentity(id, key)
		}
	})
	const bob = new EngineSignalProvider(store)
	// The pin-commit failure surfaces as the store verdict.
	await assert.rejects(() => bob.processPeerBundle('alice', bundle), hasCode('store-failed'))
	assert.equal(await inner.loadSession('alice.1'), undefined, 'a failed init commits no session')
	state.pinFails = false
	await bob.processPeerBundle('alice', bundle)
	const delivered = await bob.encryptForPeer('alice', text('hi'))
	assert.equal(counterOf(delivered.kind, delivered.body), 0)
	assert.equal(untext(await alice.decryptFromPeer('bob', delivered.kind, delivered.body)), 'hi')
})

// ---- HB-1015 addendum 19: loadPreKey(0) is the no-OTPK sentinel ----

test('HB-1015 addendum 19 (fix320-spk-only-pkmsg-loadprekey-zero): an SPK-only pkmsg decrypts with the bundled store', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await peerBundleOf(alice, 0)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await bob.processPeerBundle('alice', bundle)
	const enc = await bob.encryptForPeer('alice', text('hi'))
	assert.equal(enc.kind, 'pkmsg')
	assert.equal(untext(await alice.decryptFromPeer('bob', enc.kind, enc.body)), 'hi')
	const enc2 = await bob.encryptForPeer('alice', text('again'))
	assert.equal(untext(await alice.decryptFromPeer('bob', enc2.kind, enc2.body)), 'again')
})

test('HB-1015 addendum 19 (fix320-spk-only-pkmsg-loadprekey-zero): the store answers undefined for 0 and still refuses bogus ids', async () => {
	const store = new InMemorySignalStore()
	assert.equal(await store.loadPreKey(0), undefined)
	await store.removePreKey(0)
	await assert.rejects(() => store.loadPreKey(-1), hasCode('invalid-record'))
	await assert.rejects(() => store.loadPreKey(0x80000000), hasCode('invalid-record'))
	await assert.rejects(() => store.removePreKey(-1), hasCode('invalid-record'))
})

test('HB-1015 addendum 19 (fix320-spk-only-pkmsg-loadprekey-zero): a host store refusing 0 cannot strand the decrypt', async () => {
	const inner = new InMemorySignalStore()
	const store = wrapStore(inner, {
		loadPreKey: (t) => async (id) => {
			if (id === 0) throw new Error('host store refuses 0')
			return t.loadPreKey(id)
		},
		removePreKey: (t) => async (id) => {
			if (id === 0) throw new Error('host store refuses 0')
			return t.removePreKey(id)
		}
	})
	const alice = new EngineSignalProvider(store)
	const bundle = await peerBundleOf(alice, 0)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await bob.processPeerBundle('alice', bundle)
	const enc = await bob.encryptForPeer('alice', text('hi'))
	assert.equal(untext(await alice.decryptFromPeer('bob', enc.kind, enc.body)), 'hi')
})

// ---- HB-966 addendum 2: rotation mints above the stored maximum ----

test('HB-966 addendum 2 (fix320-spk-rotate-stale-current): rotation over a stale current read mints a fresh id and the old SPK still decrypts', async () => {
	const inner = new InMemorySignalStore()
	const alice = new EngineSignalProvider(inner)
	await alice.generateSignedPreKey(2)
	const otpks = await alice.generatePreKeys(7, 1)
	const spk2Before = await inner.loadSignedPreKey(2)
	const spk1 = await inner.loadSignedPreKey(1)
	const lying = wrapStore(inner, {
		loadSignedPreKey: (t) => async (id) => (id === undefined ? spk1 : t.loadSignedPreKey(id))
	})
	const aliceLying = new EngineSignalProvider(lying)
	const bundleOld = {
		registrationId: await alice.registrationId(),
		identityKey: (await alice.identityKeyPair()).publicKey,
		signedPreKey: { keyId: 2, publicKey: spk2Before.keyPair.publicKey, signature: spk2Before.signature },
		oneTimePreKey: { keyId: otpks[0].keyId, publicKey: otpks[0].keyPair.publicKey }
	}
	const rotated = await aliceLying.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(rotated.signedPreKey.keyId, 3, 'rotation must mint above the highest stored id')
	assert.equal(rotated.signedPreKeyChanged, true)
	const spk2After = await inner.loadSignedPreKey(2)
	assert.deepEqual(
		Buffer.from(spk2After.keyPair.publicKey),
		Buffer.from(spk2Before.keyPair.publicKey),
		'the live SPK 2 record must not be overwritten'
	)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await bob.processPeerBundle('alice', bundleOld)
	const enc = await bob.encryptForPeer('alice', text('hi'))
	assert.equal(untext(await alice.decryptFromPeer('bob', enc.kind, enc.body)), 'hi')
})

// ---- HB-636 addendum 29: pin-binding suspension is per-peer ----

test('HB-636 addendum 29 (fix320-pin-bind-suspension-peer-scope): a concurrent pkmsg suspension for one peer keeps another peer pin-bound', async () => {
	const inner = new InMemorySignalStore()
	const state = { delayDave: false }
	const store = wrapStore(inner, {
		loadSession: (t) => async (id) => {
			if (state.delayDave && id === 'dave.1') await new Promise((r) => setTimeout(r, 600))
			return t.loadSession(id)
		}
	})
	const bob = new EngineSignalProvider(store)
	const carol = new EngineSignalProvider(new InMemorySignalStore())
	await bob.processPeerBundle('carol', await peerBundleOf(carol))
	const stranger = new EngineSignalProvider(new InMemorySignalStore())
	await inner.savePeerIdentity('carol.1', (await stranger.identityKeyPair()).publicKey)
	await assert.rejects(() => bob.encryptForPeer('carol', text('hi')), hasCode('corrupt-session'))
	const dave = new EngineSignalProvider(new InMemorySignalStore())
	await dave.processPeerBundle('bob', await peerBundleOf(bob))
	const davePk = await dave.encryptForPeer('bob', text('hello dave'))
	state.delayDave = true
	const daveDecrypt = bob.decryptFromPeer('dave', davePk.kind, davePk.body)
	// Dave's snapshot load (600ms) runs first; the suspended
	// decrypt load (another 600ms) is the window carol must
	// still be pin-bound in.
	await new Promise((r) => setTimeout(r, 800))
	await assert.rejects(
		() => bob.encryptForPeer('carol', text('hi')),
		hasCode('corrupt-session'),
		'carol keeps her pin binding during dave suspension'
	)
	assert.equal(untext(await daveDecrypt), 'hello dave', 'the pkmsg recovery itself still completes')
	state.delayDave = false
	await assert.rejects(() => bob.encryptForPeer('carol', text('hi')), hasCode('corrupt-session'))
})

// ---- HB-636 addendum 30: skipped slot at the chain counter is corrupt ----

test('HB-636 addendum 30 (fix320-skipped-slot-counter-invariant): a slot at the chain counter is refused at load instead of replaying', async () => {
	const setup = async () => {
		const aliceStore = new InMemorySignalStore()
		const alice = new EngineSignalProvider(aliceStore)
		const bob = new EngineSignalProvider(new InMemorySignalStore())
		await bob.processPeerBundle('alice', await peerBundleOf(alice))
		const m0 = await bob.encryptForPeer('alice', text('m0'))
		const m1 = await bob.encryptForPeer('alice', text('m1'))
		return { alice, aliceStore, m0, m1 }
	}
	const craft = async (aliceStore, withSlot) => {
		const rec = JSON.parse(await aliceStore.loadSession('bob.1'))
		for (const entry of Object.values(rec._sessions)) {
			for (const chain of Object.values(entry._chains)) {
				if (chain.chainType !== 2) continue
				const ck1 = Buffer.from(chain.chainKey.key, 'base64')
				const mk1 = createHmac('sha256', ck1).update(Buffer.from([1])).digest()
				const ck2 = createHmac('sha256', ck1).update(Buffer.from([2])).digest()
				chain.chainKey.counter = 1
				chain.chainKey.key = ck2.toString('base64')
				chain.messageKeys = withSlot ? { 1: mk1.toString('base64') } : {}
			}
		}
		// HB-636 add. 33 (batch 3.0.23): the save guard mirrors
		// the load guard, so the slot-at-counter record is
		// injected at load — the shape a torn write leaves.
		const crafted = JSON.stringify(rec)
		aliceStore.loadSession = async () => crafted
	}
	// Genuine replay control.
	{
		const { alice, m0, m1 } = await setup()
		await alice.decryptFromPeer('bob', m0.kind, m0.body)
		assert.equal(untext(await alice.decryptFromPeer('bob', m1.kind, m1.body)), 'm1')
		await assert.rejects(() => alice.decryptFromPeer('bob', m1.kind, m1.body), hasCode('replayed-message'))
	}
	// Crafted record without the slot: replay refused as replay.
	{
		const { alice, aliceStore, m0, m1 } = await setup()
		await alice.decryptFromPeer('bob', m0.kind, m0.body)
		await craft(aliceStore, false)
		await assert.rejects(() => alice.decryptFromPeer('bob', m1.kind, m1.body), hasCode('replayed-message'))
	}
	// Crafted record with slot == counter holding the consumed
	// key: the load guard refuses the record as corrupt.
	{
		const { alice, aliceStore, m0, m1 } = await setup()
		await alice.decryptFromPeer('bob', m0.kind, m0.body)
		await craft(aliceStore, true)
		await assert.rejects(() => alice.decryptFromPeer('bob', m1.kind, m1.body), hasCode('corrupt-session'))
	}
})

// ---- HB-1004 addendum 165: revoked proxies stay structured ----

test('HB-1004 addendum 165 (fix320-revoked-proxy-signal-boundary): a revoked-proxy chainKey is a structured sender-key verdict', async () => {
	const inner = new InMemorySignalStore()
	const maker = new EngineSignalProvider(inner)
	await maker.createGroupSession('gG')
	const good = await inner.loadSenderKeyState('own:gG')
	const revoked = Proxy.revocable(new Uint8Array(32), {})
	revoked.revoke()
	const store = wrapStore(inner, {
		loadSenderKeyState: (t) => async (k) => (k === 'own:gG' ? { ...good, chainKey: revoked.proxy } : t.loadSenderKeyState(k))
	})
	await assert.rejects(
		() => new EngineSignalProvider(store).encryptForGroup('gG', new Uint8Array([1])),
		hasCode('corrupt-sender-key-state')
	)
	const store2 = wrapStore(inner, {
		loadSenderKeyState: (t) => async (k) => (k === 'own:gG' ? { ...good, chainKey: [1, 2, 3] } : t.loadSenderKeyState(k))
	})
	await assert.rejects(
		() => new EngineSignalProvider(store2).encryptForGroup('gG', new Uint8Array([1])),
		hasCode('corrupt-sender-key-state')
	)
})

test('HB-1004 addendum 165 (fix320-revoked-proxy-signal-boundary): a store throwing a revoked proxy is a structured store failure', async () => {
	const inner = new InMemorySignalStore()
	const alice = new EngineSignalProvider(inner)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await bob.processPeerBundle('alice', await peerBundleOf(alice))
	const revoked = Proxy.revocable(new Error('boom'), {})
	revoked.revoke()
	const store = wrapStore(inner, {
		loadSession: () => async () => {
			throw revoked.proxy
		}
	})
	await assert.rejects(() => new EngineSignalProvider(store).encryptForPeer('bob', text('x')), hasCode('store-failed'))
	const store2 = wrapStore(inner, {
		loadSession: () => async () => {
			throw new Error('boom')
		}
	})
	await assert.rejects(() => new EngineSignalProvider(store2).encryptForPeer('bob', text('x')), hasCode('store-failed'))
})

// ---- HB-982 addendum 87: describe() caps the host echo ----

test('HB-982 addendum 87 (fix320-describe-message-cap): a giant host error becomes a bounded SignalError message', async () => {
	const inner = new InMemorySignalStore()
	const alice = new EngineSignalProvider(inner)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await bob.processPeerBundle('alice', await peerBundleOf(alice))
	const store = wrapStore(inner, {
		loadSession: () => async () => {
			throw new Error('x'.repeat(50000))
		}
	})
	let caught
	try {
		await new EngineSignalProvider(store).encryptForPeer('bob', text('x'))
	} catch (err) {
		caught = err
	}
	assert.ok(caught instanceof SignalError, 'the failure stays structured')
	assert.equal(caught.code, 'signal/store-failed')
	assert.ok(caught.message.length < 1000, `message stays bounded, got ${caught.message.length}`)
	assert.ok(caught.message.includes('xxx'), 'the opening of the host message survives for diagnosis')
})
