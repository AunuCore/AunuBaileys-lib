// fix1523 — HB-1043 addendum 50: the shared auth-state
// chains lived in a per-module-copy WeakMap, so an ESM
// instance and a CJS instance over one backend each
// kept their own epoch — a save from one copy landed
// after the other copy's clearAll and resurrected
// cleared records. The registry now rides the backend
// under a global-registry symbol both copies share.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const require = createRequire(import.meta.url)
const cjs = require('../dist/cjs/store/auth-state.js')

const makeBackend = () => {
	const map = new Map()
	let gate = null
	return {
		map,
		setGate(g) {
			gate = g
		},
		get: async (k) => map.get(k),
		set: (k, v) => (gate && k.endsWith('registration-id') ? gate.promise.then(() => { map.set(k, v) }) : (map.set(k, v), Promise.resolve())),
		delete: async (k) => {
			map.delete(k)
		},
		list: async (p) => [...map.keys()].filter((k) => k.startsWith(p))
	}
}

test('control: same-copy sibling clearAll refuses the in-flight save', async () => {
	const backend = makeBackend()
	const a = makeAuthStateFromStore(backend)
	const b = makeAuthStateFromStore(backend)
	try {
		let release
		backend.setGate({ promise: new Promise((r) => { release = r }) })
		const saveP = a.signalStore.saveRegistrationId(111)
		saveP.catch(() => {})
		const clearP = b.clearAll()
		clearP.catch(() => {})
		await new Promise((r) => setImmediate(r))
		release()
		await clearP
		assert.equal((await b.signalStore.loadRegistrationId()) ?? null, null)
	} finally {
		a.dispose()
		b.dispose()
	}
})

test('dual-copy: CJS save in flight does not survive the ESM clearAll', async () => {
	const backend = makeBackend()
	const cjsAuth = cjs.makeAuthStateFromStore(backend)
	const esmAuth = makeAuthStateFromStore(backend)
	try {
		let release
		backend.setGate({ promise: new Promise((r) => { release = r }) })
		const saveP = cjsAuth.signalStore.saveRegistrationId(111)
		saveP.catch(() => {})
		await new Promise((r) => setImmediate(r))
		const clearP = esmAuth.clearAll()
		clearP.catch(() => {})
		release()
		await clearP
		await saveP.catch(() => {})
		assert.equal((await esmAuth.signalStore.loadRegistrationId()) ?? null, null)
	} finally {
		cjsAuth.dispose()
		esmAuth.dispose()
	}
})
