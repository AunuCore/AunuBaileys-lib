// fix323-presence-self-identity-binding.test.mjs — batch 3.0.23
// item 35 (HB-849 addendum 23): the outbound presence identity
// was bound only by a blank check, so a ghost me.id ('123@g.us')
// departed as the chatstate from. snapshotIdentity now binds
// me.id to the user domains like the inbound sender. Trials fail
// without the fix; controls pin canonicalisable spellings.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PresenceService } from '../dist/esm/services/presence.js'

const PEER = '628222@s.whatsapp.net'
const hasCode = (code) => (err) => err && err.code === code

const makeService = (meId) => {
	const sent = []
	const port = {
		onNode() {
			return () => {}
		},
		sendNode(node) {
			sent.push(node)
		},
		creds() {
			return { me: { id: meId, name: 'Tester' } }
		}
	}
	return { service: new PresenceService(port, { emit() {} }), sent }
}

test('item 35: a ghost me.id refuses both presence shapes and sends nothing', async () => {
	for (const ghost of ['123@g.us', '123@newsletter', 'abc@s.whatsapp.net', '628111@broadcast']) {
		const { service, sent } = makeService(ghost)
		await assert.rejects(service.sendPresenceUpdate('available'), hasCode('service/not-authenticated'), ghost)
		await assert.rejects(service.sendPresenceUpdate('composing', PEER), hasCode('service/not-authenticated'), ghost)
		assert.equal(sent.length, 0, ghost)
	}
})

test('item 35 control: a canonicalisable own id still sends, canonicalised', async () => {
	const { service, sent } = makeService('628111:5@s.whatsapp.net')
	await service.sendPresenceUpdate('composing', PEER)
	assert.equal(sent[0].attrs.from, '628111@s.whatsapp.net')
	const lid = makeService('628555@lid')
	await lid.service.sendPresenceUpdate('available')
	assert.equal(lid.sent.length, 1)
})
