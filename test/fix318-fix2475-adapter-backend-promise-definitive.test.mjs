// fix2475 (HB-1015 addendum 146): a lawful host-backend
// answer Promise carrying a definitive field on the
// Promise object itself was still awaited through the
// callBackend funnel — the registration id was stored
// and read back as fact over a declared-failed answer.
// The funnel now judges the answer carrier before
// adoption. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'backend unavailable'],
	['errors', [{ message: 'backend unavailable' }]],
	['acknowledged', false]
]

const carrier = (value, field, extra) => {
	const answer = Promise.resolve(value)
	if (field !== undefined) {
		answer[field] = extra
	}
	return answer
}

// A lawful in-memory host backend whose named method
// answers with a definitive-carrying Promise once armed.
const hostBackend = () => {
	const rows = new Map()
	const armed = new Map()
	const answer = (method, value) => {
		const extra = armed.get(method)
		return extra === undefined ? Promise.resolve(value) : carrier(value, extra[0], extra[1])
	}
	return {
		rows,
		arm(method, field, value) {
			armed.set(method, [field, value])
		},
		get(key) {
			return answer('get', rows.get(key))
		},
		set(key, value) {
			rows.set(key, value)
			return answer('set', undefined)
		},
		delete(key) {
			rows.delete(key)
			return answer('delete', undefined)
		},
		list(prefix) {
			return answer('list', [...rows.keys()].filter((key) => key.startsWith(prefix)))
		},
		listForTrim(prefix, accept) {
			const keys = [...rows.keys()].filter((key) => key.startsWith(prefix) && accept(key))
			return answer('listForTrim', { keys, acceptedTotal: keys.length, truncated: false })
		}
	}
}

const backendFailed = (err) => err && err.code === 'auth-state/backend-failed'

for (const [field, value] of definitiveFields) {
	test(`fix2475: host set answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		backend.arm('set', field, value)
		const store = makeAuthStateFromStore(backend).signalStore
		await assert.rejects(store.saveRegistrationId(1234), backendFailed)
	})

	test(`fix2475: host get answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		const store = makeAuthStateFromStore(backend).signalStore
		await store.saveRegistrationId(1234)
		backend.arm('get', field, value)
		await assert.rejects(store.loadRegistrationId(), backendFailed)
	})

	test(`fix2475: host list answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		backend.arm('list', field, value)
		const store = makeAuthStateFromStore(backend).signalStore
		await assert.rejects(store.preKeyIds(), backendFailed)
	})

	test(`fix2475: host delete answer Promise with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		const store = makeAuthStateFromStore(backend).signalStore
		backend.arm('delete', field, value)
		await assert.rejects(store.removePreKey(7), backendFailed)
	})

	test(`fix2475: host listForTrim answer Promise with a definitive ${field} field fails the trim, evicting nothing`, async () => {
		const backend = hostBackend()
		// Fill the signed-pre-key collection to its cap so
		// the next save's trim must evict the oldest id.
		// Trim failure is bookkeeping after a stored save
		// (it never rejects the save), so the refused
		// listing is observed as: save lands, nothing evicted.
		for (let id = 1; id <= 1000; id += 1) {
			backend.rows.set(`default:signed-pre-key:${id}`, 'stored')
		}
		backend.arm('listForTrim', field, value)
		const store = makeAuthStateFromStore(backend).signalStore
		const pair = await new EngineSignalProvider().identityKeyPair()
		await store.saveSignedPreKey({ keyId: 1001, keyPair: pair, signature: new Uint8Array(64).fill(9) })
		assert.equal(backend.rows.size, 1001, 'the refused trim listing evicted no victim')
		assert.ok(backend.rows.has('default:signed-pre-key:1'))
	})
}

test('fix2475 control: lawful host answers still store and read back', async () => {
	const backend = hostBackend()
	const store = makeAuthStateFromStore(backend).signalStore
	await store.saveRegistrationId(1234)
	assert.equal(await store.loadRegistrationId(), 1234)
	assert.deepEqual(await store.preKeyIds(), [])
	await store.removePreKey(7)
})

test('fix2475 control: empty definitive spellings on the answer Promise stay lawful', async () => {
	const backend = hostBackend()
	backend.arm('set', 'error', '')
	const store = makeAuthStateFromStore(backend).signalStore
	await store.saveRegistrationId(1234)
	backend.arm('get', 'errors', [])
	assert.equal(await store.loadRegistrationId(), 1234)
})

test('fix2475 control: a lawful listForTrim answer still trims the over-cap collection', async () => {
	const backend = hostBackend()
	for (let id = 1; id <= 1000; id += 1) {
		backend.rows.set(`default:signed-pre-key:${id}`, 'stored')
	}
	const store = makeAuthStateFromStore(backend).signalStore
	const pair = await new EngineSignalProvider().identityKeyPair()
	await store.saveSignedPreKey({ keyId: 1001, keyPair: pair, signature: new Uint8Array(64).fill(9) })
	assert.equal(backend.rows.size, 1000)
	assert.ok(!backend.rows.has('default:signed-pre-key:1'))
})

test('fix2475 contrast: an error-only get answer keeps corrupt-record', async () => {
	const backend = hostBackend()
	backend.get = () => Promise.resolve({ error: 'backend unavailable' })
	const store = makeAuthStateFromStore(backend).signalStore
	await assert.rejects(store.loadRegistrationId(), (err) => err && err.code === 'auth-state/corrupt-record')
})
