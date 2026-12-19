// fix1371 (HB-1069 addendum 10): the tc-token canonical
// address kept the server verbatim, so a hosted peer and
// its plain form were two different storage/binding
// identities. An issuance answer naming the same peer in
// hosted form was discarded by the addendum-6 binding as
// another peer, and a token stored under the hosted form
// was unreadable from the plain form. The canonical
// address now folds hosted into its plain class.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_S = 1_814_401_000
const PLAIN = '628111@s.whatsapp.net'
const HOSTED = '628111@hosted'
const LID = '999111@lid'
const HOSTED_LID = '999111@hosted.lid'
const OTHER_HOSTED = '628222@hosted'

const mkStore = () => {
	const map = new Map()
	return { map, get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v) } }
}
const tokenResult = (jidAttr) => ({
	tag: 'iq', attrs: { type: 'result' },
	content: [{
		tag: 'tokens', attrs: {}, content: [{
			tag: 'token',
			attrs: { ...(jidAttr !== undefined ? { jid: jidAttr } : {}), t: String(NOW_S), type: 'trusted_contact' },
			content: new Uint8Array([1, 2, 3, 4])
		}]
	}]
})

test('fix1371: a token node naming the hosted form binds to the plain fallback', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(HOSTED), PLAIN), true)
	assert.notEqual(await mgr.readTcToken(PLAIN), undefined)
	assert.notEqual(await mgr.readTcToken(HOSTED), undefined)
})

test('fix1371: a token stored under the hosted fallback reads back from the plain form', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(HOSTED), HOSTED), true)
	assert.notEqual(await mgr.readTcToken(PLAIN), undefined)
	assert.notEqual(await mgr.readTcToken(HOSTED), undefined)
})

test('fix1371: the hosted LID form folds into the plain LID form', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(HOSTED_LID), LID), true)
	assert.notEqual(await mgr.readTcToken(LID), undefined)
	assert.notEqual(await mgr.readTcToken(HOSTED_LID), undefined)
	const mgr2 = new TcTokenManager({ store: mkStore(), now: () => NOW_S * 1000 })
	assert.equal(await mgr2.storeTcTokenFromResult(tokenResult(LID), HOSTED_LID), true)
	assert.notEqual(await mgr2.readTcToken(LID), undefined)
})

test('fix1371 control: a hosted form of a different peer is still discarded', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(OTHER_HOSTED), PLAIN), false)
	assert.equal(await mgr.readTcToken(PLAIN), undefined)
	assert.equal(await mgr.readTcToken('628222@s.whatsapp.net'), undefined)
})

test('fix1371 control: plain same-peer and device forms still store', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult('628111:3@hosted'), PLAIN), true)
	assert.notEqual(await mgr.readTcToken(PLAIN), undefined)
})
