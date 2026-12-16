// Fase 2, D-1481-D: modern constructors.
//
// Recon-1481 records constructor NAMES only for this family — no
// carrier field, no sub-message layout, no vector. The honest Fase 2
// surface is therefore per-constructor DEFERRED: caller input is
// validated with structured content/* errors first, then the builder
// refuses with 'content/modern-constructor-deferred' naming that one
// constructor. No builder may ever return bytes (that would mean
// invented wire fields), and no malformed input may reach the
// deferred refusal or explode as a raw TypeError.
//
// Golden-vector note: there are deliberately NO golden vectors in
// this file or in the catalog fragment — a hex vector for an
// unrecorded shape would be fabricated. Round-trip parity applies
// only once a shape is recorded and un-deferred (fragment rules).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	buildCommentMessage,
	buildEventInviteMessage,
	buildPollAddOptionMessage,
	buildQuestionMessage,
	buildScheduledCallMessage,
	buildStatusAddYoursMessage,
	buildStatusAudienceMetadata,
	buildStatusMentionMessage,
	buildStatusMetadata,
	buildStatusQuestionAnswerMessage,
	isDeferredModernConstructor,
	listDeferredModernConstructors,
	MAX_MODERN_LIST_ENTRIES,
	MODERN_CONSTRUCTOR_DEFERRED_REASON
} from '../dist/esm/services/modern-constructors.js'

// HB-1082: status-mention left the deferred set — its wire
// facts are recorded and its builder allocates (catalog
// entry + golden vector in spec/content-catalog.md).
const KINDS = [
	'question',
	'comment',
	'poll-add-option',
	'event-invite',
	'scheduled-call',
	'question-answer',
	'addYours',
	'audience',
	'metadata'
]

const keyRef = { chat: '628111@s.whatsapp.net', id: 'POLLKEY1', fromMe: true }

const VALID = {
	question: () => buildQuestionMessage({ text: 'Ikut sesi besok?', options: ['Ya', 'Tidak'] }),
	comment: () => buildCommentMessage({ text: 'Setuju.', targetId: 'MSG1' }),
	'poll-add-option': () => buildPollAddOptionMessage({ pollKey: keyRef, options: ['Mungkin'] }),
	'event-invite': () => buildEventInviteMessage({ eventName: 'Rapat rutin', invitees: ['628111@s.whatsapp.net'] }),
	'scheduled-call': () => buildScheduledCallMessage({ startTime: 1893456000, mode: 'create', title: 'Panggilan tim' }),
	'question-answer': () => buildStatusQuestionAnswerMessage({ answer: 'Jawabannya ya.' }),
	addYours: () => buildStatusAddYoursMessage({ prompt: 'Tambahkan versimu' }),
	audience: () => buildStatusAudienceMetadata({ participants: ['628111@s.whatsapp.net'] }),
	metadata: () => buildStatusMetadata({ entries: { audience: 'close-friends' } })
}

const caught = (fn) => {
	try {
		fn()
	} catch (error) {
		return error
	}

	assert.fail('expected the call to throw')
}

const structured = (fn, code) => {
	const error = caught(fn)
	assert.ok(error instanceof KernelError, `expected a KernelError, got ${error}`)
	assert.ok(!(error instanceof TypeError), 'must not be a raw TypeError')
	assert.equal(error.code, code, `expected code ${code}, got ${error.code}`)
	return error
}

// ---- registry: one deferred entry per constructor, never lumped ---------------

test('modern constructors: registry lists exactly the nine still-deferred constructors, each deferred with the recon-1481 reason', () => {
	const list = listDeferredModernConstructors()
	assert.deepEqual(
		list.map((entry) => entry.kind),
		KINDS
	)
	for (const entry of list) {
		assert.equal(entry.status, 'deferred')
		assert.equal(entry.reason, MODERN_CONSTRUCTOR_DEFERRED_REASON)
		assert.match(entry.reason, /recon-1481/)
		assert.match(entry.reason, /inventing wire fields/)
	}

	for (const kind of KINDS) {
		assert.equal(isDeferredModernConstructor(kind), true, kind)
	}

	assert.equal(isDeferredModernConstructor('status-mention'), false)
	assert.equal(isDeferredModernConstructor('poll-creation'), false)
	assert.equal(isDeferredModernConstructor(''), false)
})

// ---- every builder: valid input -> per-constructor deferred refusal ------------

test('modern constructors: every builder refuses valid input with its own deferred error and produces no bytes', () => {
	for (const kind of KINDS) {
		const error = structured(VALID[kind], 'content/modern-constructor-deferred')
		assert.equal(error.context.constructor, kind, kind)
		assert.equal(error.context.reason, MODERN_CONSTRUCTOR_DEFERRED_REASON, kind)
		assert.match(error.message, new RegExp(kind.replace(/-/g, '\\-')), kind)
	}
})

test('modern constructors: scheduled-call edit mode is deferred under the same constructor kind', () => {
	const error = structured(
		() => buildScheduledCallMessage({ startTime: 1893456000, mode: 'edit', callId: 'CALL1' }),
		'content/modern-constructor-deferred'
	)
	assert.equal(error.context.constructor, 'scheduled-call')
})

// ---- validation runs BEFORE deferral: malformed input is invalid-input ---------

const INVALID_CASES = [
	['question: missing text', () => buildQuestionMessage({})],
	['question: empty text', () => buildQuestionMessage({ text: '' })],
	['question: non-string option', () => buildQuestionMessage({ text: 'Q?', options: ['Ya', 7] })],
	['question: too many options', () => buildQuestionMessage({ text: 'Q?', options: Array.from({ length: MAX_MODERN_LIST_ENTRIES + 1 }, (_, i) => `o${i}`) })],
	['question: non-object input', () => buildQuestionMessage('Q?')],
	['comment: empty text', () => buildCommentMessage({ text: '' })],
	['comment: non-string targetId', () => buildCommentMessage({ text: 'Hai', targetId: 42 })],
	['poll-add-option: incomplete poll key', () => buildPollAddOptionMessage({ pollKey: { chat: '', id: 'X' }, options: ['Baru'] })],
	['poll-add-option: missing poll key id', () => buildPollAddOptionMessage({ pollKey: { chat: '628111@s.whatsapp.net' }, options: ['Baru'] })],
	['poll-add-option: empty options', () => buildPollAddOptionMessage({ pollKey: keyRef, options: [] })],
	['poll-add-option: empty option string', () => buildPollAddOptionMessage({ pollKey: keyRef, options: [''] })],
	['event-invite: missing eventName', () => buildEventInviteMessage({ invitees: ['628111@s.whatsapp.net'] })],
	['event-invite: non-string invitee', () => buildEventInviteMessage({ eventName: 'Rapat', invitees: [null] })],
	['scheduled-call: NaN startTime', () => buildScheduledCallMessage({ startTime: Number.NaN })],
	['scheduled-call: negative startTime', () => buildScheduledCallMessage({ startTime: -5 })],
	['scheduled-call: infinite startTime', () => buildScheduledCallMessage({ startTime: Number.POSITIVE_INFINITY })],
	['scheduled-call: unknown mode', () => buildScheduledCallMessage({ startTime: 1893456000, mode: 'reschedule' })],
	['scheduled-call: edit without callId', () => buildScheduledCallMessage({ startTime: 1893456000, mode: 'edit' })],
	['status-mention: empty mentions', () => buildStatusMentionMessage({ statusKey: keyRef, mentions: [] })],
	['status-mention: non-string mention', () => buildStatusMentionMessage({ statusKey: keyRef, mentions: [123] })],
	['status-mention: missing status key', () => buildStatusMentionMessage({ mentions: ['628111@s.whatsapp.net'] })],
	['status-mention: ghost mention address', () => buildStatusMentionMessage({ statusKey: keyRef, mentions: ['abc@evil.example'] })],
	['question-answer: empty answer', () => buildStatusQuestionAnswerMessage({ answer: '' })],
	['addYours: missing prompt', () => buildStatusAddYoursMessage({})],
	['audience: empty participants', () => buildStatusAudienceMetadata({ participants: [] })],
	['metadata: empty entries', () => buildStatusMetadata({ entries: {} })],
	['metadata: non-string entry value', () => buildStatusMetadata({ entries: { audience: 3 } })],
	['metadata: entries not an object', () => buildStatusMetadata({ entries: ['audience'] })]
]

test('modern constructors: malformed input is rejected as content/modern-invalid-input, never deferred and never a TypeError', () => {
	for (const [label, fn] of INVALID_CASES) {
		const error = structured(fn, 'content/modern-invalid-input')
		assert.ok(typeof error.context.constructor === 'string' && error.context.constructor.length > 0, label)
	}
})

// ---- status-mention: allocated (HB-1082) --------------------------------------

test('modern constructors: status-mention allocates the notice content and validated mentions', () => {
	const built = buildStatusMentionMessage({
		statusKey: { chat: 'status@broadcast', id: 'STATUS1', fromMe: true },
		mentions: ['628111@s.whatsapp.net', '628111@s.whatsapp.net', '120363000000000002@g.us'],
		group: true
	})
	assert.deepEqual(built.mentions, ['628111@s.whatsapp.net', '120363000000000002@g.us'])
	assert.deepEqual(built.content, {
		statusMention: { key: { chat: 'status@broadcast', id: 'STATUS1', fromMe: true }, group: true }
	})
})

// ---- catalog fragment: entry before implementation, per constructor ------------

test('modern constructors: catalog fragment carries one DEFERRED entry per constructor and no fabricated hex vector', () => {
	const fragment = readFileSync(new URL('../spec/catalog-fragments/p2-constructors.md', import.meta.url), 'utf8')
	for (const kind of KINDS) {
		assert.ok(fragment.includes(`(${kind})`), `fragment names the ${kind} constructor`)
	}

	assert.ok(fragment.includes('(status-mention)'), 'fragment names the allocated status-mention constructor')
	const deferredMentions = fragment.match(/bentuk wire tak tercatat di recon-1481/g) ?? []
	assert.ok(deferredMentions.length >= KINDS.length, `each entry states the deferred reason, got ${deferredMentions.length}`)
	assert.ok(!/"bytes": "[0-9a-f]+"/.test(fragment), 'fragment must not fabricate a golden vector for unrecorded shapes')
})
