// History-sync receive pipeline: takes a history-sync notification
// (protocol message type 5, parsed by message-proto), downloads or
// inlines its HistorySync document, and surfaces the processed
// result on the service bus as 'messaging-history.set', with
// 'messaging-history.status' tracking per-sync-type completion.
//
// Processing semantics follow the recorded history-sync behaviour:
//   - Only our own (fromMe) notifications are processed — the phone
//     pushes history to its linked devices, never the other way.
//   - Only the processable sync types are handled
//     (PROCESSABLE_HISTORY_TYPES); the caller's predicate
//     (shouldSyncHistoryMessage, default: every type except FULL)
//     may refuse a notification on top of that.
//   - A notification either carries its first chunk inline
//     (initialHistBootstrapInlinePayload: zlib-deflated HistorySync
//     bytes) or names a media blob that is downloaded with the
//     'md-msg-hist' media type and decrypted by the media service;
//     the plaintext is zlib-inflated and decoded either way.
//   - Conversations become chats (each holding its LAST message
//     only), contacts and a flat message list; pushname syncs become
//     contacts; LID ↔ phone-number mappings are collected from the
//     document's mapping records, from conversation address fields,
//     and — as a fallback — from message participants whose key and
//     participant fields carry the two address forms.
//   - Status tracking: the first INITIAL_BOOTSTRAP chunk completes
//     explicitly, once; a RECENT chunk at progress 100 completes
//     explicitly, once, and clears the pause timer; any other RECENT
//     chunk (re)arms the pause timer, whose expiry reports the sync
//     as paused (non-explicit), once.
//
// isLatest boundary: the credentials this tree carries have no
// processed-history record, so "latest" cannot be derived from
// account state. It is therefore defined per service instance: the
// first chunk an instance processes is its latest (isLatest true),
// every later chunk is not. A host that restarts the service mid-sync
// will see isLatest true again for its new first chunk — that is the
// recorded limit of this definition, not an oversight.
//
// All state lives on the instance (no module singletons: the dual
// ESM/CJS build may load two copies of this module in one process).
// The pause timer is owned by the service and cleared by dispose().

import { inflateSync } from 'node:zlib'

import type { TypedBus } from '../bus/bus.js'
import { KernelError } from '../kernel/errors.js'
import type {
	MessagingHistoryChat,
	MessagingHistoryContact,
	MessagingHistoryLidPnMapping,
	MessagingHistoryMessage,
	ServiceEventMap
} from './events-config.js'
import { decodeHistorySync, type HistoryConversation, type HistorySyncDocument, type HistoryWebMessage } from './history-proto.js'
import type { DownloadRequest } from './media.js'
import type { HistorySyncNotificationInput } from './message-proto.js'

/** Sync types the pipeline processes (recorded list, in recorded order). */
// Frozen (HB-988 add. 6): the gate in handleNotification reads this
// list live; mutating the export must not admit or refuse sync types.
export const PROCESSABLE_HISTORY_TYPES: readonly number[] = Object.freeze([0, 4, 3, 2, 6, 5, 1])

/** Default pause horizon for a RECENT sync: a chunk arriving later than this after the previous one reads as paused. */
export const HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000

const SYNC_TYPE_INITIAL_BOOTSTRAP = 0
const SYNC_TYPE_RECENT = 3
const SYNC_TYPE_FULL = 2
const SYNC_TYPE_PUSH_NAME = 4

/** Sync types whose conversations become chats/contacts/messages. */
const CONVERSATION_SYNC_TYPES: ReadonlySet<number> = new Set([0, 3, 2, 6])

/** Largest pause timeout accepted: the 32-bit platform timer range. */
const MAX_TIMER_MS = 2_147_483_647

/** The downloader the pipeline needs: the media service's download entry point, structurally. */
export interface HistorySyncDownloader {
	downloadMedia(request: DownloadRequest): Promise<Uint8Array>
}

/** The notification as routed by the messages service: the parsed notification plus the stanza's own-direction flag. */
export interface HistorySyncRouteInput {
	notification: HistorySyncNotificationInput
	fromMe: boolean
}

export interface HistorySyncServiceOptions {
	/** Service bus the history events are emitted on. */
	bus: TypedBus<ServiceEventMap>
	/** Media downloader for the blob path; required unless every notification arrives inline. */
	downloader?: HistorySyncDownloader
	/**
	 * Predicate deciding whether a notification is processed, on top
	 * of the built-in gates. Default: accept every sync type except
	 * FULL. Receives the notification and the stanza's fromMe flag.
	 */
	shouldSyncHistoryMessage?: (input: HistorySyncRouteInput) => boolean
	/** Pause horizon for RECENT syncs in ms (injectable so tests can use a short one). Default: HISTORY_SYNC_PAUSED_TIMEOUT_MS. */
	pausedTimeoutMs?: number
}

/** The processed result of one history document — the 'messaging-history.set' payload fields before routing metadata is attached. */
export interface ProcessedHistory {
	chats: MessagingHistoryChat[]
	contacts: MessagingHistoryContact[]
	messages: MessagingHistoryMessage[]
	lidPnMappings: MessagingHistoryLidPnMapping[]
	pastParticipants: Uint8Array[]
	syncType?: number
	progress?: number
}

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`service/${code}`, message, context)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

/** Address-form check: a LID address is the one whose domain is the lid domain; a PN address carries the classic user domain. */
const isLidJid = (jid: string): boolean => jid.endsWith('@lid')
const isPnJid = (jid: string): boolean => jid.endsWith('@s.whatsapp.net')

const sanitizeCount = (value: number | undefined, max: number): number | undefined => {
	if (value === undefined || !Number.isFinite(value) || value < 0) {
		return undefined
	}

	return Math.min(Math.trunc(value), max)
}

const toHistoryMessage = (entry: HistoryWebMessage): MessagingHistoryMessage => {
	const message: MessagingHistoryMessage = {
		key: {
			remoteJid: entry.key.remoteJid,
			...(entry.key.fromMe !== undefined ? { fromMe: entry.key.fromMe } : {}),
			id: entry.key.id,
			...(entry.key.participant !== undefined ? { participant: entry.key.participant } : {})
		}
	}
	if (entry.message !== undefined) {
		message.message = entry.message
	}

	if (entry.messageTimestamp !== undefined) {
		message.messageTimestamp = entry.messageTimestamp
	}

	if (entry.status !== undefined) {
		message.status = entry.status
	}

	if (entry.participant !== undefined) {
		message.participant = entry.participant
	}

	if (entry.pushName !== undefined) {
		message.pushName = entry.pushName
	}

	if (entry.messageSecret !== undefined) {
		message.messageSecret = entry.messageSecret
	}

	return message
}

const toHistoryChat = (conversation: HistoryConversation): MessagingHistoryChat => {
	const chat: MessagingHistoryChat = { id: conversation.id }
	if (conversation.conversationTimestamp !== undefined) {
		chat.conversationTimestamp = conversation.conversationTimestamp
	}

	if (conversation.lastMsgTimestamp !== undefined) {
		chat.lastMsgTimestamp = conversation.lastMsgTimestamp
	}

	if (conversation.unreadCount !== undefined) {
		chat.unreadCount = conversation.unreadCount
	}

	if (conversation.name !== undefined) {
		chat.name = conversation.name
	}

	if (conversation.displayName !== undefined) {
		chat.displayName = conversation.displayName
	}

	if (conversation.archived !== undefined) {
		chat.archived = conversation.archived
	}

	if (conversation.readOnly !== undefined) {
		chat.readOnly = conversation.readOnly
	}

	if (conversation.pinned !== undefined) {
		chat.pinned = conversation.pinned
	}

	if (conversation.muteEndTime !== undefined) {
		chat.muteEndTime = conversation.muteEndTime
	}

	if (conversation.ephemeralExpiration !== undefined) {
		chat.ephemeralExpiration = conversation.ephemeralExpiration
	}

	if (conversation.pnJid !== undefined) {
		chat.pnJid = conversation.pnJid
	}

	if (conversation.lidJid !== undefined) {
		chat.lidJid = conversation.lidJid
	}

	if (conversation.username !== undefined) {
		chat.username = conversation.username
	}

	if (conversation.accountLid !== undefined) {
		chat.accountLid = conversation.accountLid
	}

	// Only the LAST message of the conversation rides on the chat
	// record; the full list is in the flat messages array.
	const entries = conversation.messages
	const last = entries.length > 0 ? entries[entries.length - 1] : undefined
	if (last?.message !== undefined) {
		chat.messages = [toHistoryMessage(last.message)]
	}

	return chat
}

/**
 * Pure processing of one decoded HistorySync document into the
 * chats/contacts/messages/mappings surface. Exported so the mapping
 * and conversation semantics are testable without the download path.
 */
export const processHistoryDocument = (document: HistorySyncDocument): ProcessedHistory => {
	if (!isRecord(document) || !Array.isArray(document.conversations)) {
		fail('invalid-history-sync', 'processHistoryDocument requires a decoded history document')
	}

	const syncType = sanitizeCount(document.syncType, 9)
	const result: ProcessedHistory = {
		chats: [],
		contacts: [],
		messages: [],
		lidPnMappings: [],
		pastParticipants: Array.isArray(document.pastParticipants) ? [...document.pastParticipants] : []
	}
	if (syncType !== undefined) {
		result.syncType = syncType
	}

	const progress = sanitizeCount(document.progress, 100)
	if (progress !== undefined) {
		result.progress = progress
	}

	const mappingKeys = new Set<string>()
	const addMapping = (lid: string, pn: string): void => {
		if (lid.length === 0 || pn.length === 0) {
			return
		}

		const key = `${lid}\n${pn}`
		if (mappingKeys.has(key)) {
			return
		}

		mappingKeys.add(key)
		result.lidPnMappings.push({ lid, pn })
	}

	for (const mapping of document.phoneNumberToLidMappings ?? []) {
		if (isRecord(mapping) && typeof mapping.lidJid === 'string' && typeof mapping.pnJid === 'string') {
			addMapping(mapping.lidJid, mapping.pnJid)
		}
	}

	if (syncType === SYNC_TYPE_PUSH_NAME) {
		for (const entry of document.pushnames ?? []) {
			if (isRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0) {
				const contact: MessagingHistoryContact = { id: entry.id }
				if (typeof entry.pushname === 'string' && entry.pushname.length > 0) {
					contact.notify = entry.pushname
				}

				result.contacts.push(contact)
			}
		}

		return result
	}

	if (syncType === undefined || !CONVERSATION_SYNC_TYPES.has(syncType)) {
		return result
	}

	for (const conversation of document.conversations) {
		if (!isRecord(conversation) || typeof conversation.id !== 'string' || conversation.id.length === 0) {
			continue
		}

		result.chats.push(toHistoryChat(conversation))
		const contact: MessagingHistoryContact = { id: conversation.id }
		const contactName = conversation.name ?? conversation.displayName
		if (contactName !== undefined && contactName.length > 0) {
			contact.name = contactName
		}

		result.contacts.push(contact)

		if (typeof conversation.lidJid === 'string' && typeof conversation.pnJid === 'string') {
			addMapping(conversation.lidJid, conversation.pnJid)
		}

		if (typeof conversation.accountLid === 'string' && typeof conversation.pnJid === 'string') {
			addMapping(conversation.accountLid, conversation.pnJid)
		}

		for (const entry of conversation.messages ?? []) {
			if (!isRecord(entry) || !isRecord(entry.message)) {
				continue
			}

			if (!isRecord((entry.message as Record<string, unknown>)['key'])) {
				continue
			}

			const webMessage = entry.message as unknown as HistoryWebMessage
			result.messages.push(toHistoryMessage(webMessage))
			// Fallback mapping source: a message whose key names one
			// address form of a user while its participant names the
			// other links the two forms for that user.
			const remoteJid = webMessage.key?.remoteJid
			const participant = webMessage.participant ?? webMessage.key?.participant
			if (typeof remoteJid === 'string' && typeof participant === 'string') {
				if (isLidJid(remoteJid) && isPnJid(participant)) {
					addMapping(remoteJid, participant)
				} else if (isPnJid(remoteJid) && isLidJid(participant)) {
					addMapping(participant, remoteJid)
				}
			}
		}
	}

	return result
}

export class HistorySyncService implements HistorySyncRouteTarget {
	readonly name = 'history-sync-pipeline'

	private readonly bus: TypedBus<ServiceEventMap>
	private readonly downloader: HistorySyncDownloader | undefined
	private readonly shouldSyncHistoryMessage: (input: HistorySyncRouteInput) => boolean
	private readonly pausedTimeoutMs: number
	/** True until the first chunk this instance processes (see the isLatest boundary note in the file header). */
	private processedAnyChunk = false
	private bootstrapCompleted = false
	private recentCompleted = false
	private recentPausedReported = false
	private recentTimer: ReturnType<typeof setTimeout> | undefined
	private disposed = false

	constructor(options: HistorySyncServiceOptions) {
		if (!isRecord(options) || !isRecord(options.bus) || typeof options.bus.emit !== 'function') {
			fail('invalid-request', 'HistorySyncService requires options with a service bus')
		}

		if (options.downloader !== undefined && (!isRecord(options.downloader) || typeof options.downloader.downloadMedia !== 'function')) {
			fail('invalid-request', 'HistorySyncService downloader must implement downloadMedia() when supplied')
		}

		if (options.shouldSyncHistoryMessage !== undefined && typeof options.shouldSyncHistoryMessage !== 'function') {
			fail('invalid-request', 'HistorySyncService shouldSyncHistoryMessage must be a function when supplied')
		}

		this.bus = options.bus
		this.downloader = options.downloader
		this.shouldSyncHistoryMessage =
			options.shouldSyncHistoryMessage ??
			((input: HistorySyncRouteInput): boolean => input.notification.syncType !== SYNC_TYPE_FULL)
		this.pausedTimeoutMs =
			options.pausedTimeoutMs !== undefined && Number.isFinite(options.pausedTimeoutMs) && options.pausedTimeoutMs > 0
				? Math.min(Math.round(options.pausedTimeoutMs), MAX_TIMER_MS)
				: HISTORY_SYNC_PAUSED_TIMEOUT_MS
	}

	start(): void {}

	/** Clear the owned pause timer and latch the service shut: a disposed service processes and emits nothing. */
	dispose(): void {
		this.disposed = true
		this.clearRecentTimer()
	}

	/**
	 * Route one parsed history-sync notification. Returns true when
	 * the notification was processed and emitted, false when a gate
	 * refused it. Download/decode failures propagate as structured
	 * errors — the caller (the messages service) isolates them from
	 * its receive pipeline.
	 */
	async handleNotification(input: HistorySyncRouteInput): Promise<boolean> {
		if (this.disposed) {
			return false
		}

		if (!isRecord(input) || !isRecord(input.notification)) {
			fail('invalid-request', 'handleNotification requires a route input carrying a notification object')
		}

		const { notification } = input
		// Gate 1: history is pushed by the phone to its own linked
		// devices — a notification that is not fromMe is not ours to
		// process.
		if (input.fromMe !== true) {
			return false
		}

		// Gate 2: the sync type must be one the pipeline processes.
		const syncType = sanitizeCount(notification.syncType, 9)
		if (syncType === undefined || !PROCESSABLE_HISTORY_TYPES.includes(syncType)) {
			return false
		}

		// Gate 3: the host predicate (default: everything but FULL).
		let accepted: boolean
		try {
			accepted = this.shouldSyncHistoryMessage(input)
		} catch {
			// A throwing predicate refuses the notification; it must
			// not break the receive pipeline that routed it here.
			return false
		}

		if (!accepted) {
			return false
		}

		const chunkBytes = await this.fetchChunkBytes(notification)
		// HB-987: dispose() during the download must stop the
		// pipeline here — the disposed check at the head of this
		// method ran before the await, so a chunk whose download
		// was in flight at shutdown was still decoded, emitted,
		// and status-tracked (re-arming the pause timer) after
		// dispose, against the dispose contract.
		if (this.disposed) {
			return false
		}

		const document = decodeHistorySync(chunkBytes)
		const processed = processHistoryDocument(document)
		const isLatest = !this.processedAnyChunk
		this.processedAnyChunk = true
		const chunkOrder = sanitizeCount(notification.chunkOrder, 1_000_000) ?? sanitizeCount(document.chunkOrder, 1_000_000)
		const progress = sanitizeCount(notification.progress, 100) ?? processed.progress
		const effectiveSyncType = processed.syncType ?? syncType

		this.bus.emit('messaging-history.set', {
			chats: processed.chats,
			contacts: processed.contacts,
			messages: processed.messages,
			lidPnMappings: processed.lidPnMappings,
			isLatest,
			...(progress !== undefined ? { progress } : {}),
			syncType: effectiveSyncType,
			...(processed.pastParticipants.length > 0 ? { pastParticipants: processed.pastParticipants } : {}),
			...(chunkOrder !== undefined ? { chunkOrder } : {}),
			...(typeof notification.peerDataRequestSessionId === 'string' && notification.peerDataRequestSessionId.length > 0
				? { peerDataRequestSessionId: notification.peerDataRequestSessionId }
				: {})
		})
		this.trackStatus(effectiveSyncType, progress)
		return true
	}

	/** Obtain the inflated HistorySync bytes for one notification: inline payload first, media download otherwise. */
	private async fetchChunkBytes(notification: HistorySyncNotificationInput): Promise<Uint8Array> {
		const inline = notification.initialHistBootstrapInlinePayload
		if (inline !== undefined) {
			if (!(inline instanceof Uint8Array) || inline.length === 0) {
				fail('invalid-history-sync', 'the inline history payload must be a non-empty Uint8Array')
			}

			return inflateHistoryBytes(inline)
		}

		const downloader = this.downloader
		if (downloader === undefined) {
			fail('history-sync-download-unavailable', 'the notification carries no inline payload and no media downloader is configured')
		}

		const request: DownloadRequest = {
			mediaType: 'md-msg-hist',
			...(typeof notification.directPath === 'string' && notification.directPath.length > 0
				? { directPath: notification.directPath }
				: {}),
			...(notification.mediaKey !== undefined ? { mediaKey: notification.mediaKey } : {}),
			...(notification.fileSha256 !== undefined ? { fileSha256: notification.fileSha256 } : {}),
			...(notification.fileEncSha256 !== undefined ? { fileEncSha256: notification.fileEncSha256 } : {})
		}
		const plaintext = await (downloader as HistorySyncDownloader).downloadMedia(request)
		if (!(plaintext instanceof Uint8Array) || plaintext.length === 0) {
			fail('invalid-history-sync', 'the history download returned no bytes')
		}

		return inflateHistoryBytes(plaintext)
	}

	/** The status tracker: exact recorded semantics, one verdict per sync episode. */
	private trackStatus(syncType: number, progress: number | undefined): void {
		if (syncType === SYNC_TYPE_INITIAL_BOOTSTRAP) {
			if (!this.bootstrapCompleted) {
				this.bootstrapCompleted = true
				this.bus.emit('messaging-history.status', { syncType, status: 'complete', explicit: true })
			}

			return
		}

		if (syncType !== SYNC_TYPE_RECENT) {
			return
		}

		if (progress === 100) {
			this.clearRecentTimer()
			if (!this.recentCompleted) {
				this.recentCompleted = true
				this.bus.emit('messaging-history.status', { syncType, status: 'complete', explicit: true })
			}

			return
		}

		// Any other RECENT chunk (re)arms the pause timer; its expiry
		// reports the sync paused exactly once per episode (a later
		// chunk re-arms the report by clearing the latch below).
		this.recentPausedReported = false
		this.clearRecentTimer()
		const timer = setTimeout(() => {
			if (this.recentTimer === timer) {
				this.recentTimer = undefined
			}

			if (this.disposed || this.recentCompleted || this.recentPausedReported) {
				return
			}

			this.recentPausedReported = true
			this.bus.emit('messaging-history.status', { syncType: SYNC_TYPE_RECENT, status: 'paused', explicit: false })
		}, this.pausedTimeoutMs)
		// HB-987: the pause report must not keep the host process
		// alive on its own for the whole horizon.
		timer.unref?.()
		this.recentTimer = timer
	}

	private clearRecentTimer(): void {
		if (this.recentTimer !== undefined) {
			clearTimeout(this.recentTimer)
			this.recentTimer = undefined
		}
	}
}

/** The structural route target the messages service depends on (declared here so messages.ts needs no concrete service import). */
export interface HistorySyncRouteTarget {
	handleNotification(input: HistorySyncRouteInput): Promise<boolean>
}

/**
 * Cap on one inflated history chunk (HB-990): the media download
 * cap bounds only the COMPRESSED blob, and deflate expands ~1000x,
 * so an uncapped inflate let a small, well-formed blob expand to
 * hundreds of gigabytes before the proto decoder ever refused it.
 * 256 MiB matches the download cap's class and sits far above a
 * legitimate history chunk (tens of megabytes).
 */
export const MAX_HISTORY_SYNC_INFLATED_BYTES = 256 * 1024 * 1024

const inflateHistoryBytes = (bytes: Uint8Array): Uint8Array => {
	try {
		return inflateSync(bytes, { maxOutputLength: MAX_HISTORY_SYNC_INFLATED_BYTES })
	} catch (error) {
		if ((error as { code?: unknown })?.code === 'ERR_BUFFER_TOO_LARGE') {
			return fail('invalid-history-sync', 'the history chunk inflates past the size cap', {
				limit: MAX_HISTORY_SYNC_INFLATED_BYTES
			})
		}

		return fail('invalid-history-sync', 'the history chunk is not a valid zlib stream')
	}
}
