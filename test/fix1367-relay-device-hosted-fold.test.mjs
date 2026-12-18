// fix1367-relay-device-hosted-fold.test.mjs — HB-858
// addendum 26 (batch 3.0.29 item 100): canonicalDeviceJid
// folded leading zeros but not the hosted spellings, so one
// device named in its hosted form and its plain form
// validated as two devices and drew two distributions. The
// hosted forms now fold onto their plain class twins, the
// device suffix staying. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { validateBroadcastListDevices } from '../dist/esm/services/relay-extras.js'

test('fix1367: one device in hosted and plain spellings validates once', () => {
	const devices = validateBroadcastListDevices(['123:5@hosted', '123:5@s.whatsapp.net'])
	assert.deepEqual(devices, ['123:5@s.whatsapp.net'], 'the hosted spelling folds onto the plain device')
})

test('fix1367: hosted.lid folds onto lid, distinct devices stay distinct', () => {
	const devices = validateBroadcastListDevices(['456:2@hosted.lid', '456:2@lid', '456:3@hosted.lid', '789:1@hosted'])
	assert.deepEqual(devices, ['456:2@lid', '456:3@lid', '789:1@s.whatsapp.net'])
})

test('fix1367: the leading-zero fold still applies beside the hosted fold', () => {
	const devices = validateBroadcastListDevices(['00123:5@hosted', '123:5@s.whatsapp.net'])
	assert.deepEqual(devices, ['123:5@s.whatsapp.net'])
})
