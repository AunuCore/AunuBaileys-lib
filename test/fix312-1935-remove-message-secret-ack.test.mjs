// fix1935 (HB-1015 addendum 80): a removeMessageSecret
// false/null ack let forgetMessageSecret resolve over a
// secret that stayed loadable past its revoke. Closed by
// the chunk-1 callSlot write-ack root (fix1851); this pins
// the forget outcome. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
const secret = (fill) => new Uint8Array(32).fill(fill)

for (const ack of [false, null]) {
	test(`fix1935: a removeMessageSecret ack of ${String(ack)} refuses store-failed`, async () => {
		const inner = new InMemorySignalStore()
		await inner.saveMessageSecret(CHAT, 'M1', secret(7))
		const store = new Proxy(inner, {
			get(target, prop) {
				if (prop === 'removeMessageSecret') return async () => ack
				const value = target[prop]
				return typeof value === 'function' ? value.bind(target) : value
			}
		})
		const provider = new EngineSignalProvider(store)
		await assert.rejects(provider.forgetMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await inner.loadMessageSecret(CHAT, 'M1'), secret(7), 'the record the ack refused to remove stands')
	})
}

test('fix1935 control: a removing store forgets the secret', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	await provider.forgetMessageSecret(CHAT, 'M1')
	assert.equal(await provider.loadMessageSecret(CHAT, 'M1'), undefined)
})
