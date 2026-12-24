// fix2193 (HB-1015 addendum 122): a trim listing whose
// nested keys array carried a definitive field beside
// lawful keys read as a complete listing (the record-level
// judgement, fix2155, never reached the array), so the cap
// trim deleted victims from a refused array. The listing
// now refuses corrupt-record and deletes no victim. Offline.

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

test('fix2193 control: a lawful keys array still deletes its trim victims', async () => {
	const deletes = await saveWithListing({ keys: [...KEYS], acceptedTotal: 10002, truncated: true })
	assert.deepEqual(deletes, [KEYS[0], KEYS[1]])
})

test('fix2193: a definitive field on the nested keys array deletes no victim', async () => {
	for (const keys of [
		Object.assign([...KEYS], { error: 'listing refused' }),
		Object.assign([...KEYS], { acknowledged: false })
	]) {
		assert.deepEqual(await saveWithListing({ keys, acceptedTotal: 10002, truncated: true }), [])
	}
})

test('fix2193 contrast: a non-array keys slot deletes no victim either', async () => {
	assert.deepEqual(
		await saveWithListing({ keys: { error: 'listing refused' }, acceptedTotal: 10002, truncated: true }),
		[]
	)
})
