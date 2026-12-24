// Modern message constructors (catalog fragment
// spec/catalog-fragments/p2-constructors.md, family D-1481-D).
//
// Honesty rule, same as the rich primitive builder: the recon record
// for this family records constructor NAMES only — no carrier field
// number, no sub-message layout, no caps, no enum, no vector for any
// of them, and the catalog plus this tree contain none of these
// shapes. Encoding any of them would require inventing wire fields,
// so none of them is encoded here.
//
// What this module does provide, per constructor, individually:
//   1. a caller-facing descriptive input shape (this layer's own API
//      design, NOT a wire claim), validated at the boundary with
//      structured errors — bounded collections, sanitized numbers,
//      complete message keys, exactly like the rest of the tree; and
//   2. after validation passes, a structured DEFERRED refusal
//      (code 'content/modern-constructor-deferred') naming that one
//      constructor, so a caller can branch per constructor instead of
//      hitting a silent stub or a fabricated message.
// The registry below lets callers enumerate the deferred set without
// calling a builder. A constructor leaves this module only when its
// own wire shape becomes recorded (see the fragment's un-deferral
// conditions); un-deferring one never un-defers another.
//
// HB-1082: the status-mention constructor left the deferred set —
// its wire facts (protocol type 25, the mentioned-users and
// status-mention meta nodes, the secret-stamped notice) are now
// recorded in spec/content-catalog.md, and its builder below
// allocates the notice content the shared encoder encodes.

import { classifyAddress } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'
import type { ContentInput, MessageKeyInput } from './message-proto.js'

// ---- errors and bounds ------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

/** The one reason shared by every constructor in this family: recorded verbatim in the catalog fragment. */
export const MODERN_CONSTRUCTOR_DEFERRED_REASON =
	'wire shape not recorded in recon-1481 (family D-1481-D); encoding would require inventing wire fields'

/** Bounded collections (invariant A): every caller-built list in this module carries the same explicit cap as the other content builders. */
export const MAX_MODERN_LIST_ENTRIES = 64

const MAX_MODERN_TEXT_LENGTH = 65536

// ---- deferred registry --------------------------------------------------------

export type ModernConstructorKind =
	| 'question'
	| 'comment'
	| 'poll-add-option'
	| 'event-invite'
	| 'scheduled-call'
	| 'status-mention'
	| 'question-answer'
	| 'addYours'
	| 'audience'
	| 'metadata'

export interface DeferredModernConstructor {
	kind: ModernConstructorKind
	status: 'deferred'
	reason: string
}

const MODERN_CONSTRUCTOR_KINDS: readonly ModernConstructorKind[] = [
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

/** Every deferred constructor in this family, one entry per constructor — never lumped into a single family-wide entry. */
export const listDeferredModernConstructors = (): DeferredModernConstructor[] =>
	MODERN_CONSTRUCTOR_KINDS.map((kind) => ({ kind, status: 'deferred', reason: MODERN_CONSTRUCTOR_DEFERRED_REASON }))

export const isDeferredModernConstructor = (kind: string): boolean =>
	(MODERN_CONSTRUCTOR_KINDS as readonly string[]).includes(kind)

const deferred = (kind: ModernConstructorKind): never => {
	return fail(
		'modern-constructor-deferred',
		`the "${kind}" constructor is deferred: ${MODERN_CONSTRUCTOR_DEFERRED_REASON}`,
		{ constructor: kind, reason: MODERN_CONSTRUCTOR_DEFERRED_REASON }
	)
}

// ---- input guards ---------------------------------------------------------------

// HB-1004 addendum 225: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

/**
 * Whether material carries the definitive failure fields
 * (fix2495, HB-1082 addendum 11): acknowledged false, or
 * a non-empty error/errors field, beside whatever lawful
 * material it also carries — the read that produced it
 * stated its own failure, so the material beside the
 * fields is not evidence anything may act on. Only the
 * definitive fields judge; an empty refusal (error 0, an
 * empty list or string, a false or null error) states
 * nothing, and a throwing accessor is a failure verdict,
 * never a raw throw out of the predicate. A callable is
 * judged like any other material.
 */
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const isRefusal = (field: unknown): boolean =>
			field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(isArrayValue(field) && field.length === 0)
		return isRefusal(record.error) || isRefusal(record.errors)
	} catch {
		return true
	}
}

const reqRecord = (value: unknown, kind: ModernConstructorKind, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('modern-invalid-input', `${what} must be an object`, { constructor: kind, what })
	}

	return value as Record<string, unknown>
}

const reqText = (value: unknown, kind: ModernConstructorKind, what: string): string => {
	if (typeof value !== 'string' || (value as string).length === 0) {
		fail('modern-invalid-input', `${what} must be a non-empty string`, { constructor: kind, what })
	}

	if ((value as string).length > MAX_MODERN_TEXT_LENGTH) {
		fail('modern-invalid-input', `${what} exceeds the ${MAX_MODERN_TEXT_LENGTH}-character cap`, {
			constructor: kind,
			what,
			length: (value as string).length
		})
	}

	return value as string
}

const optText = (value: unknown, kind: ModernConstructorKind, what: string): void => {
	if (value === undefined) {
		return
	}

	reqText(value, kind, what)
}

const reqStringList = (value: unknown, kind: ModernConstructorKind, what: string): string[] => {
	if (!isArrayValue(value) || value.length === 0 || value.length > MAX_MODERN_LIST_ENTRIES) {
		fail('modern-invalid-input', `${what} must be an array of 1..${MAX_MODERN_LIST_ENTRIES} entries`, { constructor: kind, what })
	}

	for (const entry of value as unknown[]) {
		if (typeof entry !== 'string' || (entry as string).length === 0) {
			fail('modern-invalid-input', `${what} entries must be non-empty strings`, { constructor: kind, what })
		}
	}

	return [...(value as string[])]
}

const optStringList = (value: unknown, kind: ModernConstructorKind, what: string): void => {
	if (value === undefined) {
		return
	}

	reqStringList(value, kind, what)
}

/** Wire-adjacent numbers are sanitized at the boundary: finite and inside an explicit range, never a bare typeof check. */
const reqPositiveTime = (value: unknown, kind: ModernConstructorKind, what: string): number => {
	if (typeof value !== 'number' || !Number.isFinite(value) || (value as number) <= 0) {
		fail('modern-invalid-input', `${what} must be a finite positive number`, { constructor: kind, what })
	}

	return Math.trunc(value as number)
}

/** Message keys are validated with the same completeness rule the shared encoder applies (non-empty chat and id). */
const reqMessageKey = (value: unknown, kind: ModernConstructorKind, what: string): MessageKeyInput => {
	const record = reqRecord(value, kind, what)
	const chat = record['chat']
	const id = record['id']
	if (typeof chat !== 'string' || chat.length === 0 || typeof id !== 'string' || id.length === 0) {
		fail('modern-invalid-input', `${what} needs a complete key: non-empty chat and id strings`, { constructor: kind, what })
	}

	const key: MessageKeyInput = { chat: chat as string, id: id as string }
	if (record['fromMe'] !== undefined) {
		if (typeof record['fromMe'] !== 'boolean') {
			fail('modern-invalid-input', `${what}.fromMe must be a boolean when present`, { constructor: kind, what })
		}

		key.fromMe = record['fromMe'] as boolean
	}

	if (record['participant'] !== undefined) {
		if (typeof record['participant'] !== 'string') {
			fail('modern-invalid-input', `${what}.participant must be a string when present`, { constructor: kind, what })
		}

		key.participant = record['participant'] as string
	}

	return key
}

// ---- per-constructor descriptive inputs -----------------------------------------
// These shapes describe what a caller would supply; they are this
// layer's own API design for validation purposes and claim nothing
// about any wire layout.

export interface QuestionInput {
	text: string
	options?: string[]
}

export interface CommentInput {
	text: string
	targetId?: string
}

export interface PollAddOptionInput {
	pollKey: MessageKeyInput
	options: string[]
}

export interface EventInviteInput {
	eventName: string
	invitees?: string[]
}

export interface ScheduledCallInput {
	startTime: number
	mode?: 'create' | 'edit'
	callId?: string
	title?: string
}

export interface StatusMentionInput {
	/** Key of the status message being sent (the notice names it). */
	statusKey: MessageKeyInput
	/** Mentioned user or group addresses (1..64, deduplicated). */
	mentions: string[]
	/** True when the notice targets a group (group status mention). */
	group?: boolean
}

/** The allocated status-mention build (HB-1082): the notice content to send each mentioned target, and the validated mention list the status relay's mentioned-users meta carries. */
export interface StatusMentionBuild {
	content: ContentInput
	mentions: string[]
}

export interface QuestionAnswerInput {
	answer: string
}

export interface StatusAddYoursInput {
	prompt: string
}

export interface StatusAudienceInput {
	participants: string[]
}

export interface StatusMetadataInput {
	entries: Record<string, string>
}

// ---- builders: validate, then deferred refusal, per constructor -----------------

export const buildQuestionMessage = (input: QuestionInput): never => {
	const kind: ModernConstructorKind = 'question'
	const record = reqRecord(input, kind, 'question')
	reqText(record['text'], kind, 'question.text')
	optStringList(record['options'], kind, 'question.options')
	return deferred(kind)
}

export const buildCommentMessage = (input: CommentInput): never => {
	const kind: ModernConstructorKind = 'comment'
	const record = reqRecord(input, kind, 'comment')
	reqText(record['text'], kind, 'comment.text')
	optText(record['targetId'], kind, 'comment.targetId')
	return deferred(kind)
}

export const buildPollAddOptionMessage = (input: PollAddOptionInput): never => {
	const kind: ModernConstructorKind = 'poll-add-option'
	const record = reqRecord(input, kind, 'pollAddOption')
	reqMessageKey(record['pollKey'], kind, 'pollAddOption.pollKey')
	reqStringList(record['options'], kind, 'pollAddOption.options')
	return deferred(kind)
}

export const buildEventInviteMessage = (input: EventInviteInput): never => {
	const kind: ModernConstructorKind = 'event-invite'
	const record = reqRecord(input, kind, 'eventInvite')
	reqText(record['eventName'], kind, 'eventInvite.eventName')
	optStringList(record['invitees'], kind, 'eventInvite.invitees')
	return deferred(kind)
}

export const buildScheduledCallMessage = (input: ScheduledCallInput): never => {
	const kind: ModernConstructorKind = 'scheduled-call'
	const record = reqRecord(input, kind, 'scheduledCall')
	reqPositiveTime(record['startTime'], kind, 'scheduledCall.startTime')
	const mode = record['mode']
	if (mode !== undefined && mode !== 'create' && mode !== 'edit') {
		fail('modern-invalid-input', 'scheduledCall.mode must be "create" or "edit" when present', { constructor: kind, what: 'scheduledCall.mode' })
	}

	if (mode === 'edit') {
		reqText(record['callId'], kind, 'scheduledCall.callId')
	} else {
		optText(record['callId'], kind, 'scheduledCall.callId')
	}

	optText(record['title'], kind, 'scheduledCall.title')
	return deferred(kind)
}

export const buildStatusMentionMessage = (input: StatusMentionInput): StatusMentionBuild => {
	const kind: ModernConstructorKind = 'status-mention'
	// fix2495 (HB-1082 addendum 11): the input, its
	// statusKey, and its mentions array are judged for
	// the definitive failure fields — a mention read
	// stated failed builds no notice, however lawful the
	// key and addresses beside the refusal.
	if (hasDefinitiveFailureFields(input)) {
		fail('modern-invalid-input', 'statusMention input carries definitive failure fields', { constructor: kind, what: 'statusMention' })
	}

	const record = reqRecord(input, kind, 'statusMention')
	const statusKeyInput = record['statusKey']
	const mentionsInput = record['mentions']
	if (hasDefinitiveFailureFields(statusKeyInput) || hasDefinitiveFailureFields(mentionsInput)) {
		fail('modern-invalid-input', 'statusMention statusKey or mentions carries definitive failure fields', {
			constructor: kind,
			what: 'statusMention'
		})
	}

	const statusKey = reqMessageKey(statusKeyInput, kind, 'statusMention.statusKey')
	const mentionsRaw = reqStringList(mentionsInput, kind, 'statusMention.mentions')
	const group = record['group']
	if (group !== undefined && typeof group !== 'boolean') {
		fail('modern-invalid-input', 'statusMention.group must be a boolean when present', { constructor: kind, what: 'statusMention.group' })
	}

	const mentions: string[] = []
	const seen = new Set<string>()
	for (const mention of mentionsRaw) {
		const addressKind = classifyAddress(mention)
		if (parseJid(mention) === undefined || (addressKind !== 'user-pn' && addressKind !== 'user-lid' && addressKind !== 'group')) {
			fail('modern-invalid-input', 'statusMention.mentions entries must name user or group addresses', {
				constructor: kind,
				what: 'statusMention.mentions'
			})
		}

		if (!seen.has(mention)) {
			seen.add(mention)
			mentions.push(mention)
		}
	}

	return {
		content: { statusMention: { key: statusKey, ...(group === true ? { group: true } : {}) } },
		mentions
	}
}

export const buildStatusQuestionAnswerMessage = (input: QuestionAnswerInput): never => {
	const kind: ModernConstructorKind = 'question-answer'
	const record = reqRecord(input, kind, 'questionAnswer')
	reqText(record['answer'], kind, 'questionAnswer.answer')
	return deferred(kind)
}

export const buildStatusAddYoursMessage = (input: StatusAddYoursInput): never => {
	const kind: ModernConstructorKind = 'addYours'
	const record = reqRecord(input, kind, 'addYours')
	reqText(record['prompt'], kind, 'addYours.prompt')
	return deferred(kind)
}

export const buildStatusAudienceMetadata = (input: StatusAudienceInput): never => {
	const kind: ModernConstructorKind = 'audience'
	const record = reqRecord(input, kind, 'audience')
	reqStringList(record['participants'], kind, 'audience.participants')
	return deferred(kind)
}

export const buildStatusMetadata = (input: StatusMetadataInput): never => {
	const kind: ModernConstructorKind = 'metadata'
	const record = reqRecord(input, kind, 'metadata')
	const entries = reqRecord(record['entries'], kind, 'metadata.entries')
	const keys = Object.keys(entries)
	if (keys.length === 0 || keys.length > MAX_MODERN_LIST_ENTRIES) {
		fail('modern-invalid-input', `metadata.entries must carry 1..${MAX_MODERN_LIST_ENTRIES} entries`, { constructor: kind, what: 'metadata.entries' })
	}

	for (const key of keys) {
		if (key.length === 0) {
			fail('modern-invalid-input', 'metadata.entries keys must be non-empty strings', { constructor: kind, what: 'metadata.entries' })
		}

		reqText(entries[key], kind, `metadata.entries.${key}`)
	}

	return deferred(kind)
}
