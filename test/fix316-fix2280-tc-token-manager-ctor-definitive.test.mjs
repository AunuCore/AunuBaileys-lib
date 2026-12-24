// fix2280 (HB-1069 addendum 30): a TcTokenManager store,
// get, set, query, now or resolver carrying a definitive
// refusal field beside its lawful material constructed,
// bound, and read tokens as if issued. Each now takes the
// service/invalid-request verdict an error-only store
// takes, before any binding. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const PEER = '628111@s.whatsapp.net'
const invalidRequest = (err) => err.code === 'service/invalid-request'
const lawfulDeps = () => ({
	store: {
		get: async () => undefined,
		set: async () => {}
	},
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
	now: () => 1_700_000_000_000,
	resolveStorageJid: (jid) => jid,
	resolveIssuanceJid: (jid) => jid
})

test('fix2280 control: lawful deps construct and read as absent', async () => {
	const manager = new TcTokenManager(lawfulDeps())
	assert.equal(await manager.readTcToken(PEER), undefined)
})

test('fix2280 control: an empty error field states nothing', () => {
	const deps = lawfulDeps()
	deps.store.error = 0
	assert.ok(new TcTokenManager(deps) instanceof TcTokenManager)
})

test('fix2280: a definitive store or slot refuses construction', () => {
	const storeWithError = lawfulDeps()
	storeWithError.store.error = 'not issued'
	assert.throws(() => new TcTokenManager(storeWithError), invalidRequest)

	const getWithError = lawfulDeps()
	getWithError.store.get.error = 'not issued'
	assert.throws(() => new TcTokenManager(getWithError), invalidRequest)

	const setUnacknowledged = lawfulDeps()
	setUnacknowledged.store.set.acknowledged = false
	assert.throws(() => new TcTokenManager(setUnacknowledged), invalidRequest)

	const queryWithErrors = lawfulDeps()
	queryWithErrors.query.errors = ['not issued']
	assert.throws(() => new TcTokenManager(queryWithErrors), invalidRequest)

	const nowWithError = lawfulDeps()
	nowWithError.now.error = 'not issued'
	assert.throws(() => new TcTokenManager(nowWithError), invalidRequest)

	const storageResolverWithError = lawfulDeps()
	storageResolverWithError.resolveStorageJid.error = 'not issued'
	assert.throws(() => new TcTokenManager(storageResolverWithError), invalidRequest)

	const issuanceResolverUnacknowledged = lawfulDeps()
	issuanceResolverUnacknowledged.resolveIssuanceJid.acknowledged = false
	assert.throws(() => new TcTokenManager(issuanceResolverUnacknowledged), invalidRequest)
})

test('fix2280 contrast: an error-only store refuses the same way', () => {
	const deps = lawfulDeps()
	deps.store = { error: 'not issued' }
	assert.throws(() => new TcTokenManager(deps), invalidRequest)
})
