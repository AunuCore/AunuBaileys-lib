// History-sync proto surface (D-1481-H) — recorded names, deferred wire shape.
//
// The recon record for this delta lists exactly one message type name
// and ten field names, and nothing else: no field numbers, no wire
// types, no parent messages, no enum semantics. Inventing any of that
// would produce bytes no peer recognizes and a golden vector that
// proves nothing, so this module ships the recorded registry plus a
// structured guard — and no encoder. See
// spec/catalog-fragments/p2-auth-proto.md Bagian H for the full
// deferral record and what evidence would close it.

import { KernelError } from '../kernel/errors.js'

/** Message type names recorded for the history-sync delta. */
export const HISTORY_SYNC_RECORDED_MESSAGE_TYPES = ['RecoverableHistoryConversation'] as const

export type HistorySyncRecordedMessageType = (typeof HISTORY_SYNC_RECORDED_MESSAGE_TYPES)[number]

/** Field names recorded for the history-sync delta, in the order recorded. */
export const HISTORY_SYNC_RECORDED_FIELDS = [
	'historyChatId',
	'groupHistoryToggleMode',
	'omittedConversationsProvided',
	'supportOmittedConversationIndex',
	'knownEpoch',
	'mutationNames',
	'refreshSupported',
	'isCtwaMessageReceived',
	'webviewInteraction',
	'transcript'
] as const

export type HistorySyncRecordedField = (typeof HISTORY_SYNC_RECORDED_FIELDS)[number]

/**
 * Guard for callers that reach for a history-sync wire shape: the
 * shape is deferred, and this fails loudly with a structured error
 * instead of letting a caller encode guessed field numbers. It takes
 * the recorded name being attempted so the error can name it.
 */
export const assertHistorySyncWireShapeKnown = (recordedName: string): never => {
	throw new KernelError(
		'content/history-sync-wire-shape-deferred',
		`the wire shape of ${recordedName} is not recorded in the protocol notes (no field number, wire type or parent message); encoding it would be a guess, so it is deferred`,
		{ recordedName }
	)
}

// ---- History-sync on-demand request (D-1481-H) ------------------------
//
// A second recorded surface for this delta: the parent type name, one
// member name, the request field name and its six field names are
// recorded — but the member's numeric value, the field numbers and the
// wire types are NOT. So this section ships a fully validated local
// descriptor plus a named refusal at the byte-encoding step, exactly
// like the deferred guard above: nothing here invents wire bytes.

/** Parent type name recorded for the on-demand history-sync request. */
export const HISTORY_SYNC_ON_DEMAND_TYPE_NAME = 'PeerDataOperationRequestType' as const

/** Member name recorded under the parent type; its numeric value is not recorded. */
export const HISTORY_SYNC_ON_DEMAND_MEMBER_NAME = 'HISTORY_SYNC_ON_DEMAND' as const

/** Request field name recorded for the on-demand history-sync request. */
export const HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME = 'historySyncOnDemandRequest' as const

/** Field names recorded for the on-demand request, in the order recorded. */
export const HISTORY_SYNC_ON_DEMAND_FIELDS = Object.freeze([
	'chatJid',
	'onDemandMsgCount',
	'accountLid',
	'oldestMsgId',
	'oldestMsgTimestampMs',
	'oldestMsgFromMe'
] as const)

export type HistorySyncOnDemandField = (typeof HISTORY_SYNC_ON_DEMAND_FIELDS)[number]

/** Host-inspectable registry of every name recorded for this surface. */
export const HISTORY_SYNC_ON_DEMAND_REGISTRY = Object.freeze({
	typeName: HISTORY_SYNC_ON_DEMAND_TYPE_NAME,
	memberName: HISTORY_SYNC_ON_DEMAND_MEMBER_NAME,
	requestFieldName: HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME,
	fields: HISTORY_SYNC_ON_DEMAND_FIELDS
})

/**
 * Local bound for `onDemandMsgCount`: a host-side sanity choice, not a
 * recorded wire fact. A single on-demand pull asking for more than this
 * many messages is treated as a caller bug, not a request to encode.
 */
export const HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT = 100

/** Caller input for the on-demand history-sync request descriptor. */
export interface HistorySyncOnDemandRequestInput {
	chatJid: string
	onDemandMsgCount: number
	accountLid: string
	oldestMsgId: string
	oldestMsgTimestampMs: number
	oldestMsgFromMe: boolean
}

/** Validated, frozen local descriptor carrying the recorded names plus the validated values. */
export interface HistorySyncOnDemandRequestDescriptor {
	readonly typeName: typeof HISTORY_SYNC_ON_DEMAND_TYPE_NAME
	readonly memberName: typeof HISTORY_SYNC_ON_DEMAND_MEMBER_NAME
	readonly requestFieldName: typeof HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME
	readonly fields: typeof HISTORY_SYNC_ON_DEMAND_FIELDS
	readonly chatJid: string
	readonly onDemandMsgCount: number
	readonly accountLid: string
	readonly oldestMsgId: string
	readonly oldestMsgTimestampMs: number
	readonly oldestMsgFromMe: boolean
}

const invalidOnDemandRequest = (field: string, message: string): never => {
	throw new KernelError('content/invalid-history-sync-on-demand-request', message, { field })
}

// fix2485 (HB-990 addendum 2): a lawful input carrying
// the definitive failure fields — acknowledged false, or
// a non-empty error/errors — beside its material is a
// request read marked failed, not a request to build.
// A throwing accessor is a failure verdict.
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
			field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0)
		return isRefusal(record.error) || isRefusal(record.errors)
	} catch {
		return true
	}
}

const CHAT_JID_SHAPE = /^[^@\s]+@[^@\s]+$/
const ACCOUNT_LID_SHAPE = /^[^@\s]+@lid$/

/**
 * Build a validated local descriptor for the recorded on-demand
 * history-sync request. Every field is shape-checked at this boundary;
 * a malformed field is rejected with a structured KernelError naming
 * the field, never coerced. The descriptor is data only — turning it
 * into bytes is refused by `encodeHistorySyncOnDemandRequest`, because
 * no field number or member value is recorded for this surface.
 */
export const buildHistorySyncOnDemandRequest = (input: HistorySyncOnDemandRequestInput): HistorySyncOnDemandRequestDescriptor => {
	const raw: unknown = input
	// HB-1004 addendum 241: Array.isArray throws on a revoked
	// proxy — the entry shape probe itself escaped raw
	// instead of taking the structured refusal below.
	let isArray = false
	try {
		isArray = Array.isArray(raw)
	} catch {
		isArray = true
	}

	if (typeof raw !== 'object' || raw === null || isArray) {
		invalidOnDemandRequest('request', 'the on-demand history-sync request input must be an object')
	}

	// fix2485 (HB-990 addendum 2): the definitive verdict
	// joins the shape verdict — refused material takes
	// the same invalid-request refusal an error-only
	// input already earned.
	if (hasDefinitiveFailureFields(raw)) {
		invalidOnDemandRequest('request', 'the on-demand history-sync request input carries definitive failure fields')
	}

	const record = raw as Record<string, unknown>
	// HB-1004 addendum 241: the field reads are pinned under
	// the same guard — a throwing field getter (or a revoked
	// record that passed the typeof probe) escaped raw
	// between the shape verdict and the field verdicts.
	const readField = (field: string): unknown => {
		try {
			return record[field]
		} catch {
			return invalidOnDemandRequest('request', 'the on-demand history-sync request input could not be read (an accessor threw)')
		}
	}

	const chatJid = readField('chatJid')
	if (typeof chatJid !== 'string' || !CHAT_JID_SHAPE.test(chatJid)) {
		invalidOnDemandRequest('chatJid', 'chatJid must be a non-empty JID-shaped address string (user@server)')
	}

	const onDemandMsgCount = readField('onDemandMsgCount')
	if (typeof onDemandMsgCount !== 'number' || !Number.isSafeInteger(onDemandMsgCount) || onDemandMsgCount < 1 || onDemandMsgCount > HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT) {
		invalidOnDemandRequest('onDemandMsgCount', `onDemandMsgCount must be a positive safe integer no larger than ${HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT}`)
	}

	const accountLid = readField('accountLid')
	if (typeof accountLid !== 'string' || !ACCOUNT_LID_SHAPE.test(accountLid)) {
		invalidOnDemandRequest('accountLid', 'accountLid must be a non-empty address string ending in @lid')
	}

	const oldestMsgId = readField('oldestMsgId')
	if (typeof oldestMsgId !== 'string' || oldestMsgId.trim().length === 0) {
		invalidOnDemandRequest('oldestMsgId', 'oldestMsgId must be a non-empty string')
	}

	const oldestMsgTimestampMs = readField('oldestMsgTimestampMs')
	if (typeof oldestMsgTimestampMs !== 'number' || !Number.isSafeInteger(oldestMsgTimestampMs) || oldestMsgTimestampMs < 0) {
		invalidOnDemandRequest('oldestMsgTimestampMs', 'oldestMsgTimestampMs must be a safe integer >= 0')
	}

	const oldestMsgFromMe = readField('oldestMsgFromMe')
	if (typeof oldestMsgFromMe !== 'boolean') {
		invalidOnDemandRequest('oldestMsgFromMe', 'oldestMsgFromMe must be a boolean')
	}

	return Object.freeze({
		typeName: HISTORY_SYNC_ON_DEMAND_TYPE_NAME,
		memberName: HISTORY_SYNC_ON_DEMAND_MEMBER_NAME,
		requestFieldName: HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME,
		fields: HISTORY_SYNC_ON_DEMAND_FIELDS,
		chatJid: chatJid as string,
		onDemandMsgCount: onDemandMsgCount as number,
		accountLid: accountLid as string,
		oldestMsgId: oldestMsgId as string,
		oldestMsgTimestampMs: oldestMsgTimestampMs as number,
		oldestMsgFromMe: oldestMsgFromMe as boolean
	})
}

/**
 * Byte-encoding step for the on-demand history-sync request: always
 * refused by name. The member's numeric value and every field number
 * are unrecorded, so any bytes produced here would be invented.
 */
export const encodeHistorySyncOnDemandRequest = (descriptor: HistorySyncOnDemandRequestDescriptor): never => {
	// HB-903: a null descriptor used to reach `descriptor.requestFieldName`
	// and surface as a raw TypeError. Refuse a missing descriptor with the
	// same structured error, naming the recorded constants instead of
	// dereferencing the absent value.
	if (descriptor === null || descriptor === undefined) {
		throw new KernelError(
			'content/history-sync-on-demand-wire-unrecorded',
			`the wire shape of ${HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME} is not recorded in the protocol notes (no member value, field number or wire type for ${HISTORY_SYNC_ON_DEMAND_MEMBER_NAME}); encoding it would be a guess, so it is refused`,
			{ recordedName: HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME, memberName: HISTORY_SYNC_ON_DEMAND_MEMBER_NAME }
		)
	}

	// HB-1004 addendum 241: the descriptor reads take the
	// same guard — a revoked descriptor threw raw here,
	// replacing the structured refusal this function exists
	// to produce. Unreadable names fall back to the recorded
	// constants the refusal already names.
	let requestFieldName: string = HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME
	let memberName: string = HISTORY_SYNC_ON_DEMAND_MEMBER_NAME
	try {
		if (typeof descriptor.requestFieldName === 'string') {
			requestFieldName = descriptor.requestFieldName
		}

		if (typeof descriptor.memberName === 'string') {
			memberName = descriptor.memberName
		}
	} catch {
		// The recorded constants above stand.
	}

	throw new KernelError(
		'content/history-sync-on-demand-wire-unrecorded',
		`the wire shape of ${requestFieldName} is not recorded in the protocol notes (no member value, field number or wire type for ${memberName}); encoding it would be a guess, so it is refused`,
		{ recordedName: HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME, memberName: HISTORY_SYNC_ON_DEMAND_MEMBER_NAME }
	)
}
