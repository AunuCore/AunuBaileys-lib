// fix321-presence-target-binding.test.mjs — HB-849 add. 13.
// canonicalPresenceTarget: the bare-digit branch had no 32-digit cap
// and the group branch no segment-count cap, so ghost targets
// departed while the parsed spelling of the same target refused.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PresenceService } from '../dist/esm/services/index.js'

const makeService = () => {
	const sent = []
	const port = {
		onNode: () => () => {},
		sendNode: (node) => { sent.push(node) }, // fix2030: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	return { service: new PresenceService(port), sent }
}

const isInvalidRequest = (err) => err && err.code === 'service/invalid-request'

test('HB-849 add. 13: a bare 100-digit chatstate target is refused', async () => {
	const { service, sent } = makeService()
	await assert.rejects(() => service.sendPresenceUpdate('composing', '1'.repeat(100)), isInvalidRequest)
	assert.equal(sent.length, 0)
})

test('HB-849 add. 13: a bare 50-digit subscribe target is refused', async () => {
	const { service, sent } = makeService()
	await assert.rejects(() => service.presenceSubscribe('9'.repeat(50)), isInvalidRequest)
	assert.equal(sent.length, 0)
})

test('HB-849 add. 13: group targets with more than two segments are refused', async () => {
	const { service, sent } = makeService()
	await assert.rejects(() => service.sendPresenceUpdate('composing', '123-456-789@g.us'), isInvalidRequest)
	await assert.rejects(() => service.sendPresenceUpdate('composing', '1-2-3-4@g.us'), isInvalidRequest)
	assert.equal(sent.length, 0)
})

test('HB-849 add. 13 controls: valid bare, parsed and two-segment group targets depart canonically', async () => {
	const { service, sent } = makeService()
	await service.sendPresenceUpdate('composing', '628222')
	assert.equal(sent.at(-1).attrs.to, '628222@s.whatsapp.net')
	await service.sendPresenceUpdate('composing', '123-456@g.us')
	assert.equal(sent.at(-1).attrs.to, '123-456@g.us')
	await service.sendPresenceUpdate('composing', '120363123456789012@g.us')
	assert.equal(sent.at(-1).attrs.to, '120363123456789012@g.us')
	await assert.rejects(() => service.sendPresenceUpdate('composing', `${'1'.repeat(100)}@s.whatsapp.net`), isInvalidRequest)
})
