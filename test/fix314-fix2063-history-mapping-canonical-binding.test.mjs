// fix2063 (HB-1018 addendum 127): history LID/PN mappings
// judged conflict per verbatim string, so a leading-zero
// respelling bound a second conflicting PN for one LID, and
// unkeyable device suffixes surfaced as identity facts.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'

test('fix2063: canonical conflict wins and unkeyable devices drop', () => {
	const processed = processHistoryDocument({
		conversations: [],
		phoneNumberToLidMappings: [
			{ lidJid: '000123@lid', pnJid: '628111@s.whatsapp.net' },
			{ lidJid: '123@lid', pnJid: '628222@s.whatsapp.net' },
			{ lidJid: '456:256@lid', pnJid: '628333@s.whatsapp.net' },
			{ lidJid: '789:999999999999999999999@lid', pnJid: '628444@s.whatsapp.net' },
			{ lidJid: '321:5@lid', pnJid: '00628555@s.whatsapp.net' },
			{ lidJid: '999@evil.example', pnJid: '628666@s.whatsapp.net' }
		]
	})
	assert.deepEqual(processed.lidPnMappings, [
		{ lid: '123@lid', pn: '628111@s.whatsapp.net' },
		{ lid: '321@lid', pn: '628555@s.whatsapp.net' }
	])
})

test('fix2063 control: a plain mapping still surfaces verbatim-canonical', () => {
	const processed = processHistoryDocument({
		conversations: [],
		phoneNumberToLidMappings: [{ lidJid: '111222@lid', pnJid: '628111@s.whatsapp.net' }]
	})
	assert.deepEqual(processed.lidPnMappings, [{ lid: '111222@lid', pn: '628111@s.whatsapp.net' }])
})
