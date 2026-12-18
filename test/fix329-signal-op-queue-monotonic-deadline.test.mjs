// fix329-signal-op-queue-monotonic-deadline.test.mjs —
// batch 3.0.29 item 55 (HB-1059 addendum 9, fix1322): the
// signal operation queue's start deadline ran on
// Date.now() — a forward wall-clock jump killed a healthy
// queued operation with lock-timeout, and a backward jump
// let a timed-out operation's body run as a zombie past
// the caller's bound. The start deadline is monotonic
// now.
// Fully offline; Date.now is patched per case and always
// restored.

import assert from 'node:assert/strict'
import test from 'node:test'

import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class GatedStore extends InMemorySignalStore {
	constructor() {
		super()
		this.gate = null
		this.loads = 0
	}

	async loadSenderKeyState(k) {
		this.loads += 1
		if (this.gate) await this.gate
		return super.loadSenderKeyState(k)
	}
}

const scenario = async ({ jumpMs, timeoutMs, waitMs }) => {
	const realNow = Date.now
	let offset = 0
	Date.now = () => realNow() + offset
	try {
		const store = new GatedStore()
		const provider = new EngineSignalProvider(store, { operationTimeoutMs: timeoutMs })
		// Seed the own sender-key state directly: session
		// creation's key generation is unrelated work that
		// must not spend the operation bound under load.
		const signing = engine.curve.generateKeyPair()
		await store.saveSenderKeyState('own:g1', {
			keyId: 424242,
			iteration: 0,
			chainKey: new Uint8Array(32).fill(9),
			signingPublicKey: new Uint8Array(signing.pubKey),
			signingPrivateKey: new Uint8Array(signing.privKey),
			skippedMessageKeys: []
		})
		let release
		store.gate = new Promise((resolve) => {
			release = resolve
		})
		const baseLoads = store.loads
		const first = provider.encryptForGroup('g1', new TextEncoder().encode('one'))
		const firstSettled = first.then(
			() => 'ok',
			(e) => e?.code ?? 'err'
		)
		while (store.loads <= baseLoads) await sleep(5)
		const second = provider.encryptForGroup('g1', new TextEncoder().encode('two'))
		const secondSettled = second.then(
			() => 'ok',
			(e) => e?.code ?? 'err'
		)
		offset = jumpMs
		if (waitMs > 0) await sleep(waitMs)
		const loadsAtRelease = store.loads
		store.gate = null
		release()
		const firstVerdict = await firstSettled
		const secondVerdict = await secondSettled
		await sleep(50)
		return { firstVerdict, secondVerdict, loadsDelta: store.loads - loadsAtRelease }
	} finally {
		Date.now = realNow
	}
}

test('fix1322: a forward wall-clock jump does not kill a healthy queued operation', async () => {
	const outcome = await scenario({ jumpMs: 60_000, timeoutMs: 3000, waitMs: 0 })
	assert.equal(outcome.secondVerdict, 'ok', 'the queued operation must run after the gate releases')
})

test('fix1322: a backward wall-clock jump does not revive a timed-out queued body', async () => {
	const outcome = await scenario({ jumpMs: -60_000, timeoutMs: 3000, waitMs: 3600 })
	assert.equal(outcome.secondVerdict, 'signal/lock-timeout', 'the caller still times out')
	assert.equal(outcome.loadsDelta, 0, 'the timed-out body must never run after release')
})

test('fix1322 control: no jump, the queued operation runs', async () => {
	const outcome = await scenario({ jumpMs: 0, timeoutMs: 3000, waitMs: 0 })
	assert.equal(outcome.secondVerdict, 'ok')
})
