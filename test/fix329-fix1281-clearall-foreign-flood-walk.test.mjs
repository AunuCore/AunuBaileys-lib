// fix1281 (HB-1015 addendum 40): the clearAll sweep counted
// every listing entry — foreign keys included — against the
// enumeration cap and broke, so a backend listing foreign keys
// ahead of ours stranded our collection records past a logout.
// Only our prefixed keys spend the cap now; foreign entries
// step over under the separate walk bound.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const foreignFloodBackend = (foreignCount) => {
	const inner = new MemoryAuthKeyValueStore()
	return {
		inner,
		async get(key) { return inner.get(key) },
		async set(key, value) { return inner.set(key, value) },
		async delete(key) { return inner.delete(key) },
		async list(prefix) {
			const own = await inner.list(prefix)
			const foreign = []
			for (let i = 0; i < foreignCount; i += 1) {
				foreign.push(`other-tenant:session:flood${String(i).padStart(6, '0')}`)
			}
			return [...foreign, ...own]
		}
	}
}

test('fix1281: clearAll reaches our records behind a foreign flood past the cap', async () => {
	const backend = foreignFloodBackend(50_001)
	await backend.set('default:creds', 'seeded')
	await backend.set('default:session:peer@s.whatsapp.net', 'seeded')
	await backend.set('default:pre-key:1', 'seeded')
	const auth = makeAuthStateFromStore(backend)
	await auth.clearAll()
	assert.equal(await backend.get('default:creds'), undefined)
	assert.equal(await backend.get('default:session:peer@s.whatsapp.net'), undefined)
	assert.equal(await backend.get('default:pre-key:1'), undefined)
	auth.dispose()
})

test('fix1281 control: a small foreign listing still clears cleanly', async () => {
	const backend = foreignFloodBackend(10)
	await backend.set('default:creds', 'seeded')
	await backend.set('default:session:peer@s.whatsapp.net', 'seeded')
	const auth = makeAuthStateFromStore(backend)
	await auth.clearAll()
	assert.equal(await backend.get('default:session:peer@s.whatsapp.net'), undefined)
	auth.dispose()
})
