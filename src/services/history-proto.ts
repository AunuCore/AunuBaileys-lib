// History-sync payload protobuf: a hand-built decoder for the
// HistorySync document the phone pushes to a linked device inside a
// history-sync notification. Field numbers and sub-message layouts
// are the recorded history-sync schema facts; the decoder structure,
// validation and public shape names are this layer's own.
//
// The document is receive-only: nothing here encodes a HistorySync.
// Every field read is shape-guarded (a field arriving with the wrong
// wire type is ignored, never dereferenced), and every number is
// sanitised to a finite in-range value at this boundary. Embedded
// chat messages are decoded by re-entering the message-content
// parser (parseMessageProto), so a history message carries exactly
// the content shapes the live receive path produces.

import { KernelError } from '../kernel/errors.js'
import { readProtoFields, type ProtoField } from '../kernel/session/proto.js'
import { parseMessageProto, type MessageKeyInput, type ParsedMessage } from './message-proto.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

/**
 * fix2423 (HB-990 addendum 1): whether lawful history
 * material carries the definitive failure fields —
 * acknowledged false, or a non-empty error/errors — beside
 * the material itself. Such material is a read its port
 * marked failed, so each site below gives it the verdict
 * malformed material already takes there instead of
 * decoding or converting it. The empty spellings (0, '',
 * []) stay non-definitive, and an unreadable field is no
 * data, not a failure verdict.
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

		const error = record.error
		const errors = record.errors
		return (
			(error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
			(errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0))
		)
	} catch {
		return false
	}
}

/** History-sync types (recorded enum values). */
export const HISTORY_SYNC_TYPES = {
	INITIAL_BOOTSTRAP: 0,
	INITIAL_STATUS_V3: 1,
	FULL: 2,
	RECENT: 3,
	PUSH_NAME: 4,
	NON_BLOCKING_DATA: 5,
	ON_DEMAND: 6,
	RECENT_CONVERSATIONS_ON_DEMAND: 9
} as const

/** Largest syncType value the recorded enum names. */
const MAX_SYNC_TYPE = 9
/** Largest message status value the recorded enum names. */
const MAX_MESSAGE_STATUS = 5
/** Largest unread count a conversation record may claim (a local sanity bound, not a wire fact). */
const MAX_UNREAD_COUNT = 1_000_000
/** Largest ephemeral expiration (seconds) a conversation record may claim: 366 days, mirroring the tree's other duration bounds. */
const MAX_EPHEMERAL_EXPIRATION_SEC = 31_622_400
/** Largest progress value: a percentage. */
const MAX_PROGRESS = 100
/** Largest chunk order accepted: bounds a hostile chunk index the same way other wire counts are bounded. */
const MAX_CHUNK_ORDER = 1_000_000
/**
 * HB-982 addendum 203 (fix1749): total records one document
 * may carry — conversations, their messages, status
 * messages, pushnames, mappings and past-participant
 * records together. The per-level field caps multiplied
 * (1024 conversations x 1024 messages) with no total, so a
 * sub-megabyte compressed blob retained over a million
 * message objects; past this written total the document is
 * refused whole, never trimmed silently.
 */
export const MAX_HISTORY_DOCUMENT_OBJECTS = 100_000

interface HistoryObjectBudget {
	remaining: number
}

const chargeHistoryObjects = (budget: HistoryObjectBudget, count: number): void => {
	budget.remaining -= count
	if (budget.remaining < 0) {
		fail('invalid-history-sync', 'a history-sync document carries more records than the written total', {
			limit: MAX_HISTORY_DOCUMENT_OBJECTS
		})
	}
}

// ---- field helpers (wire-type guarded) --------------------------------------

const fBytes = (fields: ProtoField[], field: number): Uint8Array | undefined =>
	fields.find((entry) => entry.field === field)?.bytes

const fAllBytes = (fields: ProtoField[], field: number): Uint8Array[] =>
	fields.filter((entry) => entry.field === field && entry.bytes !== undefined).map((entry) => entry.bytes as Uint8Array)

const fString = (fields: ProtoField[], field: number): string | undefined => {
	const bytes = fBytes(fields, field)
	return bytes === undefined ? undefined : new TextDecoder().decode(bytes)
}

const fVarint = (fields: ProtoField[], field: number): bigint | undefined =>
	fields.find((entry) => entry.field === field)?.varint

/** A wire number sanitised to a finite integer inside [0, max]; anything else reads as absent. */
const fCount = (fields: ProtoField[], field: number, max: number): number | undefined => {
	const raw = fVarint(fields, field)
	if (raw === undefined || raw < 0n || raw > BigInt(max)) {
		return undefined
	}

	return Number(raw)
}

/** A wire timestamp (seconds or milliseconds) sanitised to a finite non-negative safe integer. */
const fTimestamp = (fields: ProtoField[], field: number): number | undefined => {
	const raw = fVarint(fields, field)
	if (raw === undefined || raw < 0n || raw > BigInt(Number.MAX_SAFE_INTEGER)) {
		return undefined
	}

	return Number(raw)
}

const fBool = (fields: ProtoField[], field: number): boolean | undefined => {
	const raw = fVarint(fields, field)
	return raw === undefined ? undefined : raw !== 0n
}

// ---- public shapes ------------------------------------------------------------

/** A decoded message key (recorded layout: remoteJid = 1, fromMe = 2, id = 3, participant = 4). */
export interface HistoryMessageKey {
	remoteJid: string
	fromMe?: boolean
	id: string
	participant?: string
}

/**
 * One message inside a history conversation: the decoded
 * WebMessageInfo (key = 1, message = 2, messageTimestamp = 3,
 * status = 4, participant = 5, pushName = 19, messageSecret = 49,
 * messageAddOns = 68). `message` is the content parser's output for
 * the embedded message bytes; it is absent when the record carries
 * no decodable content. messageAddOns are kept as raw bytes — this
 * layer records their presence without inventing a decode for them.
 */
export interface HistoryWebMessage {
	key: HistoryMessageKey
	message?: ParsedMessage
	messageTimestamp?: number
	status?: number
	participant?: string
	pushName?: string
	messageSecret?: Uint8Array
	messageAddOns?: Uint8Array[]
}

/** A message as listed inside a conversation (HistorySyncMsg: message = 1, msgOrderId = 2). */
export interface HistorySyncMsgEntry {
	message?: HistoryWebMessage
	msgOrderId?: number
}

/**
 * One conversation of a HistorySync document. Field numbers follow
 * the recorded layout: id = 1, messages = 2, lastMsgTimestamp = 5,
 * unreadCount = 6, readOnly = 7, ephemeralExpiration = 9,
 * conversationTimestamp = 12, name = 13, archived = 16,
 * participant = 20, pinned = 24, muteEndTime = 25, displayName = 38,
 * pnJid = 39, lidJid = 42, username = 43, accountLid = 49.
 * `participant` (field 20) is decoded defensively: its inner layout
 * is not part of the recorded facts for this layer, so the raw bytes
 * are carried instead of guessed sub-fields.
 */
export interface HistoryConversation {
	id: string
	messages: HistorySyncMsgEntry[]
	lastMsgTimestamp?: number
	unreadCount?: number
	readOnly?: boolean
	ephemeralExpiration?: number
	conversationTimestamp?: number
	name?: string
	archived?: boolean
	participantRecords?: Uint8Array[]
	pinned?: number
	muteEndTime?: number
	displayName?: string
	pnJid?: string
	lidJid?: string
	username?: string
	accountLid?: string
}

/** A pushname record (Pushname: id = 1, pushname = 2). */
export interface HistoryPushname {
	id: string
	pushname?: string
}

/** A phone-number ↔ LID mapping record (pnJid = 1, lidJid = 2). */
export interface HistoryPhoneNumberToLidMapping {
	pnJid: string
	lidJid: string
}

/**
 * A decoded HistorySync document: syncType = 1, conversations = 2,
 * statusV3Messages = 3, chunkOrder = 5, progress = 6, pushnames = 7,
 * pastParticipants = 12, phoneNumberToLidMappings = 15.
 * pastParticipants records are carried raw: their inner layout is
 * not part of the recorded facts for this layer.
 */
export interface HistorySyncDocument {
	syncType?: number
	conversations: HistoryConversation[]
	statusV3Messages: HistoryWebMessage[]
	chunkOrder?: number
	progress?: number
	pushnames: HistoryPushname[]
	pastParticipants: Uint8Array[]
	phoneNumberToLidMappings: HistoryPhoneNumberToLidMapping[]
}

// ---- decoders -----------------------------------------------------------------

const decodeMessageKey = (bytes: Uint8Array): HistoryMessageKey => {
	const fields = readProtoFields(bytes)
	const key: HistoryMessageKey = {
		remoteJid: fString(fields, 1) ?? '',
		id: fString(fields, 3) ?? ''
	}
	const fromMe = fBool(fields, 2)
	if (fromMe !== undefined) {
		key.fromMe = fromMe
	}

	const participant = fString(fields, 4)
	if (participant !== undefined) {
		key.participant = participant
	}

	return key
}

/** Convert a decoded history key to the message layer's key shape. */
export const historyKeyToMessageKey = (key: HistoryMessageKey): MessageKeyInput => {
	// fix2423: a key carrying the definitive failure fields
	// is a key read marked failed, not an identity to
	// convert; a non-record key takes the same refusal.
	if (!key || typeof key !== 'object' || hasDefinitiveFailureFields(key)) {
		fail('invalid-history-sync', 'a history message key carrying definitive failure fields cannot be converted')
	}

	const out: MessageKeyInput = { chat: key.remoteJid, id: key.id }
	if (key.fromMe !== undefined) {
		out.fromMe = key.fromMe
	}

	if (key.participant !== undefined) {
		out.participant = key.participant
	}

	return out
}

const decodeWebMessageInfo = (bytes: Uint8Array): HistoryWebMessage => {
	const fields = readProtoFields(bytes)
	const keyBytes = fBytes(fields, 1)
	const out: HistoryWebMessage = {
		key: keyBytes !== undefined ? decodeMessageKey(keyBytes) : { remoteJid: '', id: '' }
	}
	const messageBytes = fBytes(fields, 2)
	if (messageBytes !== undefined && messageBytes.length > 0) {
		// A content shape this layer does not know must not sink the
		// whole history document: the record survives with its key
		// and metadata, the content slot stays empty.
		try {
			out.message = parseMessageProto(messageBytes)
		} catch {
			// Content slot stays empty (see the note above).
		}
	}

	const timestamp = fTimestamp(fields, 3)
	if (timestamp !== undefined) {
		out.messageTimestamp = timestamp
	}

	const status = fCount(fields, 4, MAX_MESSAGE_STATUS)
	if (status !== undefined) {
		out.status = status
	}

	const participant = fString(fields, 5)
	if (participant !== undefined) {
		out.participant = participant
	}

	const pushName = fString(fields, 19)
	if (pushName !== undefined) {
		out.pushName = pushName
	}

	const messageSecret = fBytes(fields, 49)
	if (messageSecret !== undefined) {
		out.messageSecret = messageSecret
	}

	const addOns = fAllBytes(fields, 68)
	if (addOns.length > 0) {
		out.messageAddOns = addOns
	}

	return out
}

const decodeConversation = (bytes: Uint8Array, budget: HistoryObjectBudget): HistoryConversation => {
	const fields = readProtoFields(bytes)
	const messageEntries = fAllBytes(fields, 2)
	chargeHistoryObjects(budget, messageEntries.length)
	const conversation: HistoryConversation = {
		id: fString(fields, 1) ?? '',
		messages: messageEntries.map((entryBytes) => {
			const entryFields = readProtoFields(entryBytes)
			const entry: HistorySyncMsgEntry = {}
			const messageBytes = fBytes(entryFields, 1)
			if (messageBytes !== undefined) {
				entry.message = decodeWebMessageInfo(messageBytes)
			}

			const msgOrderId = fTimestamp(entryFields, 2)
			if (msgOrderId !== undefined) {
				entry.msgOrderId = msgOrderId
			}

			return entry
		})
	}
	const lastMsgTimestamp = fTimestamp(fields, 5)
	if (lastMsgTimestamp !== undefined) {
		conversation.lastMsgTimestamp = lastMsgTimestamp
	}

	const unreadCount = fCount(fields, 6, MAX_UNREAD_COUNT)
	if (unreadCount !== undefined) {
		conversation.unreadCount = unreadCount
	}

	const readOnly = fBool(fields, 7)
	if (readOnly !== undefined) {
		conversation.readOnly = readOnly
	}

	const ephemeralExpiration = fCount(fields, 9, MAX_EPHEMERAL_EXPIRATION_SEC)
	if (ephemeralExpiration !== undefined) {
		conversation.ephemeralExpiration = ephemeralExpiration
	}

	const conversationTimestamp = fTimestamp(fields, 12)
	if (conversationTimestamp !== undefined) {
		conversation.conversationTimestamp = conversationTimestamp
	}

	const name = fString(fields, 13)
	if (name !== undefined) {
		conversation.name = name
	}

	const archived = fBool(fields, 16)
	if (archived !== undefined) {
		conversation.archived = archived
	}

	const participantRecords = fAllBytes(fields, 20)
	chargeHistoryObjects(budget, participantRecords.length)
	if (participantRecords.length > 0) {
		conversation.participantRecords = participantRecords
	}

	const pinned = fTimestamp(fields, 24)
	if (pinned !== undefined) {
		conversation.pinned = pinned
	}

	const muteEndTime = fTimestamp(fields, 25)
	if (muteEndTime !== undefined) {
		conversation.muteEndTime = muteEndTime
	}

	const displayName = fString(fields, 38)
	if (displayName !== undefined) {
		conversation.displayName = displayName
	}

	const pnJid = fString(fields, 39)
	if (pnJid !== undefined) {
		conversation.pnJid = pnJid
	}

	const lidJid = fString(fields, 42)
	if (lidJid !== undefined) {
		conversation.lidJid = lidJid
	}

	const username = fString(fields, 43)
	if (username !== undefined) {
		conversation.username = username
	}

	const accountLid = fString(fields, 49)
	if (accountLid !== undefined) {
		conversation.accountLid = accountLid
	}

	return conversation
}

/**
 * Decode one HistorySync document from its inflated bytes. A payload
 * that is not bytes at all is refused with a structured error; a
 * malformed inner record fails the same way the kernel reader fails
 * (its structured SessionError propagates unchanged).
 */
export const decodeHistorySync = (bytes: Uint8Array): HistorySyncDocument => {
	// fix2423: document bytes carrying the definitive
	// failure fields are a document read marked failed,
	// not a HistorySync payload to decode.
	if (!(bytes instanceof Uint8Array) || hasDefinitiveFailureFields(bytes)) {
		fail('invalid-history-sync', 'a history-sync payload must be a Uint8Array of wire bytes', {
			received: bytes === null ? 'null' : typeof bytes
		})
	}

	const fields = readProtoFields(bytes as Uint8Array)
	const budget: HistoryObjectBudget = { remaining: MAX_HISTORY_DOCUMENT_OBJECTS }
	const conversationEntries = fAllBytes(fields, 2)
	const statusEntries = fAllBytes(fields, 3)
	const pushnameEntries = fAllBytes(fields, 7)
	const pastParticipantEntries = fAllBytes(fields, 12)
	const mappingEntries = fAllBytes(fields, 15)
	chargeHistoryObjects(
		budget,
		conversationEntries.length + statusEntries.length + pushnameEntries.length + pastParticipantEntries.length + mappingEntries.length
	)
	const document: HistorySyncDocument = {
		conversations: conversationEntries.map((entry) => decodeConversation(entry, budget)),
		statusV3Messages: statusEntries.map((entry) => decodeWebMessageInfo(entry)),
		pushnames: pushnameEntries.map((entry) => {
			const entryFields = readProtoFields(entry)
			const pushname: HistoryPushname = { id: fString(entryFields, 1) ?? '' }
			const name = fString(entryFields, 2)
			if (name !== undefined) {
				pushname.pushname = name
			}

			return pushname
		}),
		pastParticipants: pastParticipantEntries,
		phoneNumberToLidMappings: mappingEntries.map((entry) => {
			const entryFields = readProtoFields(entry)
			return {
				pnJid: fString(entryFields, 1) ?? '',
				lidJid: fString(entryFields, 2) ?? ''
			}
		})
	}
	const syncType = fCount(fields, 1, MAX_SYNC_TYPE)
	if (syncType !== undefined) {
		document.syncType = syncType
	}

	const chunkOrder = fCount(fields, 5, MAX_CHUNK_ORDER)
	if (chunkOrder !== undefined) {
		document.chunkOrder = chunkOrder
	}

	const progress = fCount(fields, 6, MAX_PROGRESS)
	if (progress !== undefined) {
		document.progress = progress
	}

	return document
}
