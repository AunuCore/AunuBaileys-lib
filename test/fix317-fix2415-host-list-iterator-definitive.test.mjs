// fix2415 (HB-1015 addendum 138): a lawful host list
// answer whose iterator method, iterator, next function
// or step carried a definitive field still drove
// enumeration, the trim victim deletion and the clearAll
// sweep. Every snapshot walk now refuses corrupt-record,
// so no victim is deleted from a refused listing. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const CHAT = '628111@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)

const withCarrier = (items, carrier, field = 'error', value = 'listing refused') => {
	const answer = [...items]
	const method = () => {
		let index = 0
		const next = () => {
			if (index >= items.length) {
				return { done: true, value: undefined }
			}

			const step = { done: false, value: items[index] }
			index += 1
			if (carrier === 'step' && index === 1) {
				step[field] = value
			}

			return step
		}
		if (carrier === 'next') {
			next[field] = value
		}

		const iterator = { next }
		if (carrier === 'iterator') {
			iterator[field] = value
		}

		return iterator
	}
	if (carrier === 'method') {
		method[field] = value
	}

	answer[Symbol.iterator] = method
	return answer
}

const backendWithList = (listed, deletes, extra = {}) => ({
	get: async () => undefined,
	set: async () => undefined,
	delete: async (key) => {
		deletes.push(key)
	},
	list: async () => listed,
	...extra
})

const corrupt = (err) => err && err.code === 'auth-state/corrupt-record'

for (const carrier of ['method', 'iterator', 'next', 'step']) {
	test(`fix2415: a host list with a definitive ${carrier} refuses enumeration`, async () => {
		const deletes = []
		const auth = makeAuthStateFromStore(backendWithList(withCarrier(['default:pre-key:1', 'default:pre-key:2'], carrier), deletes))
		try {
			await assert.rejects(auth.signalStore.preKeyIds(), corrupt)
		} finally {
			auth.dispose()
		}
	})
}

test('fix2415: errors and acknowledged spellings on the carriers refuse enumeration', async () => {
	for (const [carrier, field, value] of [
		['iterator', 'errors', [{ message: 'failed' }]],
		['step', 'acknowledged', false]
	]) {
		const auth = makeAuthStateFromStore(backendWithList(withCarrier(['default:pre-key:1'], carrier, field, value), []))
		try {
			await assert.rejects(auth.signalStore.preKeyIds(), corrupt)
		} finally {
			auth.dispose()
		}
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

test('fix2415: a definitive iterator or step on the trim-fallback list deletes no victim', async () => {
	assert.deepEqual(await saveWithList(withCarrier(trimKeys(), 'iterator')), [])
	assert.deepEqual(await saveWithList(withCarrier(trimKeys(), 'step')), [])
})

const LISTING_KEYS = [
	'default:message-secret:628111@s.whatsapp.net:V1',
	'default:message-secret:628111@s.whatsapp.net:V2',
	'default:message-secret:628111@s.whatsapp.net:M1'
]

const saveWithListing = async (listing) => {
	const deletes = []
	const auth = makeAuthStateFromStore(backendWithList([], deletes, { listForTrim: async () => listing }))
	try {
		await auth.signalStore.saveMessageSecret(CHAT, 'M1', SECRET)
		return deletes
	} finally {
		auth.dispose()
	}
}

test('fix2415: a definitive iterator or step on the trim listing keys deletes no victim', async () => {
	assert.deepEqual(await saveWithListing({ keys: withCarrier(LISTING_KEYS, 'iterator'), acceptedTotal: 10002, truncated: true }), [])
	assert.deepEqual(await saveWithListing({ keys: withCarrier(LISTING_KEYS, 'step'), acceptedTotal: 10002, truncated: true }), [])
})

test('fix2415: a definitive step on the clearAll sweep list sweeps no collection key', async () => {
	const deletes = []
	const auth = makeAuthStateFromStore(backendWithList(withCarrier(['default:pre-key:1', 'default:pre-key:2'], 'step'), deletes))
	try {
		await assert.rejects(auth.clearAll(), corrupt)
		// Only the five bare slots, deleted before the listing.
		assert.equal(deletes.length, 5)
	} finally {
		auth.dispose()
	}
})

test('fix2415 control: lawful list answers still enumerate, trim and sweep', async () => {
	const deletes = []
	const auth = makeAuthStateFromStore(backendWithList(['default:pre-key:1', 'default:pre-key:2'], deletes))
	try {
		assert.deepEqual(await auth.signalStore.preKeyIds(), [1, 2])
		await auth.clearAll()
		assert.equal(deletes.length, 7)
	} finally {
		auth.dispose()
	}

	assert.equal((await saveWithList(trimKeys())).length, 2)
	assert.deepEqual(await saveWithListing({ keys: LISTING_KEYS, acceptedTotal: 10002, truncated: true }), [LISTING_KEYS[0], LISTING_KEYS[1]])
})

test('fix2415 control: an empty definitive spelling on the iterator stays lawful', async () => {
	const auth = makeAuthStateFromStore(backendWithList(withCarrier(['default:pre-key:1', 'default:pre-key:2'], 'iterator', 'error', 0), []))
	try {
		assert.deepEqual(await auth.signalStore.preKeyIds(), [1, 2])
	} finally {
		auth.dispose()
	}
})

test('fix2415 contrast: an error-only list answer already refused the same way', async () => {
	const deletes = []
	const auth = makeAuthStateFromStore(backendWithList({ error: 'listing refused' }, deletes))
	try {
		await assert.rejects(auth.clearAll(), corrupt)
		assert.equal(deletes.length, 5)
	} finally {
		auth.dispose()
	}
})
