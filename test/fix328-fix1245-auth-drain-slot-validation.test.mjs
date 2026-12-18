// fix1245 (HB-1043 add. 41): a present-but-unusable drainBackendWrites
// slot was silently dropped at construction, so inner landings were
// never waited out. Only an absent slot is optional.
import assert from 'node:assert/strict'
import test from 'node:test'
import { makeAuthStateFromStore } from '../dist/esm/store/index.js'

const baseStore = () => ({
	get: async () => undefined,
	set: async () => {},
	delete: async () => {},
	list: async () => []
})
const codeOf = (fn) => {
	try { fn(); return 'NO-THROW' } catch (err) { return err?.code ?? `RAW:${String(err)}` }
}

test('fix1245: non-function drain slot is rejected at construction', () => {
	const store = baseStore()
	store.drainBackendWrites = 'yes'
	assert.equal(codeOf(() => makeAuthStateFromStore(store)), 'config/invalid-auth-store')
})

test('fix1245: throwing drain getter is rejected at construction', () => {
	const store = baseStore()
	Object.defineProperty(store, 'drainBackendWrites', { get() { throw new Error('boom') } })
	assert.equal(codeOf(() => makeAuthStateFromStore(store)), 'config/invalid-auth-store')
})

test('fix1245 control: absent and function drain slots construct', () => {
	const a = makeAuthStateFromStore(baseStore())
	a.dispose()
	const store = baseStore()
	store.drainBackendWrites = async () => {}
	const b = makeAuthStateFromStore(store)
	b.dispose()
})
