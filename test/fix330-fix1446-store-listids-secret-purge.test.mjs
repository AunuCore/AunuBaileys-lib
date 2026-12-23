// fix330-fix1446 — HB-795 addendum 93: the ids-only
// enumeration per key type (listIds) and the message-secret
// chat purge were unallocated in v3. The store contract now
// enumerates ids per type — 'sender-key' answering current
// slots only, the `peer-previous:` fallback prefix its own
// type — and a stored message-secret slot retains 32-byte
// secrets per (chat, message). The provider purges a chat's
// secrets through the enumeration, and ChatsService invokes
// the purge hook after a clear/delete patch lands.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const CHAT_A = '628111@s.whatsapp.net'
const CHAT_B = '628222@s.whatsapp.net'
const secret = (byte) => new Uint8Array(32).fill(byte)

test('HB-795 add. 93: listIds enumerates ids per type with sender-key prefix disambiguation', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.generatePreKeys(10, 2)
	await provider.generateSignedPreKey(7)

	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const GROUP = '120363000000000000@g.us'
	const created = await sender.createGroupSession(GROUP)
	await provider.processGroupDistribution(GROUP, '6284002', created.distributionMessage)
	// A fallback slot beside the current one.
	const [currentKey] = await store.senderKeyStateKeys()
	const current = await store.loadSenderKeyState(currentKey)
	const fallbackKey = currentKey.replace('peer:', 'peer-previous:')
	await store.saveSenderKeyState(fallbackKey, current)

	const preKeyIds = await store.listIds('pre-key')
	assert.ok(preKeyIds.includes('10') && preKeyIds.includes('11'), 'minted pre-key ids enumerate (beside the bootstrap seed batch)')
	assert.ok(preKeyIds.every((id) => /^\d+$/.test(id)), 'numeric types answer canonical decimal strings')
	assert.ok((await store.listIds('signed-pre-key')).includes('7'))
	assert.deepEqual(await store.listIds('sender-key'), [currentKey], 'current slots only — the fallback prefix does not leak in')
	assert.deepEqual(await store.listIds('sender-key-previous'), [fallbackKey])
	assert.deepEqual(await store.listIds('message-secret'), [])
})

test('HB-795 add. 93: message secrets round-trip and purge per chat', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.rememberMessageSecret(CHAT_A, 'M1', secret(1))
	await provider.rememberMessageSecret(CHAT_A, 'M2', secret(2))
	await provider.rememberMessageSecret(CHAT_B, 'M1', secret(3))

	assert.deepEqual(await provider.loadMessageSecret(CHAT_A, 'M1'), secret(1))
	assert.deepEqual((await store.listIds('message-secret')).sort(), [`${CHAT_A}:M1`, `${CHAT_A}:M2`, `${CHAT_B}:M1`].sort())

	const removed = await provider.purgeMessageSecretsForChat(CHAT_A)
	assert.equal(removed, 2)
	assert.equal(await provider.loadMessageSecret(CHAT_A, 'M1'), undefined)
	assert.equal(await provider.loadMessageSecret(CHAT_A, 'M2'), undefined)
	assert.deepEqual(await provider.loadMessageSecret(CHAT_B, 'M1'), secret(3), 'the other chat keeps its secrets')
	assert.equal(await provider.purgeMessageSecretsForChat(CHAT_A), 0, 'the purge is idempotent')
})

test('HB-795 add. 93: a non-32-byte secret refuses at the store boundary', async () => {
	const store = new InMemorySignalStore()
	await assert.rejects(() => store.saveMessageSecret(CHAT_A, 'M1', new Uint8Array(16)), /32|byte/)
	await assert.rejects(() => store.saveMessageSecret('bad:chat', 'M1', secret(1)), /":"/)
})

test('HB-795 add. 93: ChatsService purges secrets after clear and delete patches', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.rememberMessageSecret(CHAT_A, 'M1', secret(1))
	await provider.rememberMessageSecret(CHAT_B, 'M1', secret(3))

	const patches = []
	const patcher = {
		applyPatch: async (spec) => {
			patches.push(spec)
		},
		dispose: () => {}
	}
	const port = { query: async () => undefined, sendNode: () => {}, onNode: () => () => {} }
	const chats = new ChatsService(port, undefined, patcher, {
		purgeChatSecrets: async (chatId) => { await provider.purgeMessageSecretsForChat(chatId) } // fix1993: void ack; the purge count number is a refused primitive ack
	})
	chats.start()

	await chats.clearChat(CHAT_A)
	assert.equal(await provider.loadMessageSecret(CHAT_A, 'M1'), undefined, 'clear purged the chat secrets')
	assert.deepEqual(await provider.loadMessageSecret(CHAT_B, 'M1'), secret(3))

	await chats.deleteChat(CHAT_B)
	assert.equal(await provider.loadMessageSecret(CHAT_B, 'M1'), undefined, 'delete purged the chat secrets')
	assert.equal(patches.length, 2, 'both patches landed')
	chats.dispose()
})

test('HB-795 add. 93: without the hook, clear/delete behave as before', async () => {
	const patches = []
	const patcher = {
		applyPatch: async (spec) => {
			patches.push(spec)
		},
		dispose: () => {}
	}
	const port = { query: async () => undefined, sendNode: () => {}, onNode: () => () => {} }
	const chats = new ChatsService(port, undefined, patcher)
	chats.start()
	await chats.clearChat(CHAT_A)
	assert.equal(patches.length, 1)
	chats.dispose()
})
