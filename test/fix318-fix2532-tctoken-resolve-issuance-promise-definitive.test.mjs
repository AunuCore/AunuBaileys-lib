// fix2532 (HB-1069 addendum 34): a lawful LID inside a
// resolveIssuanceJid Promise carrying a definitive
// refusal field was the issuance target. The resolver
// answer was judged as a value, the Promise carrying it
// was not; it now takes the resolver-failure fallback,
// so issuance names the peer JID itself. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628222@s.whatsapp.net'
const LID = '123456789@lid'
const result = () =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S - 100) }, new Uint8Array([1, 2, 3, 4]))])])
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeManager = (resolveIssuanceJid) => {
	const entries = new Map()
	const issuedTo = []
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		}
	}
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		resolveIssuanceJid,
		query: async (queryNode) => {
			issuedTo.push(queryNode.content[0].content[0].attrs.jid)
			return result()
		}
	})
	return { manager, issuedTo }
}

test('fix2532 control: an issuance resolver Promise with empty error spellings issues to the LID', async () => {
	const { manager, issuedTo } = makeManager(() => definitive(LID, { error: 0, errors: [] }))
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), true)
	assert.deepEqual(issuedTo, [LID])
})

test('fix2532: a definitive issuance resolver Promise falls back to the peer JID', async () => {
	for (const extra of [{ error: 'unresolved' }, { acknowledged: false }, { errors: ['unresolved'] }]) {
		const { manager, issuedTo } = makeManager(() => definitive(LID, extra))
		assert.equal(await manager.issueTcTokenIfNeeded(PEER), true, JSON.stringify(extra))
		assert.deepEqual(issuedTo, [PEER], JSON.stringify(extra))
	}
})

test('fix2532 contrast: an error-only resolver answer falls back the same way', async () => {
	const { manager, issuedTo } = makeManager(async () => ({ error: 'unresolved' }))
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), true)
	assert.deepEqual(issuedTo, [PEER])
})
