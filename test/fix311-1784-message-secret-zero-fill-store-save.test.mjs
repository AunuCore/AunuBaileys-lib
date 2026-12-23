// fix311-1784 — HB-795 addendum 127: direct store saves
// accepted zero/erased-fill secrets the provider refuses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'

test('store refuses zero and erased fills without overwriting a good secret', async () => {
	const store = new InMemorySignalStore()
	const good = new Uint8Array(32).fill(7)
	await store.saveMessageSecret(CHAT, 'M1', good)
	await assert.rejects(
		() => store.saveMessageSecret(CHAT, 'M1', new Uint8Array(32)),
		(err) => err.code === 'signal/invalid-record'
	)
	await assert.rejects(
		() => store.saveMessageSecret(CHAT, 'M1', new Uint8Array(32).fill(0xff)),
		(err) => err.code === 'signal/invalid-record'
	)
	assert.deepEqual(await store.loadMessageSecret(CHAT, 'M1'), good)
})
