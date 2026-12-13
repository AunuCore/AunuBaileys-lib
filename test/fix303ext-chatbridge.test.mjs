// Fix batch 3.0.3 EXTENSION — mention reconciliation + legacy conversion
// cluster regressions (FIX303-EXT).
//
// Covers: F1 (ITEM 23) — PN<->LID mention reconciliation at send time
// (reconcileMentions / MentionReconciler in src/services/content.ts);
// F2 (ITEM 24) — automatic legacy buttons/list conversion to native-flow
// interactive cards at send time (convertLegacyInteractive in
// src/services/native-flow.ts, wired through buildOutgoing).
//
// Every test here fails without the fix: the functions under test do not
// exist in the tree before it, and the conversion/reconciliation behaviour
// they prove has no other implementation.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing, MentionReconciler, reconcileMentions, relayOutgoing } from '../dist/esm/services/content.js'
import { ButtonV2Builder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto, contentKindOf, parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	convertLegacyInteractive,
	isLegacyInteractiveContent,
	prepareNativeFlowMessageForRelay
} from '../dist/esm/services/native-flow.js'

const PN = '628333@s.whatsapp.net'
const LID = '111222333@lid'
const LID2 = '999888777@lid'
const GROUP = '120363001@g.us'
const PEER = '628555@s.whatsapp.net'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

const specText = readFileSync(new URL('../spec/content-catalog.md', import.meta.url), 'utf8')
const specHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(specText)
	assert.ok(match, `spec carries a real hex vector named ${name}`)
	return match[1]
}

const linkedIdentity = () => {
	const identity = new IdentityMap()
	identity.link(PN, LID)
	return identity
}

const buttonsBasic = {
	buttons: {
		contentText: 'Pilih jawaban',
		footerText: 'Cepat ya',
		buttons: [
			{ buttonId: 'b1', displayText: 'Satu' },
			{ buttonId: 'b2', displayText: 'Dua' }
		]
	}
}

const listBasic = {
	list: {
		title: 'Daftar Menu',
		buttonText: 'Buka',
		description: 'Pilih menu',
		sections: [{ title: 'Utama', rows: [{ title: 'Nasi', rowId: 'r1' }, { title: 'Mie', description: 'Pedas', rowId: 'r2' }] }]
	}
}

// ---- F1: mention reconciliation ----------------------------------------------------------

test('F1: a LID mention in the list and @digits in text are rewritten to PN on buildOutgoing', () => {
	const identity = linkedIdentity()
	const reconciler = new MentionReconciler({ identity })
	const content = { extendedText: { text: 'Halo @111222333', mentions: [LID] } }
	const built = buildOutgoing(content, { mentionReconciler: reconciler, chatJid: GROUP })
	const parsed = parseMessageProto(built.protoBytes)
	assert.deepEqual(parsed.content, { extendedText: { text: 'Halo @628333', mentions: [PN] } })
	reconciler.dispose()
})

test('F1: an unmapped mention is kept as-is, fail-open — the send is never failed by reconciliation', () => {
	const identity = new IdentityMap()
	const content = { extendedText: { text: 'Halo @111222333', mentions: [LID] } }
	const result = reconcileMentions(content, identity)
	assert.equal(result, content, 'nothing to rewrite returns the same content reference')
	const built = buildOutgoing(content, { mentionReconciler: new MentionReconciler({ identity }), chatJid: GROUP })
	assert.deepEqual(parseMessageProto(built.protoBytes).content, content)
})

test('F1: @digits with no explicit list become automatic mentions, guessed by length', () => {
	const identity = new IdentityMap()
	const content = { extendedText: { text: 'Hai @628444 dan @111222333444555' } }
	const result = reconcileMentions(content, identity)
	assert.deepEqual(result, {
		extendedText: {
			text: 'Hai @628444 dan @111222333444555',
			mentions: ['628444@s.whatsapp.net', '111222333444555@lid']
		}
	})
})

test('F1: @digits for an unknown person are left alone when the caller gave an explicit list', () => {
	const identity = linkedIdentity()
	const content = { extendedText: { text: 'Halo @628333 dan @628444', mentions: [LID] } }
	const result = reconcileMentions(content, identity)
	assert.deepEqual(result, { extendedText: { text: 'Halo @628333 dan @628444', mentions: [PN] } })
})

test('F1: mentionFormat lid rewrites PN to LID, and keep leaves the content untouched', () => {
	const identity = linkedIdentity()
	const content = { extendedText: { text: 'Hai @628333', mentions: [PN] } }
	const toLid = reconcileMentions(content, identity, 'lid')
	assert.deepEqual(toLid, { extendedText: { text: 'Hai @111222333', mentions: [LID] } })
	const kept = reconcileMentions(content, identity, 'keep')
	assert.equal(kept, content)
	assert.throws(
		() => reconcileMentions(content, identity, 'bogus'),
		(err) => err instanceof KernelError && err.code === 'content/invalid-mention-format'
	)
})

test('F1: a group refresh learns the mapping once, throttled to one refresh per ten minutes', () => {
	const identity = new IdentityMap()
	let nowMs = 0
	let refreshCalls = 0
	const reconciler = new MentionReconciler({
		identity,
		now: () => nowMs,
		refreshGroupParticipants: (chatJid) => {
			assert.equal(chatJid, GROUP)
			refreshCalls += 1
			identity.linkAltClaim(PN, LID)
		}
	})
	const content = { extendedText: { text: 'Hi @111222333', mentions: [LID] } }
	const first = reconciler.reconcile(content, GROUP)
	assert.deepEqual(first, { extendedText: { text: 'Hi @628333', mentions: [PN] } })
	assert.equal(refreshCalls, 1, 'the incomplete mapping triggered exactly one refresh')

	// A second person is still unmapped, but the throttle holds the refresh.
	const second = { extendedText: { text: 'Hi @999888777', mentions: [LID2] } }
	assert.deepEqual(reconciler.reconcile(second, GROUP), second)
	assert.equal(refreshCalls, 1, 'no second refresh inside the ten-minute window')

	// Past the window the refresh runs again (and is fail-open for the unknown person).
	nowMs = 600_001
	assert.deepEqual(reconciler.reconcile(second, GROUP), second)
	assert.equal(refreshCalls, 2, 'the refresh runs again after ten minutes')
	reconciler.dispose()
})

test('F1: no group refresh is attempted for a 1:1 chat or without a refresh callback', () => {
	const identity = new IdentityMap()
	let refreshCalls = 0
	const reconciler = new MentionReconciler({
		identity,
		refreshGroupParticipants: () => {
			refreshCalls += 1
		}
	})
	const content = { extendedText: { text: 'Hi @111222333', mentions: [LID] } }
	assert.deepEqual(reconciler.reconcile(content, PEER), content)
	assert.equal(refreshCalls, 0, 'a 1:1 chat never triggers a group refresh')
	const noCallback = new MentionReconciler({ identity })
	assert.deepEqual(noCallback.reconcile(content, GROUP), content)
	reconciler.dispose()
	noCallback.dispose()
})

test('F1: plain text content and a forward wrapper reconcile as documented', () => {
	const identity = linkedIdentity()
	const plain = { text: 'Halo @628333' }
	assert.deepEqual(reconcileMentions(plain, identity), plain, 'plain text carries no mention list')
	const forwarded = {
		forward: { content: { extendedText: { text: 'Hi @111222333', mentions: [LID] } }, score: 2 }
	}
	assert.deepEqual(reconcileMentions(forwarded, identity), {
		forward: { content: { extendedText: { text: 'Hi @628333', mentions: [PN] } }, score: 2 }
	})
})

test('F1: a throwing reconciler is fail-open inside buildOutgoing', () => {
	const content = { extendedText: { text: 'Halo @111222333', mentions: [LID] } }
	const throwing = {
		reconcile: () => {
			throw new Error('boom')
		}
	}
	const built = buildOutgoing(content, { mentionReconciler: throwing })
	assert.deepEqual(parseMessageProto(built.protoBytes).content, content)
	assert.equal(hex(built.protoBytes), hex(buildMessageProto(content)))
})

test('F1: catalog vector mention-reconciled-pn matches the reconciled send bytes', () => {
	const identity = linkedIdentity()
	const reconciler = new MentionReconciler({ identity })
	const content = { extendedText: { text: 'Halo @111222333', mentions: [LID] } }
	const built = buildOutgoing(content, { mentionReconciler: reconciler, chatJid: GROUP })
	assert.equal(hex(built.protoBytes), specHexFor('mention-reconciled-pn'))
	reconciler.dispose()
})

// ---- F2: legacy to native-flow conversion --------------------------------------------------

test('F2: buildOutgoing with legacyInteractive:false converts buttons to interactive quick_reply', () => {
	const built = buildOutgoing(buttonsBasic, { legacyInteractive: false })
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(contentKindOf(parsed.content), 'interactive')
	assert.deepEqual(parsed.content, {
		interactive: {
			bodyText: 'Pilih jawaban',
			footerText: 'Cepat ya',
			buttons: [
				{ name: 'quick_reply', paramsJson: '{"display_text":"Satu","id":"b1"}' },
				{ name: 'quick_reply', paramsJson: '{"display_text":"Dua","id":"b2"}' }
			]
		}
	})
	assert.equal(built.requiresBiz, true)
})

test('F2: buildOutgoing with legacyInteractive:false converts a list to interactive single_select', () => {
	const built = buildOutgoing(listBasic, { legacyInteractive: false })
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(contentKindOf(parsed.content), 'interactive')
	assert.deepEqual(parsed.content, {
		interactive: {
			headerTitle: 'Daftar Menu',
			bodyText: 'Pilih menu',
			buttons: [
				{
					name: 'single_select',
					paramsJson:
						'{"title":"Buka","sections":[{"title":"Utama","highlight_label":"","rows":[{"header":"","title":"Nasi","description":"","id":"r1"},{"header":"","title":"Mie","description":"Pedas","id":"r2"}]}]}'
				}
			]
		}
	})
	assert.equal(built.requiresBiz, true)
})

test('F2: legacyInteractive:true and the default preserve the legacy shape', () => {
	for (const options of [{ legacyInteractive: true }, {}]) {
		const buttonsBuilt = buildOutgoing(buttonsBasic, options)
		assert.equal(contentKindOf(parseMessageProto(buttonsBuilt.protoBytes).content), 'buttons')
		assert.deepEqual(parseMessageProto(buttonsBuilt.protoBytes).content, buttonsBasic)
		const listBuilt = buildOutgoing(listBasic, options)
		assert.equal(contentKindOf(parseMessageProto(listBuilt.protoBytes).content), 'list')
		assert.deepEqual(parseMessageProto(listBuilt.protoBytes).content, listBasic)
	}
})

test('F2: relayOutgoing preserves a legacy buttons message instead of converting it', () => {
	const relayed = relayOutgoing(buildMessageProto(buttonsBasic))
	assert.equal(contentKindOf(parseMessageProto(relayed.protoBytes).content), 'buttons')
	assert.deepEqual(parseMessageProto(relayed.protoBytes).content, buttonsBasic)
})

test('F2: convertLegacyInteractive passes non-legacy content through unchanged', () => {
	const text = { text: 'Halo' }
	assert.equal(convertLegacyInteractive(text), text)
	const interactive = { interactive: { bodyText: 'Kartu', buttons: [{ name: 'cta', paramsJson: '{"id":"p1"}' }] } }
	assert.equal(convertLegacyInteractive(interactive), interactive)
	assert.equal(isLegacyInteractiveContent(buttonsBasic), true)
	assert.equal(isLegacyInteractiveContent(listBasic), true)
	assert.equal(isLegacyInteractiveContent(text), false)
	assert.equal(isLegacyInteractiveContent(interactive), false)
})

test('F2: malformed legacy input is a structured rejection, never a silent drop', () => {
	assert.throws(
		() => convertLegacyInteractive({ buttons: { contentText: 'Pilih', buttons: [] } }),
		(err) => err instanceof KernelError && err.code === 'content/legacy-interactive-invalid'
	)
	assert.throws(
		() => convertLegacyInteractive({ list: { title: 'Daftar', buttonText: 'Buka', sections: [{ title: 'S', rows: [{ title: 'R' }] }] } }),
		(err) => err instanceof KernelError && err.code === 'content/legacy-interactive-invalid'
	)
})

test('F2: a converted card passes the native-flow relay validator', () => {
	const convertedButtons = convertLegacyInteractive(buttonsBasic)
	const validatedButtons = prepareNativeFlowMessageForRelay(convertedButtons)
	assert.deepEqual(
		validatedButtons.buttons.map((button) => button.name),
		['quick_reply', 'quick_reply']
	)
	const convertedList = convertLegacyInteractive(listBasic)
	const validatedList = prepareNativeFlowMessageForRelay(convertedList)
	assert.deepEqual(
		validatedList.buttons.map((button) => button.name),
		['single_select']
	)
	assert.equal(validatedList.buttons[0].params.title, 'Buka')
})

test('F2: conversion keeps mentions, and they reconcile on the converted card', () => {
	const identity = linkedIdentity()
	const reconciler = new MentionReconciler({ identity })
	const content = {
		buttons: {
			contentText: 'Pilih @111222333',
			buttons: [{ buttonId: 'b1', displayText: 'Satu' }],
			mentions: [LID]
		}
	}
	const built = buildOutgoing(content, { legacyInteractive: false, mentionReconciler: reconciler, chatJid: GROUP })
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(contentKindOf(parsed.content), 'interactive')
	assert.deepEqual(parsed.content.interactive.mentions, [PN])
	assert.equal(parsed.content.interactive.bodyText, 'Pilih @628333')
	assert.equal(parsed.content.interactive.buttons[0].name, 'quick_reply')
	reconciler.dispose()
})

test('F2: catalog vectors legacy-buttons-native and legacy-list-native match the converted bytes', () => {
	assert.equal(hex(buildMessageProto(convertLegacyInteractive(buttonsBasic))), specHexFor('legacy-buttons-native'))
	assert.equal(hex(buildMessageProto(convertLegacyInteractive(listBasic))), specHexFor('legacy-list-native'))
})

test('F2: ButtonV2Builder still builds the legacy shape it documents (golden contract preserved)', () => {
	const built = new ButtonV2Builder().setBody('Pilih satu').addButton('Satu', 's1').build()
	assert.deepEqual(built.content, {
		buttons: { contentText: 'Pilih satu', buttons: [{ buttonId: 's1', displayText: 'Satu' }] }
	})
	assert.equal(contentKindOf(parseMessageProto(built.protoBytes).content), 'buttons')
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})
