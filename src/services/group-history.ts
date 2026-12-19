// Group history sharing (HB-795 addendum 90) — LOCAL
// surface.
//
// Recorded donor facts this module allocates: a history
// share selects at most 100 messages from the last 30
// days, shareable types only, skipping errored and
// expired-disappearing messages, deduplicated by
// id:participant:fromMe; at most one non-media pinned
// message from outside the window rides along; poll
// add-option lists are built for the selected polls; the
// bundle compresses with zlib (RFC 1950); group-status
// and view-once content never shares. A history retry
// bundle is served only to the bundle's recipient or an
// own device (own PN/LID ids and their linked alternates
// count), refused before any session work.
//
// NOT recorded, and therefore NOT invented here: the
// history bundle's proto field numbers, the reporting
// node's stanza shape, and the reporting-token
// derivation. buildGroupHistoryBundle refuses with a
// structured deferred error naming those missing shapes;
// everything else — selection, pinned choice, poll lists,
// compression, retry authorization — is the recorded
// behaviour, allocated locally like the scheduled
// surface's envelope (D-1481-B precedent).
//
// All state is caller-supplied; nothing here holds a
// module singleton. Malformed input refuses with a
// structured KernelError whose code starts with
// 'group-history/'.

import { deflateSync, inflateSync } from 'node:zlib'

import { foldedUserServer } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'
import { copyIntrinsicBytes, intrinsicByteLength } from '../kernel/safe-render.js'
import { effectiveContentKindOf, groupStatusOf } from './content.js'
import { isGroupStatusAddonKind, type ContentInput } from './message-proto.js'

/** Recorded selection cap: at most 100 shared messages. */
export const GROUP_HISTORY_MAX_MESSAGES = 100
/** Recorded selection window: the last 30 days. */
export const GROUP_HISTORY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
/** Recorded pinned ride-along cap: at most 1 out-of-window pin. */
export const GROUP_HISTORY_MAX_PINNED = 1
/** Local bound on a decompressed history payload (invariant A). */
export const GROUP_HISTORY_MAX_PLAIN_BYTES = 8 * 1024 * 1024

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`group-history/${code}`, message, context)
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

const isBytes = (value: unknown): value is Uint8Array => {
	try {
		return value instanceof Uint8Array
	} catch {
		return false
	}
}

/** One message offered to the history selection. */
export interface GroupHistoryCandidate {
	id: string
	/** The author address (the dedupe key's participant). */
	participant: string
	fromMe: boolean
	/** Epoch milliseconds the message was sent. */
	timestampMs: number
	content: ContentInput
	/** The message is in an error state; errored messages never share. */
	error?: boolean
	/** The message is pinned in the group. */
	pinned?: boolean
	/** Disappearing expiry (epoch ms); an expired message never shares. */
	expiresAtMs?: number
}

/** One poll's add-option list for the history receiver. */
export interface PollAddOptionList {
	pollMessageId: string
	name: string
	options: string[]
}

const reqCandidate = (value: unknown, index: number): GroupHistoryCandidate => {
	if (!isRecord(value)) {
		fail('invalid-input', `a group history candidate at index ${index} must be an object`, { index })
	}

	const record = value as Record<string, unknown>
	const read = (field: string): unknown => {
		try {
			return record[field]
		} catch {
			return fail('invalid-input', `a group history candidate at index ${index} could not be read (an accessor threw)`, { index, field })
		}
	}

	const id = read('id')
	const participant = read('participant')
	const fromMe = read('fromMe')
	const timestampMs = read('timestampMs')
	const content = read('content')
	const error = read('error')
	const pinned = read('pinned')
	const expiresAtMs = read('expiresAtMs')
	if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
		fail('invalid-input', `a group history candidate at index ${index} needs a bounded string id`, { index })
	}

	if (typeof participant !== 'string' || participant.length === 0 || participant.length > 256) {
		fail('invalid-input', `a group history candidate at index ${index} needs a bounded string participant`, { index })
	}

	if (typeof fromMe !== 'boolean') {
		fail('invalid-input', `a group history candidate at index ${index} needs a boolean fromMe`, { index })
	}

	if (typeof timestampMs !== 'number' || !Number.isSafeInteger(timestampMs) || timestampMs < 0) {
		fail('invalid-input', `a group history candidate at index ${index} needs an epoch-millisecond timestampMs`, { index })
	}

	if (!isRecord(content)) {
		fail('invalid-input', `a group history candidate at index ${index} needs a content object`, { index })
	}

	for (const [field, flag] of [
		['error', error],
		['pinned', pinned]
	] as const) {
		if (flag !== undefined && typeof flag !== 'boolean') {
			fail('invalid-input', `a group history candidate at index ${index} states a non-boolean ${field}`, { index, field })
		}
	}

	if (expiresAtMs !== undefined && (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0)) {
		fail('invalid-input', `a group history candidate at index ${index} states an unreadable expiresAtMs`, { index })
	}

	return {
		id: id as string,
		participant: participant as string,
		fromMe: fromMe as boolean,
		timestampMs: timestampMs as number,
		content: content as ContentInput,
		...(error !== undefined ? { error: error as boolean } : {}),
		...(pinned !== undefined ? { pinned: pinned as boolean } : {}),
		...(expiresAtMs !== undefined ? { expiresAtMs: expiresAtMs as number } : {})
	}
}

const reqCandidates = (value: unknown): GroupHistoryCandidate[] => {
	let isArray = false
	try {
		isArray = Array.isArray(value)
	} catch {
		isArray = false
	}

	if (!isArray) {
		fail('invalid-input', 'group history candidates must be an array')
	}

	return (value as unknown[]).map((entry, index) => reqCandidate(entry, index))
}

const reqNowMs = (value: unknown): number => {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		fail('invalid-input', 'group history selection needs an epoch-millisecond nowMs')
	}

	return value as number
}

/**
 * Whether one candidate may share at all (HB-795
 * addendum 90): a post shape (add-on/protocol kinds
 * excluded, judged through forward layers), never
 * view-once, never group-status, never errored, never an
 * expired disappearing message.
 */
const isShareable = (candidate: GroupHistoryCandidate, nowMs: number): boolean => {
	if (candidate.error === true) {
		return false
	}

	if (candidate.expiresAtMs !== undefined && candidate.expiresAtMs <= nowMs) {
		return false
	}

	let kind: string
	try {
		kind = effectiveContentKindOf(candidate.content)
	} catch {
		return false
	}

	if (isGroupStatusAddonKind(kind)) {
		return false
	}

	if (kind.includes('viewOnce') || kind.includes('ViewOnce')) {
		return false
	}

	try {
		if (groupStatusOf(candidate.content)) {
			return false
		}
	} catch {
		return false
	}

	const inner = (candidate.content as Record<string, unknown>)[kind]
	if (isRecord(inner)) {
		let viewOnce: unknown
		try {
			viewOnce = inner['viewOnce']
		} catch {
			return false
		}

		if (viewOnce === true) {
			return false
		}
	}

	return true
}

const MEDIA_KINDS: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'document', 'sticker', 'stickerAudio'])

/**
 * Select the messages one history share carries (HB-795
 * addendum 90): shareable candidates inside the 30-day
 * window, deduplicated by id:participant:fromMe (first
 * occurrence wins), newest 100 kept, answered in
 * chronological order.
 */
export const selectGroupHistoryMessages = (candidates: unknown, nowMs: unknown): GroupHistoryCandidate[] => {
	const now = reqNowMs(nowMs)
	const windowStart = now - GROUP_HISTORY_WINDOW_MS
	const seen = new Set<string>()
	const selected: GroupHistoryCandidate[] = []
	for (const candidate of reqCandidates(candidates)) {
		if (candidate.timestampMs < windowStart || candidate.timestampMs > now) {
			continue
		}

		if (!isShareable(candidate, now)) {
			continue
		}

		const key = `${candidate.id}:${candidate.participant}:${candidate.fromMe ? '1' : '0'}`
		if (seen.has(key)) {
			continue
		}

		seen.add(key)
		selected.push(candidate)
	}

	selected.sort((a, b) => a.timestampMs - b.timestampMs)
	return selected.slice(-GROUP_HISTORY_MAX_MESSAGES)
}

/**
 * Select the pinned ride-along (HB-795 addendum 90): at
 * most one pinned, non-media, shareable message from
 * OUTSIDE the selection window — the newest such pin —
 * so a long-lived pin survives a history share that the
 * window alone would drop.
 */
export const selectOutOfWindowPinnedMessages = (candidates: unknown, nowMs: unknown): GroupHistoryCandidate[] => {
	const now = reqNowMs(nowMs)
	const windowStart = now - GROUP_HISTORY_WINDOW_MS
	let newest: GroupHistoryCandidate | undefined
	for (const candidate of reqCandidates(candidates)) {
		if (candidate.pinned !== true || candidate.timestampMs >= windowStart) {
			continue
		}

		if (!isShareable(candidate, now)) {
			continue
		}

		let kind: string
		try {
			kind = effectiveContentKindOf(candidate.content)
		} catch {
			continue
		}

		if (MEDIA_KINDS.has(kind)) {
			continue
		}

		if (newest === undefined || candidate.timestampMs > newest.timestampMs) {
			newest = candidate
		}
	}

	return newest === undefined ? [] : [newest]
}

/**
 * Build the poll add-option lists for a selection (HB-795
 * addendum 90): one list per selected poll creation,
 * naming the poll message and its options in stated
 * order, deduplicated — the list a history receiver
 * renders the poll from.
 */
export const buildPollAddOptionLists = (selected: unknown): PollAddOptionList[] => {
	const lists: PollAddOptionList[] = []
	for (const candidate of reqCandidates(selected)) {
		let kind: string
		try {
			kind = effectiveContentKindOf(candidate.content)
		} catch {
			continue
		}

		if (kind !== 'pollCreation') {
			continue
		}

		const inner = (candidate.content as Record<string, unknown>)['pollCreation']
		if (!isRecord(inner)) {
			continue
		}

		let name: unknown
		let options: unknown
		try {
			name = inner['name']
			options = inner['options']
		} catch {
			continue
		}

		if (typeof name !== 'string' || !Array.isArray(options)) {
			continue
		}

		const cleanOptions: string[] = []
		const seenOptions = new Set<string>()
		for (const option of options as unknown[]) {
			if (typeof option === 'string' && option.length > 0 && !seenOptions.has(option)) {
				seenOptions.add(option)
				cleanOptions.push(option)
			}
		}

		lists.push({ pollMessageId: candidate.id, name, options: cleanOptions })
	}

	return lists
}

/**
 * Compress one history payload with zlib (RFC 1950, the
 * recorded bundle compression). The payload is the
 * caller's serialized selection; the wire bundle that
 * would carry it is deferred (see buildGroupHistoryBundle).
 */
export const compressGroupHistory = (payload: unknown): Uint8Array => {
	if (!isBytes(payload) || intrinsicByteLength(payload) === 0) {
		fail('invalid-input', 'compressGroupHistory requires a non-empty Uint8Array payload')
	}

	if (intrinsicByteLength(payload as Uint8Array) > GROUP_HISTORY_MAX_PLAIN_BYTES) {
		fail('invalid-input', 'a group history payload exceeds the plain-size bound')
	}

	return new Uint8Array(deflateSync(Buffer.from(copyIntrinsicBytes(payload as Uint8Array))))
}

/** Open one zlib history payload; corrupt bytes refuse structured, never partial. */
export const decompressGroupHistory = (payload: unknown): Uint8Array => {
	if (!isBytes(payload) || intrinsicByteLength(payload) === 0) {
		fail('invalid-input', 'decompressGroupHistory requires a non-empty Uint8Array payload')
	}

	try {
		const opened = inflateSync(Buffer.from(copyIntrinsicBytes(payload as Uint8Array)), { maxOutputLength: GROUP_HISTORY_MAX_PLAIN_BYTES })
		return new Uint8Array(opened)
	} catch {
		return fail('decompress-failed', 'a group history payload did not inflate (corrupt bytes or past the plain-size bound)')
	}
}

/** Inputs of the history retry authorization verdict. */
export interface GroupHistoryRetryAuthInput {
	/** The member the history bundle was built for. */
	bundleRecipient: string
	/** The address asking for the bundle again. */
	requester: string
	/** Our own phone-number id, when known. */
	ownId?: string
	/** Our own LID id, when known. */
	ownLid?: string
	/** Linked alternate forms of one address (the identity map's PN/LID link). */
	alternatesOf?: (jid: string) => readonly string[]
}

const addressKeyOf = (jid: string): string => {
	const parsed = parseJid(jid)
	if (parsed === undefined) {
		return jid
	}

	return `${parsed.user}@${foldedUserServer(parsed.server)}`
}

const addressForms = (jid: string | undefined, alternatesOf: GroupHistoryRetryAuthInput['alternatesOf']): Set<string> => {
	const forms = new Set<string>()
	if (jid === undefined || jid.length === 0) {
		return forms
	}

	forms.add(addressKeyOf(jid))
	if (alternatesOf !== undefined) {
		let alternates: readonly string[] = []
		try {
			alternates = alternatesOf(jid)
		} catch {
			alternates = []
		}

		for (const alternate of alternates) {
			if (typeof alternate === 'string' && alternate.length > 0) {
				forms.add(addressKeyOf(alternate))
			}
		}
	}

	return forms
}

/**
 * The recorded history retry authorization (HB-795
 * addendum 90): a retry bundle is served only to the
 * bundle's recipient or to an own device — the requester
 * must match the recipient or one of our own ids, in any
 * linked PN/LID or hosted spelling. Everyone else is
 * refused before any session work; this predicate is the
 * whole verdict, pure and total.
 */
export const authorizeGroupHistoryRetry = (input: GroupHistoryRetryAuthInput): boolean => {
	if (!isRecord(input)) {
		return false
	}

	const read = (field: string): unknown => {
		try {
			return (input as Record<string, unknown>)[field]
		} catch {
			return undefined
		}
	}

	const recipient = read('bundleRecipient')
	const requester = read('requester')
	if (typeof recipient !== 'string' || recipient.length === 0 || typeof requester !== 'string' || requester.length === 0) {
		return false
	}

	const alternatesOf = read('alternatesOf')
	const alternates = typeof alternatesOf === 'function' ? (alternatesOf as GroupHistoryRetryAuthInput['alternatesOf']) : undefined
	const requesterKey = addressKeyOf(requester)
	if (addressForms(recipient, alternates).has(requesterKey)) {
		return true
	}

	const ownId = read('ownId')
	const ownLid = read('ownLid')
	if (typeof ownId === 'string' && addressForms(ownId, alternates).has(requesterKey)) {
		return true
	}

	if (typeof ownLid === 'string' && addressForms(ownLid, alternates).has(requesterKey)) {
		return true
	}

	return false
}

/**
 * DEFERRED: the history bundle's wire construction (HB-795
 * addendum 90). The bundle proto's field numbers, the
 * reporting node's stanza shape and the reporting-token
 * derivation are not recorded, so no bundle bytes are
 * fabricated here. The recorded halves — selection,
 * pinned ride-along, poll lists, zlib compression and
 * retry authorization — are allocated above; a caller
 * holding the missing shapes builds on them.
 */
export const buildGroupHistoryBundle = (): never =>
	fail(
		'deferred-wire-shape',
		'the group history bundle wire shape is not recorded (bundle proto fields, reporting node, reporting token), so no bundle is fabricated for it',
		{ surface: 'group-history-bundle', missing: ['bundle-proto-fields', 'reporting-node', 'reporting-token'] }
	)
