// fix2191 (HB-1015 addendum 120): a host list() answer
// carrying lawful keys beside a definitive field on the
// array itself still drove the clearAll sweep, the pre-key
// enumeration and the trim-fallback victim deletion —
// deletions standing on a listing its owner declared
// failed. Every snapshot walk and the clearAll walk now
// refuse corrupt-record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const CHAT = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)

const backendWithList = (listed, deletes) => ({
	get: async () => undefined,
	set: async () => undefined,
	delete: async (key) => {
		deletes.push(key)
	},
	list: async () => listed
})

test('fix2191 control: a lawful list array still enumerates and sweeps', async () => {
	const deletes = []
	const auth = makeAuthStateFromStore(backendWithList(['default:pre-key:1', 'default:pre-key:2'], deletes))
	try {
		assert.deepEqual(await auth.signalStore.preKeyIds(), [1, 2])
		await auth.clearAll()
		assert.equal(deletes.length, 7)
	} finally {
		auth.dispose()
	}
})

test('fix2191: a definitive field on the list array refuses enumeration and the clearAll sweep', async () => {
	for (const listed of [
		Object.assign(['default:pre-key:1', 'default:pre-key:2'], { error: 'listing refused' }),
		Object.assign(['default:pre-key:1', 'default:pre-key:2'], { acknowledged: false })
	]) {
		const deletes = []
		const auth = makeAuthStateFromStore(backendWithList(listed, deletes))
		try {
			await assert.rejects(
				auth.signalStore.preKeyIds(),
				(err) => err && err.code === 'auth-state/corrupt-record'
			)
			await assert.rejects(auth.clearAll(), (err) => err && err.code === 'auth-state/corrupt-record')
			// Only the five bare slots, deleted before the listing.
			assert.equal(deletes.length, 5)
		} finally {
			auth.dispose()
		}
	}
})

test('fix2191 contrast: an error-only list answer already refused the same way', async () => {
	const deletes = []
	const auth = makeAuthStateFromStore(backendWithList({ error: 'listing refused' }, deletes))
	try {
		await assert.rejects(auth.clearAll(), (err) => err && err.code === 'auth-state/corrupt-record')
		assert.equal(deletes.length, 5)
	} finally {
		auth.dispose()
	}
})

const trimKeys = () => {
	const keys = []
	for (let index = 1; index <= 10001; index += 1) {
		keys.push(`default:message-secret:628111@s.whatsapp.net:V${index}`)
	}
	keys.push('default:message-secret:628111@s.whatsapp.net:M1')
	return keys
}

const saveWithList = async (listed) => {
	const deletes = []
	const auth = makeAuthStateFromStore(backendWithList(listed, deletes))
	try {
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		return deletes
	} finally {
		auth.dispose()
	}
}

test('fix2191 control: a lawful over-cap list array still deletes its trim victims', async () => {
	const deletes = await saveWithList(trimKeys())
	assert.equal(deletes.length, 2)
})

test('fix2191: a definitive field on the trim-fallback list array deletes no victim', async () => {
	for (const listed of [
		Object.assign(trimKeys(), { error: 'listing refused' }),
		Object.assign(trimKeys(), { acknowledged: false })
	]) {
		assert.deepEqual(await saveWithList(listed), [])
	}
})
