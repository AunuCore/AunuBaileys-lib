// fix311-1811 — HB-858 addendum 29: canonicalDeviceJid kept an
// explicit device-0 suffix, so the bare primary device and its
// :0/:00 spellings validated as distinct broadcast-list
// devices. Device 0 now folds onto the bare spelling.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { validateBroadcastListDevices } from '../dist/esm/services/relay-extras.js'

test('fix1811: bare and device-0 spellings are one primary device', () => {
	const devices = validateBroadcastListDevices([
		'628222@s.whatsapp.net',
		'628222:0@s.whatsapp.net',
		'628222:00@s.whatsapp.net',
		'628222:5@s.whatsapp.net',
		'628222:05@s.whatsapp.net'
	])
	assert.deepEqual(devices, ['628222@s.whatsapp.net', '628222:5@s.whatsapp.net'])
})

test('fix1811 control: a lone device-0 spelling canonicalises to bare', () => {
	assert.deepEqual(validateBroadcastListDevices(['628222:0@s.whatsapp.net']), ['628222@s.whatsapp.net'])
	assert.deepEqual(validateBroadcastListDevices(['628222:5@s.whatsapp.net']), ['628222:5@s.whatsapp.net'])
})
