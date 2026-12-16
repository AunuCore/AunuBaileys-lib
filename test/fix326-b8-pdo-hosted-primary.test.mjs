// fix326-b8-pdo-hosted-primary.test.mjs — HB-1063
// addendum 3 (batch 3.0.26 item 159): isSameUser compared
// servers verbatim, so a genuine PDO response from the
// primary spelled '123@hosted' was discarded as
// non-primary when the account's own JIDs carried the
// plain form — the placeholder neither recovered nor
// became unrecoverable. Identity equality now folds the
// hosted/plain server classes and strips leading zeros.
// Fails when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildPdoResendKeys, isPdoResponseFromPrimary } from '../dist/esm/services/pdo-resend.js'

test('HB-1063 add.3: a hosted-spelled primary response is recognised', () => {
	assert.equal(isPdoResponseFromPrimary('628111@hosted', ['628111@s.whatsapp.net']), true)
	assert.equal(isPdoResponseFromPrimary('628111@hosted.lid', ['628111@lid']), true)
	assert.equal(isPdoResponseFromPrimary('0628111@hosted', ['628111@s.whatsapp.net']), true)
})

test('HB-1063 add.3 control: a different peer stays non-primary', () => {
	assert.equal(isPdoResponseFromPrimary('628999@hosted', ['628111@s.whatsapp.net']), false)
	assert.equal(isPdoResponseFromPrimary('628111@lid', ['628111@s.whatsapp.net']), false)
})

test('HB-1063 add.3: resend keys canonicalise the hosted spelling', () => {
	const keys = buildPdoResendKeys({
		targetId: 'MSG1',
		targetRemoteJid: '628111@hosted',
		ownJids: ['628222@s.whatsapp.net']
	})
	assert.ok(keys.length > 0)
	assert.ok(
		keys.every((key) => key.remoteJid === undefined || !key.remoteJid.endsWith('@hosted')),
		JSON.stringify(keys)
	)
	assert.ok(keys.some((key) => key.remoteJid === '628111@s.whatsapp.net'), JSON.stringify(keys))
})
