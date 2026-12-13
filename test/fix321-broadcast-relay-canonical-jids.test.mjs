// fix321-broadcast-relay-canonical-jids.test.mjs — 3.0.21
// regression tests (batch 321, item 97): HB-858 addendum 12 —
// BroadcastRelay deduplicated its JID list verbatim with no
// digit binding on the user part, so one broadcast list spelled
// three ways was delivered three times and ghost addresses
// (abc@broadcast, status@broadcast) passed validation. The
// list now binds a digit user part (status@broadcast is not a
// list), dedupes on the canonical spelling (device-stripped,
// leading-zero-normalised) and returns that canonical form.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastRelay, validateBroadcastJidList } from '../dist/esm/services/relay-extras.js'

const invalidList = (fn) => {
	assert.throws(fn, (error) => error.code === 'service/broadcast-invalid-list')
}

test('HB-858 add. 12: three spellings of one broadcast list collapse to its canonical form', () => {
	assert.deepEqual(validateBroadcastJidList(['123@broadcast', '0123@broadcast', '123:5@broadcast']), ['123@broadcast'])
	assert.deepEqual(validateBroadcastJidList(['0123@broadcast']), ['123@broadcast'])
	assert.deepEqual(validateBroadcastJidList(['123:5@broadcast', '456@broadcast']), ['123@broadcast', '456@broadcast'])
})

test('HB-858 add. 12: ghost broadcast addresses are refused', () => {
	invalidList(() => validateBroadcastJidList(['abc@broadcast']))
	invalidList(() => validateBroadcastJidList(['status@broadcast']))
	invalidList(() => validateBroadcastJidList(['123@broadcast', 'status@broadcast']))
	invalidList(() => validateBroadcastJidList(['12a3@broadcast']))
})

test('HB-858 add. 12: the relay sends once per canonical list, not once per spelling', async () => {
	const sent = []
	const sender = {
		send: async (jid) => {
			sent.push(jid)
			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['123@broadcast', '0123@broadcast', '123:5@broadcast'], { text: 'hi' })
	assert.deepEqual(sent, ['123@broadcast'])
	assert.deepEqual(result.jids, ['123@broadcast'])
	assert.deepEqual(result.delivered, ['123@broadcast'])
	assert.equal(result.failures.length, 0)
})

test('HB-858 add. 12 control: distinct digit lists and verbatim duplicates behave as before', async () => {
	assert.deepEqual(validateBroadcastJidList(['111@broadcast', '222@broadcast', '111@broadcast']), ['111@broadcast', '222@broadcast'])
	const sent = []
	const sender = {
		send: async (jid) => {
			sent.push(jid)
			return {}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast'], { text: 'hi' })
	assert.equal(sent.length, 2)
	assert.equal(result.delivered.length, 2)
})
