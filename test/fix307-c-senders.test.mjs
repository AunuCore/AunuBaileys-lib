// fix307-c-senders.test.mjs — Batch C regression tests: caller
// input shapes on the PDO resend enumeration and the rich-menu
// sender ports (src/services/pdo-resend.ts, rich-menu.ts).
//
// HB-806: buildPdoResendKeys with a non-array ownJids threw a raw
//   TypeError out of isParticipantMe, and a non-boolean
//   targetFromMe ('yes') leaked verbatim into every result key's
//   fromMe field.
// HB-843: RichMenuBuilder.send() with a null (or send-less)
//   sender threw a raw TypeError ('send'); only an undefined
//   sender was refused structurally.
// HB-844: the standalone sendRichMenu had no sender guard at all:
//   null / {} senders threw a raw TypeError ('send').
//
// Fully offline and deterministic.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { RichMenuBuilder, sendRichMenu } from '../dist/esm/services/rich-menu.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- HB-806: PDO resend key inputs ------------------------------------------------

test('HB-806: buildPdoResendKeys refuses a non-array ownJids structurally', () => {
	assert.throws(() => buildPdoResendKeys({ targetId: 'ABC', ownJids: '628111@s.whatsapp.net' }), hasCode('pdo-resend/invalid-input'))
	assert.throws(() => buildPdoResendKeys({ targetId: 'ABC', ownJids: 42 }), hasCode('pdo-resend/invalid-input'))
	assert.throws(() => buildPdoResendKeys({ targetId: 'ABC', ownJids: {} }), hasCode('pdo-resend/invalid-input'))
})

test('HB-806: buildPdoResendKeys refuses a non-boolean targetFromMe structurally', () => {
	assert.throws(() => buildPdoResendKeys({ targetId: 'ABC', targetFromMe: 'yes' }), hasCode('pdo-resend/invalid-input'))
	assert.throws(() => buildPdoResendKeys({ targetId: 'ABC', targetFromMe: 1 }), hasCode('pdo-resend/invalid-input'))
})

test('HB-806 control: valid and null-omitted direction inputs enumerate boolean keys', () => {
	const keys = buildPdoResendKeys({
		targetId: 'ABC',
		targetRemoteJid: '628111@s.whatsapp.net',
		targetParticipant: '628111@s.whatsapp.net',
		ownJids: ['628111@s.whatsapp.net']
	})
	assert.ok(keys.length > 0)
	assert.equal(keys[0].fromMe, true)
	for (const key of keys) {
		assert.equal(typeof key.fromMe, 'boolean')
	}

	// Null stays tolerated as "omitted", matching the recorded
	// uncertain-direction semantics: both directions are enumerated.
	const uncertain = buildPdoResendKeys({ targetId: 'ABC', targetRemoteJid: '628111@s.whatsapp.net', targetFromMe: null, ownJids: null })
	assert.ok(uncertain.length > 0)
	for (const key of uncertain) {
		assert.equal(typeof key.fromMe, 'boolean')
	}
})

// ---- HB-843 / HB-844: rich-menu senders --------------------------------------------

const JID = '628111@s.whatsapp.net'
const SPEC = { body: { title: 'Menu', buttons: ['One'] } }
const recordingSender = () => {
	const calls = []
	return {
		calls,
		send: async (jid, content) => {
			calls.push({ jid, content })
			return { delivered: jid }
		}
	}
}

test('HB-843: RichMenuBuilder.send refuses a malformed sender structurally', async () => {
	await assert.rejects(() => new RichMenuBuilder(null).setBody(SPEC.body).send(JID), hasCode('content/rich-menu-invalid-sender'))
	await assert.rejects(() => new RichMenuBuilder({}).setBody(SPEC.body).send(JID), hasCode('content/rich-menu-invalid-sender'))
	await assert.rejects(() => new RichMenuBuilder({ send: 'nope' }).setBody(SPEC.body).send(JID), hasCode('content/rich-menu-invalid-sender'))
	// Control: an absent sender keeps the recorded no-sender refusal.
	await assert.rejects(() => new RichMenuBuilder().setBody(SPEC.body).send(JID), hasCode('content/rich-menu-no-sender'))
	// Control: a working sender delivers.
	const sender = recordingSender()
	const result = await new RichMenuBuilder(sender).setBody(SPEC.body).send(JID)
	assert.deepEqual(result, { delivered: JID })
	assert.equal(sender.calls.length, 1)
	assert.equal(sender.calls[0].jid, JID)
})

test('HB-844: sendRichMenu refuses a malformed sender structurally', async () => {
	await assert.rejects(() => sendRichMenu(null, JID, SPEC), hasCode('content/rich-menu-invalid-sender'))
	await assert.rejects(() => sendRichMenu({}, JID, SPEC), hasCode('content/rich-menu-invalid-sender'))
	await assert.rejects(() => sendRichMenu(undefined, JID, SPEC), hasCode('content/rich-menu-no-sender'))
	// Control: a working sender delivers and the built menu comes back.
	const sender = recordingSender()
	const built = await sendRichMenu(sender, JID, SPEC)
	assert.equal(sender.calls.length, 1)
	assert.equal(sender.calls[0].jid, JID)
	assert.ok(built.content !== undefined && built.protoBytes instanceof Uint8Array)
})
