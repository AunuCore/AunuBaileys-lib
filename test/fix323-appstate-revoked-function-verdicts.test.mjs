// fix323-appstate-revoked-function-verdicts.test.mjs —
// batch 3.0.23 item 76 (HB-1004 addendum 220): typeof
// answers 'function' for a revoked callable, so a dead
// InMemorySignalStore onEvict hook and a dead
// AppStatePatcher port.query were accepted at
// construction — eviction notices vanished silently and
// the first applyPatch threw a raw TypeError. Both
// verdicts now probe liveness before accepting the slot.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'

const revokedFn = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('HB-1004 add.220: a revoked onEvict hook refuses construction structured', () => {
	assert.throws(() => new InMemorySignalStore({ onEvict: revokedFn() }), hasCode('config/invalid-eviction-hook'))
	assert.throws(() => new InMemorySignalStore({ onEvict: 42 }), hasCode('config/invalid-eviction-hook'))
	const store = new InMemorySignalStore({ onEvict: () => {} })
	assert.ok(store)
})

test('HB-1004 add.220: a revoked port.query refuses AppStatePatcher construction structured', () => {
	assert.throws(() => new AppStatePatcher({ query: revokedFn() }), hasCode('service/invalid-request'))
	assert.throws(() => new AppStatePatcher({ query: 42 }), hasCode('service/invalid-request'))
	const patcher = new AppStatePatcher({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })
	assert.ok(patcher)
})

test('HB-1004 add.220: a revoked keys() slot refuses construction structured', () => {
	const port = { query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }
	assert.throws(() => new AppStatePatcher(port, { keys: revokedFn() }), hasCode('service/invalid-request'))
	const patcher = new AppStatePatcher(port, { keys: () => undefined })
	assert.equal(patcher.hasKeys, false)
})
