// fix330-fix1433 — HB-1059 addendum 11: a generatePreKeys mint
// whose caller already timed out (signal/lock-timeout) still
// advanced and persisted the published high-water mark — ids
// never handed to the caller were durably recorded as issued,
// the one persist site without the addendum 3/6 abandonment
// checkpoint. The mark advance+persist is now guarded; the
// stored records stay unpublished inventory.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

// Bootstrap on an unbounded provider first (seed keygen is
// slow), then hand the same store to a short-timeout provider
// whose pre-key saves are slowed so the mint under test
// outlives its caller's timeout.
const slowMintProvider = async () => {
	const store = new InMemorySignalStore()
	await new EngineSignalProvider(store).identityKeyPair()
	const provider = new EngineSignalProvider(store, { operationTimeoutMs: 150 })
	await provider.identityKeyPair()
	const rawSave = store.savePreKey.bind(store)
	store.savePreKey = async (record) => {
		await sleep(600)
		return rawSave(record)
	}
	return { store, provider }
}

test('HB-1059 add. 11: an abandoned generatePreKeys persists no published mark', async () => {
	const { store, provider } = await slowMintProvider()

	let code = 'ok'
	try {
		await provider.generatePreKeys(500, 2)
	} catch (err) {
		code = codeOf(err)
	}
	assert.equal(code, 'signal/lock-timeout', 'the caller timed out and abandoned the mint')

	// Let the abandoned body finish in the background.
	await sleep(1800)

	const ids = await store.preKeyIds()
	assert.ok(ids.includes(500) && ids.includes(501), 'the minted records stay stored as unpublished inventory')
	assert.equal(await store.loadPreKeyHighWater(), undefined, 'no published mark was persisted for ids the caller never received')
})

test('HB-1059 add. 11: a genuine generatePreKeys still persists its mark', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const records = await provider.generatePreKeys(700, 2)
	assert.deepEqual(
		records.map((record) => record.keyId),
		[700, 701]
	)
	assert.equal(await store.loadPreKeyHighWater(), 701, 'the delivered batch is durably marked published')
})

test('HB-1059 add. 11: an abandoned bundle still settles nothing (add. 6 control)', async () => {
	const { store, provider } = await slowMintProvider()
	let code = 'ok'
	try {
		await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	} catch (err) {
		code = codeOf(err)
	}
	assert.equal(code, 'signal/lock-timeout')
	await sleep(1500)
	assert.equal(await store.loadPreKeyHighWater(), undefined, 'the bundle leg keeps its addendum 6 checkpoint')
})
