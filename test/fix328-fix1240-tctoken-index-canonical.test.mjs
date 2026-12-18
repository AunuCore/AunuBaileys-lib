// fix1240 (HB-1069 add. 7): the tc-token index kept raw non-canonical
// entries beside their canonical twin — two slots for one peer.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW = 1766000000
const result = {
	tag: 'iq', attrs: { type: 'result' },
	content: [{
		tag: 'tokens', attrs: {}, content: [{
			tag: 'token', attrs: { t: String(NOW), type: 'trusted_contact' }, content: new Uint8Array([9, 9])
		}]
	}]
}
const runWithSeed = async (seed) => {
	const map = new Map()
	map.set('tctoken:__index', JSON.stringify(seed))
	const store = { get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v) } }
	const mgr = new TcTokenManager({ store, now: () => NOW * 1000 })
	await mgr.storeTcTokenFromResult(result, '628111@s.whatsapp.net')
	return JSON.parse(map.get('tctoken:__index'))
}

test('fix1240: a device-form legacy entry canonicalises to one slot', async () => {
	assert.deepEqual(await runWithSeed(['628111:5@s.whatsapp.net']), ['628111@s.whatsapp.net'])
})

test('fix1240 control: a canonical seed stays one entry', async () => {
	assert.deepEqual(await runWithSeed(['628111@s.whatsapp.net']), ['628111@s.whatsapp.net'])
})
