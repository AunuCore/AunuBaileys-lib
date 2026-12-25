// fix2545 (HB-1015 addendum 160): a lawful host-backend
// answer carried by a custom (non-Promise) thenable with
// a definitive field was still adopted through the
// callBackend funnel — adoption ran the thenable's then()
// synchronously, and a then() that dropped its own
// definitive field before resolving left nothing for the
// post-adoption judgement to see, so the registration id
// was stored and read back as fact. The funnel now judges
// the answer carrier before adoption. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'backend unavailable'],
	['errors', [{ message: 'backend unavailable' }]],
	['acknowledged', false]
]

const emptySpellings = [
	['error', 0],
	['error', ''],
	['errors', []],
	['acknowledged', true]
]

// A custom thenable whose then() deletes its definitive
// field before resolving: the field is present on the
// answer as returned, gone by the time adoption settles.
const carrier = (value, field, extra, kind) => {
	if (kind === 'nested') {
		return {
			then(resolve) {
				const inner = Promise.resolve(value)
				inner[field] = extra
				resolve(inner)
			}
		}
	}
	if (kind === 'then-fn') {
		const then = (resolve) => resolve(value)
		then[field] = extra
		return { then }
	}
	const answer = {
		then(resolve) {
			delete answer[field]
			resolve(value)
		}
	}
	answer[field] = extra
	return answer
}

const hostBackend = () => {
	const rows = new Map()
	const armed = new Map()
	const answer = (method, value) => {
		const extra = armed.get(method)
		return extra === undefined ? Promise.resolve(value) : carrier(value, extra[0], extra[1], extra[2])
	}
	return {
		rows,
		arm(method, field, value, kind) {
			armed.set(method, [field, value, kind])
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
		}
	}
}

const backendFailed = (err) => err && err.code === 'auth-state/backend-failed'

for (const [field, value] of definitiveFields) {
	test(`fix2545: host set answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		backend.arm('set', field, value)
		const store = makeAuthStateFromStore(backend).signalStore
		await assert.rejects(store.saveRegistrationId(4242), backendFailed)
	})

	test(`fix2545: host get answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		const store = makeAuthStateFromStore(backend).signalStore
		await store.saveRegistrationId(4242)
		backend.arm('get', field, value)
		await assert.rejects(store.loadRegistrationId(), backendFailed)
	})

	test(`fix2545: host list answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		backend.arm('list', field, value)
		const store = makeAuthStateFromStore(backend).signalStore
		await assert.rejects(store.preKeyIds(), backendFailed)
	})

	test(`fix2545: host delete answer thenable with a definitive ${field} field refuses backend-failed`, async () => {
		const backend = hostBackend()
		const store = makeAuthStateFromStore(backend).signalStore
		backend.arm('delete', field, value)
		await assert.rejects(store.removePreKey(7), backendFailed)
	})
}

test('fix2545: a thenable fulfilling with a definitive Promise refuses backend-failed', async () => {
	const backend = hostBackend()
	backend.arm('set', 'error', 'backend unavailable', 'nested')
	const store = makeAuthStateFromStore(backend).signalStore
	await assert.rejects(store.saveRegistrationId(4242), backendFailed)
})

test('fix2545: a thenable whose then function carries a definitive field refuses backend-failed', async () => {
	const backend = hostBackend()
	const store = makeAuthStateFromStore(backend).signalStore
	await store.saveRegistrationId(4242)
	backend.arm('get', 'error', 'backend unavailable', 'then-fn')
	await assert.rejects(store.loadRegistrationId(), backendFailed)
})

test('fix2545 control: lawful host answers still store and read back', async () => {
	const backend = hostBackend()
	const store = makeAuthStateFromStore(backend).signalStore
	await store.saveRegistrationId(4242)
	assert.equal(await store.loadRegistrationId(), 4242)
	assert.deepEqual(await store.preKeyIds(), [])
	await store.removePreKey(7)
})

for (const [field, value] of emptySpellings) {
	test(`fix2545 control: empty spelling ${field}=${JSON.stringify(value)} on the answer thenable stays lawful`, async () => {
		const backend = hostBackend()
		backend.arm('set', field, value)
		const store = makeAuthStateFromStore(backend).signalStore
		await store.saveRegistrationId(4242)
		backend.arm('get', field, value)
		assert.equal(await store.loadRegistrationId(), 4242)
	})
}

test('fix2545 contrast: an error-only get answer keeps corrupt-record', async () => {
	const backend = hostBackend()
	backend.get = () => Promise.resolve({ error: 'backend unavailable' })
	const store = makeAuthStateFromStore(backend).signalStore
	await assert.rejects(store.loadRegistrationId(), (err) => err && err.code === 'auth-state/corrupt-record')
})
