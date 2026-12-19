// fix330-fix1382 — HB-982 addendum 174: unknown-key refusals in
// the signal store, the version store and the engine provider
// echoed the refused key whole into the error message and its
// `key:` context — a 100.000-char host key became a 100.000-char
// error (and log line). The echo is now capped at 512
// well-formed code units, the auth-state discipline.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'

const LONG_KEY = 'k'.repeat(100_000)

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}
const captureAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

const assertCapped = (err, label) => {
	assert.ok(err.message.length <= 600, `${label}: message capped (got ${err.message.length})`)
	const ctxKey = err.context?.key
	assert.equal(typeof ctxKey, 'string', `${label}: context carries the key echo`)
	assert.ok(ctxKey.length <= 512, `${label}: context key capped at 512 (got ${ctxKey.length})`)
	assert.ok(err.message.includes(ctxKey), `${label}: message and context echo the same capped key`)
}

test('HB-982 add. 174: InMemorySignalStore options refusal caps the key echo', () => {
	const err = capture(() => new InMemorySignalStore({ [LONG_KEY]: true }))
	assertCapped(err, 'memory options')
})

test('HB-982 add. 174: InMemorySignalStore record refusal caps the key echo', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const [record] = await provider.generatePreKeys(1, 1)
	const err = await captureAsync(() => store.savePreKey({ ...record, [LONG_KEY]: true }))
	assert.ok(err.message.length <= 600, `memory record: message capped (got ${err.message.length})`)
	assert.ok(!err.message.includes(LONG_KEY), 'memory record: the whole key does not ride into the message')
})

test('HB-982 add. 174: createVersionStore options refusal caps the key echo', () => {
	const err = capture(() => createVersionStore({ [LONG_KEY]: true }))
	assertCapped(err, 'version options')
})

test('HB-982 add. 174: EngineSignalProvider options refusal caps the key echo', () => {
	const err = capture(() => new EngineSignalProvider(new InMemorySignalStore(), { [LONG_KEY]: true }))
	assertCapped(err, 'engine options')
})

test('HB-982 add. 174: ownPreKeyBundle options refusal caps the key echo', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const err = await captureAsync(() => provider.ownPreKeyBundle({ oneTimeCount: 0, [LONG_KEY]: true }))
	assertCapped(err, 'bundle options')
})

test('HB-982 add. 174: a short unknown key still echoes verbatim', () => {
	const err = capture(() => new InMemorySignalStore({ onEvic: true }))
	assert.ok(err.message.includes('"onEvic"'), 'the short key is named whole')
	assert.equal(err.context?.key, 'onEvic')
})
