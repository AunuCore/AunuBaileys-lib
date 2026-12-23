// fix310-1700-migration-sibling-wrapper-latch.test.mjs —
// HB-975 addendum 93 (fix1700): the applyMigration
// in-flight latch sat on the target wrapper objects, so
// two sibling auth states over one backend (same
// namespace, shared serialization chains) each carried
// their own latch: both applies passed the emptiness
// proof and merged two accounts. The latch now keys on
// the shared backend identity the sub-stores expose.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { applyMigration } from '../dist/esm/migration/convert.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
		privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
	}
}
const mkResult = (reg, preKeyId) => ({
	creds: { identityKey: pair(), noiseKey: pair(), registrationId: reg },
	preKeys: [{ keyId: preKeyId, keyPair: pair() }],
	sessions: [],
	peerIdentities: [],
	senderKeys: [],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [],
	report: []
})

class GatedStore extends MemoryAuthKeyValueStore {
	constructor() {
		super()
		this.gate = new Promise((resolve) => {
			this.release = resolve
		})
		this.gated = false
		this.gateHit = false
	}
	async set(key, value) {
		if (key.endsWith(':creds') && !this.gated) {
			this.gated = true
			this.gateHit = true
			await this.gate
		}
		return super.set(key, value)
	}
}

const until = async (cond) => {
	for (let i = 0; i < 20000; i += 1) {
		if (cond()) return true
		await new Promise((resolve) => setImmediate(resolve))
	}
	return false
}

const settleWithin = async (promise, ms) => {
	let timer
	const outcome = await Promise.race([
		promise.then(
			() => 'resolved',
			(err) => `rejected:${err?.code ?? 'nocode'}`
		),
		new Promise((resolve) => {
			timer = setTimeout(() => resolve('pending'), ms)
		})
	])
	clearTimeout(timer)
	return outcome
}

test('control: a sequential sibling apply refuses bad-targets on the emptiness proof', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const authA = makeAuthStateFromStore(backend)
	const authB = makeAuthStateFromStore(backend)
	try {
		await applyMigration(mkResult(111, 7), { credsStore: authA.credsStore, signalStore: authA.signalStore })
		await assert.rejects(
			applyMigration(mkResult(222, 9), { credsStore: authB.credsStore, signalStore: authB.signalStore }),
			(err) => err && err.code === 'migration/bad-targets'
		)
		assert.equal((await authA.credsStore.load())?.registrationId, 111)
		assert.equal(await authA.signalStore.loadPreKey(9), undefined)
	} finally {
		authA.dispose()
		authB.dispose()
	}
})

test('a concurrent sibling apply refuses bad-targets while the first is in flight and never merges', async () => {
	const backend = new GatedStore()
	const authA = makeAuthStateFromStore(backend)
	const authB = makeAuthStateFromStore(backend)
	try {
		const pA = applyMigration(mkResult(111, 7), { credsStore: authA.credsStore, signalStore: authA.signalStore })
		const pB = applyMigration(mkResult(222, 9), { credsStore: authB.credsStore, signalStore: authB.signalStore })
		// Observe B at once: its refusal lands while the
		// gate wait below is still polling.
		const pBOutcome = settleWithin(pB, 1000)
		assert.equal(await until(() => backend.gateHit), true, 'apply A reached its gated creds write')
		// The sibling latch must refuse B promptly, while A's
		// creds write is still gated — without it B queues on
		// the shared creds chain and lands after A.
		assert.equal(await pBOutcome, 'rejected:migration/bad-targets', 'the overlapping sibling apply refuses')
		backend.release()
		await pA
		assert.equal((await authA.credsStore.load())?.registrationId, 111, 'creds are A')
		assert.notEqual(await authA.signalStore.loadPreKey(7), undefined, 'A pre-key present')
		assert.equal(await authA.signalStore.loadPreKey(9), undefined, 'B pre-key never landed')
	} finally {
		backend.release()
		authA.dispose()
		authB.dispose()
	}
})
