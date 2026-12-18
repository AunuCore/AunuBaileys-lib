// fix328-fix1261-prekey-id-exhaustion.test.mjs
// HB-870 add.3: at high-water MAX-2 a five-key bundle
// refused whole with invalid-argument while two valid
// ids remained, and total exhaustion blamed the caller
// for the provider's own id-space state.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const MAX = 0x7fffffff
const codeOf = async (fn) => {
	try {
		await fn()
		return 'OK'
	} catch (err) {
		return err?.code ?? 'unknown'
	}
}

test('fix1261: a partial range at MAX mints the ids that remain', async () => {
	const p = new EngineSignalProvider(new InMemorySignalStore())
	await p.generatePreKeys(MAX - 4, 3)
	const bundle = await p.ownPreKeyBundle({ oneTimeCount: 5 })
	assert.deepEqual(bundle.preKeys.map((k) => k.keyId), [MAX - 1, MAX])
})

test('fix1261: total exhaustion answers a structured exhaustion code', async () => {
	const p = new EngineSignalProvider(new InMemorySignalStore())
	await p.generatePreKeys(MAX - 4, 3)
	await p.ownPreKeyBundle({ oneTimeCount: 2 })
	assert.equal(await codeOf(() => p.ownPreKeyBundle({ oneTimeCount: 1 })), 'signal/pre-key-id-exhausted')
	const empty = await p.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(empty.preKeys.length, 0)
	assert.ok(empty.signedPreKey.keyId >= 1)
})

test('fix1261: signed rotation at MAX answers the exhaustion code', async () => {
	const p = new EngineSignalProvider(new InMemorySignalStore())
	await p.generateSignedPreKey(MAX)
	assert.equal(
		await codeOf(() => p.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true })),
		'signal/signed-pre-key-id-exhausted'
	)
	const bundle = await p.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, MAX)
})
