// fix329-fix1344 — HB-1050 addendum 18: the
// distribution heal-arm (signing-key mismatch) and
// the ancestor-promotion arm re-walked the chain
// key derivation on every redelivery of the same
// refused distribution — the same-signing-key arm
// memoises its refusal, these two did not, so a
// redelivered fork burned the full walk each time.
// Both arms now memoise the refusal per state pair
// and cache the walk.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

test('HB-1050 add. 18: a redelivered heal-arm fork refuses from the memo, not a fresh walk', async () => {
	const GROUP = '1203633008@g.us'
	const S_ID = '6283008'
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const other = new EngineSignalProvider(new InMemorySignalStore())
	const created = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, S_ID, created.distributionMessage)
	const genuine = JSON.parse(dec.decode(created.distributionMessage))
	const otherCreated = await other.createGroupSession(GROUP)
	const otherDist = JSON.parse(dec.decode(otherCreated.distributionMessage))
	const randomChainKey = Buffer.alloc(32, 0x5a).toString('base64')
	const healFork = enc.encode(JSON.stringify({ v: 1, keyId: genuine.keyId, iteration: 100000, chainKey: randomChainKey, signingPublicKey: otherDist.signingPublicKey }))

	const times = []
	const codes = []
	for (let i = 0; i < 3; i += 1) {
		const t0 = performance.now()
		let code = 'ok'
		try { await receiver.processGroupDistribution(GROUP, S_ID, healFork) } catch (err) { code = codeOf(err) }
		times.push(performance.now() - t0)
		codes.push(code)
	}
	assert.deepEqual(codes, ['signal/distribution-mismatch', 'signal/distribution-mismatch', 'signal/distribution-mismatch'], 'every redelivery refuses with the same verdict')
	const repeats = [times[1], times[2]].sort((x, y) => x - y)
	assert.ok(repeats[1] < times[0] / 4 && repeats[1] < 100, `repeat refusals answer from the memo (took ${times.map((t) => Math.round(t)).join(',')} ms)`)
})
