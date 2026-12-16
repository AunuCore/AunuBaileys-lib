// Fix 3.0.26 regression tests, cluster B6-content item 45
// (HB-737 addendum 8): a leading-zero chat spelling
// ('00628222@…') reached the builder's sender port, the PDO
// resend keys and the broadcast device list verbatim, so
// one peer held two identities across surfaces and keys
// enumerated under the padded spelling matched no stored
// record. Each site now canonicalises: leading zeros drop
// per digit segment, the device suffix stays.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { validateBroadcastJidList, validateBroadcastListDevices } from '../dist/esm/services/relay-extras.js'

test('HB-737 add.8: the builder hands the sender the canonical target', async () => {
	const sentTo = []
	const sender = {
		send: async (jid) => {
			sentTo.push(jid)
			return {}
		}
	}
	const builder = new ButtonBuilder(sender).setBody('hi').addReply('OK', 'ok1')
	await builder.send('00628222:4@s.whatsapp.net')
	assert.deepEqual(sentTo, ['628222:4@s.whatsapp.net'])

	await builder.send('00628111-001234@g.us')
	assert.deepEqual(sentTo, ['628222:4@s.whatsapp.net', '628111-1234@g.us'])
})

test('HB-737 add.8: PDO resend keys name the canonical chat and participant', () => {
	const keys = buildPdoResendKeys({
		targetId: 'MSG1',
		targetRemoteJid: '00628222@s.whatsapp.net',
		targetParticipant: '00628333:2@s.whatsapp.net',
		ownJids: ['628333@s.whatsapp.net']
	})
	assert.ok(keys.length > 0)
	for (const key of keys) {
		assert.equal(key.remoteJid, '628222@s.whatsapp.net')
		assert.equal(key.participant, '628333:2@s.whatsapp.net')
	}

	// The padded participant still matches the canonical own
	// identity, so the direction computes fromMe.
	assert.equal(keys[0].fromMe, true)

	const groupKeys = buildPdoResendKeys({ targetId: 'MSG1', targetRemoteJid: '00628111-001234@g.us', targetFromMe: true })
	assert.deepEqual(
		groupKeys.map((key) => key.remoteJid),
		['628111-1234@g.us']
	)
})

test('HB-737 add.8: broadcast devices canonicalise per device, lists per list', () => {
	assert.deepEqual(
		validateBroadcastListDevices(['00628111:3@s.whatsapp.net', '628111:3@s.whatsapp.net', '628111:4@s.whatsapp.net']),
		['628111:3@s.whatsapp.net', '628111:4@s.whatsapp.net'],
		'a padded device and its canonical form are one device; distinct devices stay distinct'
	)
	assert.deepEqual(validateBroadcastJidList(['00628111@broadcast', '628111@broadcast']), ['628111@broadcast'])
})
