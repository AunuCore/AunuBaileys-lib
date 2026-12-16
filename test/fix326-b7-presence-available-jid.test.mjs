// fix326-b7-presence-available-jid — batch 3.0.26 item
// 113 (HB-729 addendum 41): sendPresenceUpdate
// ('available', jid) silently ignored the jid and sent
// a global presence. A targeted global presence now
// refuses. Trials fail without the fix; controls pin
// the untargeted global send and targeted chatstates.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

class FakePort {
	constructor() {
		this.sent = []
	}

	sendNode(sent) {
		this.sent.push(sent)
	}

	onNode() {
		return () => {}
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' } }
	}
}

test('item 113: available/unavailable with a jid refuse and send nothing', async () => {
	const port = new FakePort()
	const presence = new PresenceService(port, new TypedBus())
	await assert.rejects(() => presence.sendPresenceUpdate('available', '628222@s.whatsapp.net'), hasCode('service/invalid-request'))
	await assert.rejects(() => presence.sendPresenceUpdate('unavailable', '628222@s.whatsapp.net'), hasCode('service/invalid-request'))
	assert.equal(port.sent.length, 0)
	presence.dispose()
})

test('item 113: controls — global available and targeted chatstate still send', async () => {
	const port = new FakePort()
	const presence = new PresenceService(port, new TypedBus())
	await presence.sendPresenceUpdate('available')
	await presence.sendPresenceUpdate('composing', '628222@s.whatsapp.net')
	assert.equal(port.sent.length, 2)
	assert.equal(port.sent[0].attrs.to, undefined)
	assert.equal(port.sent[1].attrs.to, '628222@s.whatsapp.net')
	presence.dispose()
})
