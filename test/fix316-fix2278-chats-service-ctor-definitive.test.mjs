// fix2278 (HB-975 addendum 99): a ChatsService port, bus,
// patcher, applyPatch, emit or purge hook carrying a
// definitive refusal field beside its lawful material
// constructed and bound as if issued. Each now takes the
// service/invalid-request verdict an error-only patcher
// takes, before any binding. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const invalidRequest = (err) => err.code === 'service/invalid-request'
const lawfulPort = () => ({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })
const lawfulBus = () => ({ emit: () => {} })
const lawfulPatcher = () => ({ applyPatch: async () => {} })
const lawfulHooks = () => ({ purgeChatSecrets: async () => {} })
const construct = (port = lawfulPort(), bus = lawfulBus(), patcher = lawfulPatcher(), hooks = lawfulHooks()) =>
	new ChatsService(port, bus, patcher, hooks)

test('fix2278 control: lawful port, bus, patcher and hooks construct', () => {
	assert.equal(construct().name, 'chats')
})

test('fix2278 control: an empty error field states nothing', () => {
	const port = lawfulPort()
	port.error = 0
	assert.equal(construct(port).name, 'chats')
})

test('fix2278: a definitive port, bus, patcher or slot refuses construction', () => {
	const portWithError = lawfulPort()
	portWithError.error = 'not issued'
	assert.throws(() => construct(portWithError), invalidRequest)

	const busWithError = lawfulBus()
	busWithError.error = 'not issued'
	assert.throws(() => construct(lawfulPort(), busWithError), invalidRequest)

	const busWithEmitRefusal = lawfulBus()
	busWithEmitRefusal.emit.acknowledged = false
	assert.throws(() => construct(lawfulPort(), busWithEmitRefusal), invalidRequest)

	const patcherWithErrors = lawfulPatcher()
	patcherWithErrors.errors = ['not issued']
	assert.throws(() => construct(lawfulPort(), lawfulBus(), patcherWithErrors), invalidRequest)

	const patcherWithApplyError = lawfulPatcher()
	patcherWithApplyError.applyPatch.error = 'not issued'
	assert.throws(() => construct(lawfulPort(), lawfulBus(), patcherWithApplyError), invalidRequest)

	const hooksWithPurgeError = lawfulHooks()
	hooksWithPurgeError.purgeChatSecrets.error = 'not issued'
	assert.throws(() => construct(lawfulPort(), lawfulBus(), lawfulPatcher(), hooksWithPurgeError), invalidRequest)
})

test('fix2278 contrast: an error-only patcher refuses the same way', () => {
	assert.throws(() => construct(lawfulPort(), lawfulBus(), { error: 'not issued' }), invalidRequest)
})
