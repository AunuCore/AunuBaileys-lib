// fix325-coord11-distribution-refusal-memo.test.mjs —
// batch 3.0.25 COORD11 item 366 (HB-1048 addendum 3): the
// distribution verification walk is budgeted per
// distribution (MAX_DISTRIBUTION_RESYNC_STEPS), but a
// refused fork was re-walked in full on every redelivery —
// five identical forks at jump 100_000 burned five full
// walks (two HMAC steps each) with no repetition bound
// (invariant A). Chain-key mismatch refusals are now
// memoised per state key, keyed by both the distribution
// and the stored chain it was proven against, so an
// identical redelivery is refused without the walk while
// any advance of either side re-verifies.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363003@g.us'
const SENDER = '628222.0'
const FAR_ITERATION = 100_000
const enc = new TextEncoder()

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

test('HB-1048 add. 3: an identical fork redelivery is refused from the memo without re-walking', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const created = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, SENDER, created.distributionMessage)
	const envelope = JSON.parse(Buffer.from(created.distributionMessage).toString('utf8'))
	const forked = {
		...envelope,
		iteration: FAR_ITERATION,
		chainKey: Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 99)).toString('base64')
	}
	const forkBytes = Buffer.from(JSON.stringify(forked), 'utf8')

	const timed = async () => {
		const started = performance.now()
		const verdict = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forkBytes))
		return { verdict, elapsed: performance.now() - started }
	}
	const first = await timed()
	assert.equal(first.verdict.ok, false)
	assert.equal(first.verdict.code, 'signal/distribution-mismatch', 'the fork is refused by the verification walk')
	const repeats = []
	for (let i = 0; i < 4; i++) {
		repeats.push(await timed())
	}
	for (const repeat of repeats) {
		assert.equal(repeat.verdict.ok, false)
		assert.equal(repeat.verdict.code, 'signal/distribution-mismatch', 'every redelivery keeps the mismatch verdict')
	}
	const repeatTotal = repeats.reduce((sum, repeat) => sum + repeat.elapsed, 0)
	// Pre-fix: each redelivery re-ran the full 100_000-step
	// walk, so four repeats cost roughly four first walks.
	assert.ok(
		repeatTotal < first.elapsed,
		`memoised refusals must not re-walk (first=${first.elapsed.toFixed(1)}ms repeats=${repeatTotal.toFixed(1)}ms)`
	)
})

test('HB-1048 add. 3 control: a genuine far distribution still verifies and the memo does not block it', async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const signing = engine.curve.generateKeyPair()
	const keyId = 515151
	const chainKey0 = new Uint8Array(32).fill(9)
	const encodeDist = (iteration, chainKey) =>
		enc.encode(
			JSON.stringify({
				v: 1,
				keyId,
				iteration,
				chainKey: Buffer.from(chainKey).toString('base64'),
				signingPublicKey: Buffer.from(signing.pubKey).toString('base64')
			})
		)
	const dist0 = encodeDist(0, chainKey0)
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		keyId,
		iteration: 0,
		chainKey: chainKey0,
		signingPublicKey: new Uint8Array(signing.pubKey),
		signingPrivateKey: new Uint8Array(signing.privKey),
		skippedMessageKeys: [],
		distributionMessage: dist0
	})
	await bob.processGroupDistribution(GROUP, SENDER, dist0)
	// Memoise a fork refusal at the far iteration first.
	const forkBytes = encodeDist(FAR_ITERATION, new Uint8Array(32).fill(7))
	const fork = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, forkBytes))
	assert.equal(fork.ok, false)
	assert.equal(fork.code, 'signal/distribution-mismatch')
	// Park the sender at FAR_ITERATION on the genuine chain
	// and take its distribution there.
	let chainKey = chainKey0
	for (let i = 0; i < FAR_ITERATION; i++) {
		chainKey = new Uint8Array(engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02])))
	}
	const own = await aliceStore.loadSenderKeyState(`own:${GROUP}`)
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		...own,
		iteration: FAR_ITERATION,
		chainKey,
		skippedMessageKeys: [],
		distributionMessage: dist0
	})
	const genuineFar = (await alice.createGroupSession(GROUP)).distributionMessage
	const farCt = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'c11 far' }).protoBytes)
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, SENDER, genuineFar))
	assert.ok(heal.ok, `the genuine far distribution must verify and merge (got ${heal.code})`)
	const decFar = await attempt(() => bob.decryptFromGroup(GROUP, SENDER, farCt))
	assert.ok(decFar.ok && includesText(decFar.value, 'c11 far'), 'the far message decrypts from the verified chain')
	// A fork against the ADVANCED stored chain is a new
	// (distribution, chain) pair: it is re-verified by
	// walking and still refused, not answered from the
	// stale memo.
	const forkAgain = await attempt(() =>
		bob.processGroupDistribution(GROUP, SENDER, encodeDist(FAR_ITERATION + 5000, new Uint8Array(32).fill(7)))
	)
	assert.equal(forkAgain.ok, false)
	assert.equal(forkAgain.code, 'signal/distribution-mismatch')
})
