// fix331-1482 — HB-795 addendum 104: the broadcast-list
// member canonical kept the hosted server verbatim, so
// one participant stated plain and hosted passed the
// dedupe as two members of the validated record.

import assert from 'node:assert/strict'
import test from 'node:test'

import { validateBroadcastListRecord } from '../dist/esm/services/appstate.js'

test('fix1482: plain and hosted spellings of one participant validate as one member', () => {
	const record = validateBroadcastListRecord({
		id: '12345',
		participants: ['628111@s.whatsapp.net', '628111@hosted', '628222@s.whatsapp.net']
	})
	assert.deepEqual(record.participants, ['628111@s.whatsapp.net', '628222@s.whatsapp.net'])
})

test('fix1482: hosted.lid and lid spellings fold the same way', () => {
	const record = validateBroadcastListRecord({
		id: '12345',
		participants: ['999@hosted.lid', '999@lid']
	})
	assert.deepEqual(record.participants, ['999@lid'])
})

test('fix1482 control: device duplicates already deduped', () => {
	const record = validateBroadcastListRecord({
		id: '12345',
		participants: ['628111@s.whatsapp.net', '628111:3@s.whatsapp.net', '628222@s.whatsapp.net']
	})
	assert.equal(record.participants.length, 2)
})
