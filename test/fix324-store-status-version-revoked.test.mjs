// fix324-store-status-version-revoked.test.mjs — Batch
// 3.0.24 regression tests (group F, store/auth/migration):
// - HB-1004 add. 272: raw Array.isArray / instanceof probes
//   in status-store and version-store threw a raw TypeError
//   on revoked Proxies — extractStatusEntry broke its
//   never-throws contract and revoked options escaped raw
//   instead of the structured invalid-options verdicts. The
//   probes are guarded now.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { compareVersions, createVersionStore } from '../dist/esm/services/version-store.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const revokedObject = () => revoked({})
const revokedArray = () => revoked([])

const throwsWithCode = (fn, code) => {
	assert.throws(fn, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

test('HB-1004 add.272: extractStatusEntry keeps its never-throws contract on revoked input', () => {
	assert.equal(extractStatusEntry(revokedObject()), undefined)
	assert.equal(extractStatusEntry(revokedArray()), undefined)
	assert.equal(
		extractStatusEntry({ key: { id: 'x', remoteJid: 'status@broadcast', participant: '628111@s.whatsapp.net' }, message: revokedObject() }),
		undefined
	)
})

test('HB-1004 add.272: saveStatus on revoked input answers undefined, never a raw throw', () => {
	const store = makeStatusStore()
	assert.equal(store.saveStatus(revokedObject()), undefined)
	assert.equal(store.saveStatus(revokedArray()), undefined)
})

test('HB-1004 add.272: revoked status-store options take the structured refusal', () => {
	throwsWithCode(() => makeStatusStore(revokedObject()), 'runtime/status-invalid-options')
	throwsWithCode(() => makeStatusStore(revokedArray()), 'runtime/status-invalid-options')
})

test('HB-1004 add.272: revoked content values refuse structured at save', () => {
	const store = makeStatusStore()
	assert.throws(
		() => store.saveStatus({ id: 'a', author: '628111@s.whatsapp.net', timestamp: 1, content: { text: revokedObject() } }),
		(err) => {
			assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
			assert.ok(typeof err.code === 'string' && err.code.includes('/'))
			return true
		}
	)
})

test('HB-1004 add.272: revoked version-store options take the structured refusal', () => {
	throwsWithCode(() => createVersionStore(revokedObject()), 'runtime/version-invalid-options')
	throwsWithCode(() => createVersionStore(revokedArray()), 'runtime/version-invalid-options')
})

test('HB-1004 add.272: a revoked version array takes version-invalid at compare', () => {
	throwsWithCode(() => compareVersions(revokedArray(), [1]), 'runtime/version-invalid')
	throwsWithCode(() => compareVersions([1], revokedArray()), 'runtime/version-invalid')
})

test('HB-1004 add.272: a storage getter throwing a revoked value takes version-invalid-options', () => {
	const options = {
		get storage() {
			throw revokedObject()
		}
	}
	throwsWithCode(() => createVersionStore(options), 'runtime/version-invalid-options')
})

test('HB-1004 add.272: control — healthy status and version surfaces still work', async () => {
	const store = makeStatusStore()
	store.saveStatus({ id: 'a', author: '628111@s.whatsapp.net', timestamp: 1, content: { text: 'hi' } })
	assert.equal(store.getStatuses().length, 1)
	assert.equal(compareVersions([2, 3000, 10], [2, 3000, 9]) > 0, true)
	const versions = createVersionStore({ storage: { read: async () => '{"version":[2,3000,9]}', write: async () => undefined } })
	assert.deepEqual(await versions.remembered(), [2, 3000, 9])
})
