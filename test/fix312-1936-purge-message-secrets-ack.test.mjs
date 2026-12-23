// fix1936 (HB-1015 addendum 81): purgeMessageSecretsForChat
// counted every remove toward its returned total without
// judging the ack, so false/null answers reported a full
// purge over records that all remained. Closed by the
// chunk-1 callSlot write-ack root (fix1851); this pins the
// count outcome. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'
const secret = (fill) => new Uint8Array(32).fill(fill)

for (const ack of [false, null]) {
	test(`fix1936: remove acks of ${String(ack)} refuse the purge, no count lie`, async () => {
		const inner = new InMemorySignalStore()
		await inner.saveMessageSecret(CHAT, 'M1', secret(7))
		await inner.saveMessageSecret(CHAT, 'M2', secret(8))
		const store = new Proxy(inner, {
			get(target, prop) {
				if (prop === 'removeMessageSecret') return async () => ack
				const value = target[prop]
				return typeof value === 'function' ? value.bind(target) : value
			}
		})
		const provider = new EngineSignalProvider(store)
		await assert.rejects(provider.purgeMessageSecretsForChat(CHAT), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await inner.loadMessageSecret(CHAT, 'M1'), secret(7))
		assert.deepEqual(await inner.loadMessageSecret(CHAT, 'M2'), secret(8))
	})
}

test('fix1936 control: a removing store purges and counts both', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.rememberMessageSecret(CHAT, 'M1', secret(7))
	await provider.rememberMessageSecret(CHAT, 'M2', secret(8))
	assert.equal(await provider.purgeMessageSecretsForChat(CHAT), 2)
	assert.equal(await provider.loadMessageSecret(CHAT, 'M1'), undefined)
})
