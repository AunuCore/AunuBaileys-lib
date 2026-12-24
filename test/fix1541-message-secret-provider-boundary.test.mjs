// fix1541-message-secret-provider-boundary.test.mjs — HB-795
// addendum 113 (batch 3.0.31 item 73): the provider's
// message-secret boundary validated nothing — a malformed
// listIds answer escaped as a raw TypeError, a garbage
// loadMessageSecret answer was coerced into zero/short bytes
// for edit/revoke proofs, and ':'-carrying ids let one
// chat's purge delete another chat's secret through a
// permissive host store. The boundary now judges ids, secret
// shape and store answers like its siblings.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const SECRET32 = new Uint8Array(32).fill(7)

test('control: bundled store round-trip and purge stay exact', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.rememberMessageSecret('chat1', 'm1', SECRET32)
	await provider.rememberMessageSecret('chat1', 'm2', SECRET32)
	await provider.rememberMessageSecret('chat2', 'm1', SECRET32)
	assert.equal((await provider.loadMessageSecret('chat1', 'm1')).length, 32)
	assert.equal(await provider.purgeMessageSecretsForChat('chat1'), 2)
	assert.equal(await provider.loadMessageSecret('chat1', 'm1'), undefined)
	assert.notEqual(await provider.loadMessageSecret('chat2', 'm1'), undefined)
	await assert.rejects(provider.rememberMessageSecret('a:b', 'c', SECRET32), (err) => err.code === 'signal/invalid-record')
})

test('malformed listIds answers refuse structured, never raw TypeError', async () => {
	class BadListStore extends InMemorySignalStore {
		constructor(answer) {
			super()
			this.answer = answer
		}
		async listIds() {
			return this.answer
		}
	}
	for (const answer of [42, [42]]) {
		const provider = new EngineSignalProvider(new BadListStore(answer))
		await assert.rejects(
			provider.purgeMessageSecretsForChat('chat1'),
			(err) => err && err.code === 'signal/corrupt-message-secret',
			`answer ${JSON.stringify(answer)} must refuse structured`
		)
	}
	// Batch 3.1.5 fix2146: a null listIds answer is a definitive
	// store refusal, judged signal/store-failed like sibling slots,
	// no longer read as a corrupt id list.
	const refused = new EngineSignalProvider(new BadListStore(null))
	await assert.rejects(
		refused.purgeMessageSecretsForChat('chat1'),
		(err) => err && err.code === 'signal/store-failed'
	)
})

test('garbage loadMessageSecret answers refuse structured', async () => {
	class BadLoadStore extends InMemorySignalStore {
		constructor(answer) {
			super()
			this.answer = answer
		}
		async loadMessageSecret() {
			return this.answer
		}
	}
	for (const answer of [32, 'abc', new Uint8Array(16).fill(9)]) {
		const provider = new EngineSignalProvider(new BadLoadStore(answer))
		await assert.rejects(
			provider.loadMessageSecret('chat1', 'm1'),
			(err) => err && err.code === 'signal/corrupt-message-secret'
		)
	}
})

test('ids and secret are judged before a permissive store sees them', async () => {
	class ColonStore extends InMemorySignalStore {
		constructor() {
			super()
			this.map = new Map()
		}
		async saveMessageSecret(chatId, messageId, secret) {
			this.map.set(`${chatId}:${messageId}`, new Uint8Array(secret))
		}
		async loadMessageSecret(chatId, messageId) {
			const found = this.map.get(`${chatId}:${messageId}`)
			return found === undefined ? undefined : new Uint8Array(found)
		}
		async removeMessageSecret(chatId, messageId) {
			this.map.delete(`${chatId}:${messageId}`)
		}
		async listIds(type) {
			return type === 'message-secret' ? [...this.map.keys()] : []
		}
	}
	const provider = new EngineSignalProvider(new ColonStore())
	await assert.rejects(provider.rememberMessageSecret('a:b', 'c', SECRET32), (err) => err.code === 'signal/invalid-record')
	await assert.rejects(provider.rememberMessageSecret('a', 'x', new Uint8Array(16)), (err) => err.code === 'signal/invalid-record')
	await provider.rememberMessageSecret('a', 'x', SECRET32)
	await provider.rememberMessageSecret('ab', 'y', SECRET32)
	assert.equal(await provider.purgeMessageSecretsForChat('a'), 1, 'purge removes only its own chat')
	assert.notEqual(await provider.loadMessageSecret('ab', 'y'), undefined)
	await assert.rejects(provider.purgeMessageSecretsForChat('a:b'), (err) => err.code === 'signal/invalid-record')
})
