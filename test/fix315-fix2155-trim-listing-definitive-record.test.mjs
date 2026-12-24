// fix2155 (HB-1015 addendum 115): a host listForTrim answer
// carrying a lawful listing beside a definitive field read
// as a complete listing, so the cap trim deleted victims
// from a listing its owner declared refused. The listing
// now refuses corrupt-record, which enforceCap swallows
// like a malformed listing — no victim is deleted. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const CHAT = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)
const KEYS = [
	'default:message-secret:628111@s.whatsapp.net:V1',
	'default:message-secret:628111@s.whatsapp.net:V2',
	'default:message-secret:628111@s.whatsapp.net:M1'
]

const saveWithListing = async (listing) => {
	const deletes = []
	const backend = {
		get: async () => undefined,
		set: async () => undefined,
		delete: async (key) => {
			deletes.push(key)
		},
		list: async () => [],
		listForTrim: async () => listing
	}
	const auth = makeAuthStateFromStore(backend)
	try {
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		return deletes
	} finally {
		auth.dispose()
	}
}

test('fix2155 control: a lawful over-cap trim listing still deletes its victims', async () => {
	const deletes = await saveWithListing({ keys: KEYS, acceptedTotal: 10002, truncated: true })
	assert.deepEqual(deletes, [KEYS[0], KEYS[1]])
})

test('fix2155: a definitive field on the trim listing record deletes no victim', async () => {
	for (const listing of [
		{ keys: KEYS, acceptedTotal: 10002, truncated: true, error: 'listing refused' },
		{ keys: KEYS, acceptedTotal: 10002, truncated: true, acknowledged: false }
	]) {
		assert.deepEqual(await saveWithListing(listing), [])
	}
})

test('fix2155 contrast: a malformed trim listing deletes no victim either', async () => {
	assert.deepEqual(await saveWithListing({ keys: 'nope', acceptedTotal: 10002, truncated: true }), [])
	assert.deepEqual(await saveWithListing({ error: 'listing refused' }), [])
})
