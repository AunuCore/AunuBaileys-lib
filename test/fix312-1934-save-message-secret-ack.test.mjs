// fix1934 (HB-1015 addendum 79): a saveMessageSecret
// false/null ack let rememberMessageSecret resolve over a
// secret that never landed. Closed by the chunk-1 callSlot
// write-ack root (fix1851); this pins the retention
// outcome. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
const secret = (fill) => new Uint8Array(32).fill(fill)

for (const ack of [false, null]) {
	test(`fix1934: a saveMessageSecret ack of ${String(ack)} refuses store-failed`, async () => {
		const inner = new InMemorySignalStore()
		const store = new Proxy(inner, {
			get(target, prop) {
				if (prop === 'saveMessageSecret') return async () => ack
				const value = target[prop]
				return typeof value === 'function' ? value.bind(target) : value
			}
		})
		const provider = new EngineSignalProvider(store)
		await assert.rejects(provider.rememberMessageSecret(CHAT, 'M1', secret(7)), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadMessageSecret(CHAT, 'M1'), undefined)
	})
}

test('fix1934 control: a storing store retains the secret', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	assert.deepEqual(await provider.loadMessageSecret(CHAT, 'M1'), secret(7))
})
