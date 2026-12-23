// fix321-chatstate-from-canonical.test.mjs — HB-795 add. 42.
// The outbound chatstate carried `from` as the verbatim creds id:
// a device-form own id departed uncanonicalized while the target
// and the self-echo were already canonical.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PresenceService } from '../dist/esm/services/index.js'

test('HB-795 add. 42: chatstate from departs in canonical spelling', async () => {
	const sent = []
	const port = {
		onNode: () => () => {},
		sendNode: (node) => { sent.push(node) }, // fix2030: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: '628111:5@s.whatsapp.net' } })
	}
	const service = new PresenceService(port)
	await service.sendPresenceUpdate('composing', '628222@s.whatsapp.net')
	assert.equal(sent.length, 1)
	assert.equal(sent[0].attrs.from, '628111@s.whatsapp.net')
	assert.equal(sent[0].attrs.to, '628222@s.whatsapp.net')
})

test('HB-795 add. 42 control: a canonical own id departs unchanged', async () => {
	const sent = []
	const port = {
		onNode: () => () => {},
		sendNode: (node) => { sent.push(node) }, // fix2030: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const service = new PresenceService(port)
	await service.sendPresenceUpdate('paused', '628222@s.whatsapp.net')
	assert.equal(sent[0].attrs.from, '628111@s.whatsapp.net')
})
