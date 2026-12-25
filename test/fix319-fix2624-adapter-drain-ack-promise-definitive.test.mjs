// fix2624 (HB-1015 addendum 174): a void drain ack
// carried by a definitive Promise/thenable answer was
// read as drained — adoption ran a custom thenable's
// then() synchronously, and a then() that dropped its
// own definitive field before resolving the void ack
// left nothing for the post-adoption judgement to see,
// so clearAll resolved over a drain the backend had
// declared failed. The drain slot now judges the answer
// carrier before adoption, with the same drain-failed
// verdict an error-only ack takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const definitiveFields = [
	['error', 'drain unavailable'],
	['errors', [{ message: 'drain unavailable' }]],
	['acknowledged', false]
]

const emptySpellings = [
	['error', 0],
	['error', ''],
	['errors', []],
	['acknowledged', true]
]

// A custom thenable whose then() deletes its definitive
// field before resolving the void ack.
const carrier = (field, extra, kind) => {
	if (kind === 'nested') {
		return {
			then(resolve) {
				const inner = Promise.resolve(undefined)
				inner[field] = extra
				resolve(inner)
			}
		}
	}
	if (kind === 'then-fn') {
		const then = (resolve) => resolve(undefined)
		then[field] = extra
		return { then }
	}
	if (kind === 'promise') {
		const answer = Promise.resolve(undefined)
		answer[field] = extra
		return answer
	}
	const answer = {
		then(resolve) {
			delete answer[field]
			resolve(undefined)
		}
	}
	answer[field] = extra
	return answer
}

const hostBackend = (drainAnswer) => {
	const rows = new Map()
	return {
		rows,
		get(key) {
			return Promise.resolve(rows.get(key))
		},
		set(key, value) {
			rows.set(key, value)
			return Promise.resolve(undefined)
		},
		delete(key) {
			rows.delete(key)
			return Promise.resolve(undefined)
		},
		list(prefix) {
			return Promise.resolve([...rows.keys()].filter((key) => key.startsWith(prefix)))
		},
		drainBackendWrites() {
			return drainAnswer
		}
	}
}

const drainFailed = (err) => err && err.code === 'auth-state/drain-failed'

for (const [field, value] of definitiveFields) {
	test(`fix2624: drain ack thenable with a definitive ${field} field refuses drain-failed on clear`, async () => {
		const backend = hostBackend(carrier(field, value))
		const auth = makeAuthStateFromStore(backend)
		await assert.rejects(auth.credsStore.clear(), drainFailed)
	})

	test(`fix2624: drain ack Promise with a definitive ${field} field refuses drain-failed on clear`, async () => {
		const backend = hostBackend(carrier(field, value, 'promise'))
		const auth = makeAuthStateFromStore(backend)
		await assert.rejects(auth.credsStore.clear(), drainFailed)
	})
}

test('fix2624: a drain thenable fulfilling with a definitive Promise refuses drain-failed', async () => {
	const backend = hostBackend(carrier('error', 'drain unavailable', 'nested'))
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(auth.credsStore.clear(), drainFailed)
})

test('fix2624: a drain thenable whose then function carries a definitive field refuses drain-failed', async () => {
	const backend = hostBackend(carrier('error', 'drain unavailable', 'then-fn'))
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(auth.credsStore.clear(), drainFailed)
})

test('fix2624 control: a lawful void drain ack still clears', async () => {
	const backend = hostBackend(Promise.resolve(undefined))
	const auth = makeAuthStateFromStore(backend)
	await auth.credsStore.clear()
})

for (const [field, value] of emptySpellings) {
	test(`fix2624 control: empty spelling ${field}=${JSON.stringify(value)} on the drain thenable stays lawful`, async () => {
		const backend = hostBackend(carrier(field, value))
		const auth = makeAuthStateFromStore(backend)
		await auth.credsStore.clear()
	})
}

test('fix2624 contrast: an error-only drain ack keeps drain-failed', async () => {
	const backend = hostBackend(Promise.resolve({ error: 'drain unavailable' }))
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(auth.credsStore.clear(), drainFailed)
})
