// fix2531 (HB-1069 addendum 33): a lawful LID inside a
// resolveStorageJid Promise carrying a definitive refusal
// field became the storage key and the token under it
// read present. The resolver answer was judged as a
// value, the Promise carrying it was not; it now takes
// the resolver-failure fallback to the JID itself, so the
// LID-keyed token is not read. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628222@s.whatsapp.net'
const LID = '123456789@lid'
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeManager = (resolveStorageJid) => {
	const entries = new Map([
		[`tctoken:${LID}`, JSON.stringify({ token: Buffer.from([1, 2, 3, 4]).toString('base64'), timestamp: NOW_S - 100 })]
	])
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		}
	}
	return new TcTokenManager({ store, now: () => NOW_MS, resolveStorageJid })
}

test('fix2531 control: a storage resolver Promise with empty error spellings keys by the LID', async () => {
	const manager = makeManager(() => definitive(LID, { error: 0, errors: [] }))
	assert.equal((await manager.readTcToken(PEER)).token.length, 4)
})

test('fix2531: a definitive storage resolver Promise falls back and reads absent', async () => {
	for (const extra of [{ error: 'unresolved' }, { acknowledged: false }, { errors: ['unresolved'] }]) {
		const manager = makeManager(() => definitive(LID, extra))
		assert.equal(await manager.readTcToken(PEER), undefined, JSON.stringify(extra))
	}
})

test('fix2531 contrast: an error-only resolver answer falls back the same way', async () => {
	const manager = makeManager(async () => ({ error: 'unresolved' }))
	assert.equal(await manager.readTcToken(PEER), undefined)
})
