// fix1238 (HB-1069 add. 6): an issuance result whose token node names
// peer B was stored under fallback peer A. The node jid binds the token.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW = 1766000000
const A = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const mkStore = () => {
	const map = new Map()
	return { map, get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v) } }
}
const tokenResult = (jidAttr) => ({
	tag: 'iq', attrs: { type: 'result' },
	content: [{
		tag: 'tokens', attrs: {}, content: [{
			tag: 'token',
			attrs: { ...(jidAttr !== undefined ? { jid: jidAttr } : {}), t: String(NOW), type: 'trusted_contact' },
			content: new Uint8Array([1, 2, 3, 4])
		}]
	}]
})

test('fix1238: a token naming another peer is not stored under the fallback', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(B), A), false)
	assert.equal(await mgr.readTcToken(A), undefined)
	assert.equal(await mgr.readTcToken(B), undefined)
})

test('fix1238 control: same-peer and absent jid still store', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(A), A), true)
	assert.notEqual(await mgr.readTcToken(A), undefined)
	const mgr2 = new TcTokenManager({ store: mkStore(), now: () => NOW * 1000 })
	assert.equal(await mgr2.storeTcTokenFromResult(tokenResult(undefined), A), true)
	assert.notEqual(await mgr2.readTcToken(A), undefined)
})

test('fix1238 control: a device-form jid of the same peer binds through storage resolution', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult('628111:5@s.whatsapp.net'), A), true)
	assert.notEqual(await mgr.readTcToken(A), undefined)
})
