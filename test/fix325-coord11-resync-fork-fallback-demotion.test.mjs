// fix325-coord11-resync-fork-fallback-demotion.test.mjs —
// batch 3.0.25 COORD11 item 365 (HB-1048 addendum 2): a
// same-keyId distribution past the resync stepping budget
// is accepted as an unverified resync (HB-1048). A forked
// chain key at iteration 150_000 therefore replaced the
// stored chain, genuine traffic failed no-sender-key, and
// the sender's genuine re-distribution was refused
// distribution-stale against the fork — the (group,
// sender) chain wedged until a rotation. The resync arm
// now demotes the replaced chain to the fallback slot
// (HB-695 addendum 8), and a re-distribution the current
// chain refuses as stale/mismatched is tried against the
// fallback chain and promotes it back on a match.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363002@g.us'
const SENDER = '628222.0'
const enc = new TextEncoder()
const dec = new TextDecoder()

const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, code: err instanceof SignalError ? err.code : `RAW:${String(err)}` }
	}
}

const includesText = (bytes, text) => {
	const needle = enc.encode(text)
	for (let i = 0; i + needle.length <= bytes.length; i++) {
		if (needle.every((v, j) => bytes[i + j] === v)) return true
	}
	return false
}

const forkBytes = (distributionMessage, iteration) => {
	const envelope = JSON.parse(Buffer.from(distributionMessage).toString('utf8'))
	const forked = {
		...envelope,
		iteration,
		chainKey: Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 77)).toString('base64')
	}
	return Buffer.from(JSON.stringify(forked), 'utf8')
}

const rig = async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const created = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, SENDER, created.distributionMessage)
	const messages = []
	for (let i = 0; i < 4; i++) {
		messages.push(await alice.encryptForGroup(GROUP, buildOutgoing({ text: `c11 m${i}` }).protoBytes))
	}
	return { alice, bob, created, messages }
}

test('HB-1048 add. 2: a resync fork demotes the genuine chain and its re-distribution promotes it back', async () => {
	const { alice, bob, created, messages } = await rig()
	const decM0 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[0]))
	assert.ok(decM0.ok && includesText(decM0.value, 'c11 m0'), 'the genuine chain decrypts before the fork')
	// Control: a fork inside the stepping budget is refused
	// by verification, as before.
	const inBudget = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forkBytes(created.distributionMessage, 500)))
	assert.equal(inBudget.ok, false)
	assert.equal(inBudget.code, 'signal/distribution-mismatch')
	// The fork past the budget is accepted as an unverified
	// resync (HB-1048) — that acceptance is not the bug;
	// the wedge after it is.
	const fork = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forkBytes(created.distributionMessage, 150_000)))
	assert.ok(fork.ok, `the past-budget fork is accepted as a resync (got ${fork.code})`)
	// HB-1048 add. 6 (3.0.28): genuine traffic the fork
	// cannot open decrypts under the demoted genuine chain,
	// and that cryptographic proof promotes it back at
	// once — the traffic no longer has to fail to draw a
	// re-distribution first.
	const decM1Early = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[1]))
	assert.ok(decM1Early.ok && includesText(decM1Early.value, 'c11 m1'), 'genuine traffic decrypts under the demoted chain and promotes it')
	// The sender's genuine re-distribution still merges
	// into the promoted chain. Pre-fix (add. 2): the fork
	// at iteration 150_000 made every genuine distribution
	// stale, and only a rotation could heal.
	const genuine = await alice.createGroupSession(GROUP)
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, genuine.distributionMessage))
	assert.ok(heal.ok, `the genuine re-distribution must merge into the promoted chain (got ${heal.code})`)
	const decM1 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[1]))
	assert.equal(decM1.ok, false)
	assert.equal(decM1.code, 'signal/replayed-message', 'the promoted chain consumed m1 exactly once')
	const decM2 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[2]))
	assert.ok(decM2.ok && includesText(decM2.value, 'c11 m2'), 'the healed chain keeps decrypting')
	const decM3 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[3]))
	assert.ok(decM3.ok && includesText(decM3.value, 'c11 m3'), 'the healed chain keeps decrypting')
})

test('HB-1048 add. 2: a carried skipped key decrypting under the fork does not overwrite the demoted genuine chain', async () => {
	const { alice, bob, created, messages } = await rig()
	// Buffer skipped keys 0 and 1 by decrypting m2 first;
	// the resync carries them into the fork state.
	const decM2 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[2]))
	assert.ok(decM2.ok && includesText(decM2.value, 'c11 m2'), 'the in-window jump buffers the skipped keys')
	const fork = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forkBytes(created.distributionMessage, 150_000)))
	assert.ok(fork.ok, `the past-budget fork is accepted as a resync (got ${fork.code})`)
	// m0 decrypts through its carried slot under the fork
	// state. That decrypt must not synchronise the fork
	// state over the demoted genuine fallback chain
	// (same key id, different chain).
	const decM0 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[0]))
	assert.ok(decM0.ok && includesText(decM0.value, 'c11 m0'), 'the carried key still decrypts its late message')
	const genuine = await alice.createGroupSession(GROUP)
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, genuine.distributionMessage))
	assert.ok(heal.ok, `the genuine re-distribution must still promote the demoted chain back (got ${heal.code})`)
	const decM1 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[1]))
	assert.ok(decM1.ok && includesText(decM1.value, 'c11 m1'), 'the healed chain decrypts the remaining genuine traffic')
	const decM3 = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, messages[3]))
	assert.ok(decM3.ok && includesText(decM3.value, 'c11 m3'), 'the healed chain keeps decrypting')
	void dec
})
