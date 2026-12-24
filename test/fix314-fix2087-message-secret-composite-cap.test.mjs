// fix2087 (HB-625 addendum 25): the message-secret adapter
// judged chatId and messageId each against the full entry cap,
// then joined them into a composite key past the backend key
// cap, which exploded inside the backend as a generic
// invalid-key. The pair is judged together against the entry
// cap at save, load and remove, refusing the named invalid-id
// cap verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const SECRET = new Uint8Array(32).fill(7)
const LONG_CHAT = 'a'.repeat(600)
const LONG_MESSAGE = 'b'.repeat(600)

const makeAuth = () => {
	const entries = new Map()
	const backend = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		},
		delete: async (key) => {
			entries.delete(key)
		},
		list: async (prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix))
	}
	return makeAuthStateFromStore(backend)
}

test('fix2087: an over-cap id pair refuses invalid-id at save, load and remove', async () => {
	const auth = makeAuth()
	try {
		await assert.rejects(
			auth.signalStore.saveMessageSecret(LONG_CHAT, LONG_MESSAGE, SECRET),
			(err) => err && err.code === 'auth-state/invalid-id'
		)
		await assert.rejects(
			auth.signalStore.loadMessageSecret(LONG_CHAT, LONG_MESSAGE),
			(err) => err && err.code === 'auth-state/invalid-id'
		)
		await assert.rejects(
			auth.signalStore.removeMessageSecret(LONG_CHAT, LONG_MESSAGE),
			(err) => err && err.code === 'auth-state/invalid-id'
		)
	} finally {
		auth.dispose()
	}
})

test('fix2087 control: a pair within the combined cap still round-trips', async () => {
	const auth = makeAuth()
	try {
		const chat = 'a'.repeat(400)
		const message = 'b'.repeat(400)
		await auth.signalStore.saveMessageSecret(chat, message, SECRET)
		assert.deepEqual(await auth.signalStore.loadMessageSecret(chat, message), SECRET)
		await auth.signalStore.removeMessageSecret(chat, message)
		assert.equal(await auth.signalStore.loadMessageSecret(chat, message), undefined)
	} finally {
		auth.dispose()
	}
})
