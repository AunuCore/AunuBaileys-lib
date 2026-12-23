// fix311-1789 — HB-1069 addendum 24: a corrupt (non-base64)
// youngest token entry won the cross-form merge, failed to
// decode, and the clear path blanked the valid older entry
// on the other form. Corrupt tokens now read as absent at
// decode, like every other malformed field. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_S = 1_800_000_000
const PN = '628111@s.whatsapp.net'
const LID = '987654@lid'

test('fix1789: a corrupt youngest entry does not destroy the valid older token', async () => {
	const validToken = Buffer.from(new Uint8Array([9, 9, 9])).toString('base64')
	const map = new Map([
		[`tctoken:${PN}`, JSON.stringify({ token: '!!!not-base64!!!', timestamp: NOW_S, senderTimestamp: NOW_S })],
		[`tctoken:${LID}`, JSON.stringify({ token: validToken, timestamp: NOW_S - 10, senderTimestamp: NOW_S - 10 })]
	])
	const store = {
		async get(key) {
			return map.get(key)
		},
		async set(key, value) {
			map.set(key, value)
		}
	}
	const manager = new TcTokenManager({
		store,
		now: () => NOW_S * 1000,
		resolveStorageJid: (jid) => jid,
		resolveIssuanceJid: (jid, toLid) => (jid === PN && toLid ? LID : undefined)
	})
	const read = await manager.readTcToken(PN)
	assert.equal(read?.token[0], 9, 'the valid older token stays readable')
	assert.equal(read?.timestamp, NOW_S - 10)
	const second = await manager.readTcToken(PN)
	assert.equal(second?.token[0], 9, 'and survives the next read')
	assert.notEqual(map.get(`tctoken:${LID}`), '{}', 'the valid form is not blanked')
})
