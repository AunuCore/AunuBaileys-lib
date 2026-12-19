// Service event names, payload shapes, and the client configuration
// surface for the v3 layer. Types and constants only — nothing here
// holds state or performs I/O.
//
// Event names are generic dotted concept names carried over from the
// inventory (37 typed events) plus the two untyped ones the inventory
// records alongside them ('interop' and 'session.watchdog').
//
// Real events that live outside this 39-name map, each declared in the
// map of the bus that carries it: the messages service's own events
// ('messages.retry-not-found', 'messages.dead-letter',
// 'messages.receipt-failed', 'messages.distribution-failed',
// 'messages.lock-watchdog' in MessagesEventMap), the call guard's
// 'call.rejected' (CallEventMap), and the client facade's events
// ('connection', 'close', 'pairingState', 'qr', 'pairingCode', 'creds',
// 'prekeys.upload' in ClientEventMap). The ClientEventBridge forwards
// the client lifecycle facts that do have a name here
// ('connection.update', 'creds.update').

// HB-988 add. 2: frozen — `as const` is type-level only, and the
// diagnostics recorder reads this list live at attach time, so one
// host splice of the export silently dropped an event from every
// later recorder in the process.
export const SERVICE_EVENT_NAMES = Object.freeze([
	'connection.update',
	'creds.update',
	'messaging-history.set',
	'messaging-history.status',
	'chats.upsert',
	'chats.update',
	'chats.delete',
	'lid-mapping.update',
	'presence.update',
	'contacts.upsert',
	'contacts.update',
	'messages.upsert',
	'messages.update',
	'messages.delete',
	'messages.media-update',
	'messages.reaction',
	'messages.decrypt-failure',
	'messages.unrecoverable',
	'messages.meta-ai',
	'message-receipt.update',
	'groups.upsert',
	'groups.update',
	'group-participants.update',
	'group.join-request',
	'group.member-tag.update',
	'blocklist.set',
	'blocklist.update',
	'call',
	'labels.edit',
	'labels.association',
	'newsletter.reaction',
	'newsletter.view',
	'newsletter-participants.update',
	'newsletter-settings.update',
	'newsletter.status',
	'message-capping.update',
	'reachout-timelock.update',
	'broadcast-lists.upsert',
	'broadcast-lists.delete',
	'chats.lock',
	'settings.update',
	'interop',
	'session.watchdog'
] as const)

export type ServiceEventName = (typeof SERVICE_EVENT_NAMES)[number]

/** One chat record of a 'messaging-history.set' payload: the conversation facts the history pipeline surfaces, plus its last message only. */
export interface MessagingHistoryChat {
	id: string
	conversationTimestamp?: number
	lastMsgTimestamp?: number
	unreadCount?: number
	name?: string
	displayName?: string
	archived?: boolean
	readOnly?: boolean
	pinned?: number
	muteEndTime?: number
	ephemeralExpiration?: number
	pnJid?: string
	lidJid?: string
	username?: string
	accountLid?: string
	messages?: MessagingHistoryMessage[]
}

/** One contact record of a 'messaging-history.set' payload. */
export interface MessagingHistoryContact {
	id: string
	notify?: string
	name?: string
}

/** One message record of a 'messaging-history.set' payload; `message` is the content parser's ParsedMessage, kept opaque here so this module stays dependency-free. */
export interface MessagingHistoryMessage {
	key: { remoteJid: string; fromMe?: boolean; id: string; participant?: string }
	message?: unknown
	messageTimestamp?: number
	status?: number
	participant?: string
	pushName?: string
	messageSecret?: Uint8Array
}

/** One LID ↔ phone-number mapping of a 'messaging-history.set' payload. */
export interface MessagingHistoryLidPnMapping {
	lid: string
	pn: string
}

/** The 'messaging-history.set' payload, tightened to the shape the history pipeline emits. */
export interface MessagingHistorySetPayload {
	chats: MessagingHistoryChat[]
	contacts: MessagingHistoryContact[]
	messages: MessagingHistoryMessage[]
	lidPnMappings?: MessagingHistoryLidPnMapping[]
	isLatest?: boolean
	progress?: number
	syncType?: number
	pastParticipants?: Uint8Array[]
	chunkOrder?: number
	peerDataRequestSessionId?: string
}

/** The 'messaging-history.status' payload: a sync tracker's terminal or paused verdict for one sync type. */
export interface MessagingHistoryStatusPayload {
	syncType: number
	status: 'complete' | 'paused'
	explicit: boolean
}

/** Loosely-structured payloads: principal fields only, per event. */
export type ServiceEventMap = {
	'connection.update': { connection?: string; isOnline?: boolean; reason?: string }
	'creds.update': { changed?: string[] }
	'messaging-history.set': MessagingHistorySetPayload
	'messaging-history.status': MessagingHistoryStatusPayload
	'chats.upsert': { chats: unknown[] }
	'chats.update': { chats: unknown[] }
	'chats.delete': { ids: string[] }
	'lid-mapping.update': { mappings?: { lid: string; pn: string }[] }
	'presence.update': { id: string; presences: Record<string, unknown> }
	'contacts.upsert': { contacts: unknown[] }
	'contacts.update': { contacts: unknown[] }
	'messages.upsert': { messages: unknown[]; type?: string }
	'messages.update': { updates: unknown[] }
	'messages.delete': { keys: unknown[] }
	'messages.media-update': { updates: unknown[] }
	'messages.reaction': { reactions: unknown[] }
	'messages.decrypt-failure': { messageId?: string; reason?: string }
	// HB-1063: a placeholder whose PDO resend answer arrived
	// empty, undecodable, or uncorrelated — key is the
	// correlated message key when one exists.
	'messages.unrecoverable': { key?: unknown; reason: string; requestId?: string }
	'messages.meta-ai': { payload?: unknown }
	'message-receipt.update': { receipts: unknown[] }
	'groups.upsert': { groups: unknown[] }
	'groups.update': { groups: unknown[] }
	'group-participants.update': { id: string; participants?: string[]; action?: string; author?: string; authorPn?: string; authorUsername?: string }
	'group.join-request': { id: string; participant?: string; action?: string; author?: string; authorPn?: string; authorUsername?: string }
	'group.member-tag.update': { id: string; participant?: string; label?: string; labelTimestamp?: number; showAdminBadge?: boolean }
	'blocklist.set': { blocklist: string[] }
	'blocklist.update': { blocklist: string[]; action?: string }
	call: { from: string; callId: string; video?: boolean; status?: string }
	'labels.edit': { label: unknown }
	'labels.association': { association: unknown; type?: string }
	'newsletter.reaction': { jid: string; messageId?: string; reaction?: string }
	'newsletter.view': { jid: string; count?: number }
	'newsletter-participants.update': { jid: string; action?: string; user?: string; author?: string; new_role?: string }
	'newsletter-settings.update': { jid: string; settings?: Record<string, unknown> }
	'newsletter.status': { jid: string; status?: string }
	'message-capping.update': { cap?: number; usedQuota?: number; status?: string; capped?: boolean; warned?: boolean; unlimited?: boolean; remaining?: number; cycleTimestampMs?: number }
	'reachout-timelock.update': { isActive: boolean; timeEnforcementEndsMs?: number; enforcementType: string }
	// HB-1062: business broadcast-list app-state changes.
	'broadcast-lists.upsert': { lists: unknown[] }
	'broadcast-lists.delete': { ids: string[] }
	'chats.lock': { id: string; locked?: boolean }
	'settings.update': { category?: string; value?: string; coverPhoto?: string }
	interop: { type: string; payload?: unknown }
	'session.watchdog': { state: string; detail?: string }
}

// ---- Labels / chat-lock payload facts (recorded, NOT implemented) -----------
//
// The 'labels.edit', 'labels.association' and 'chats.lock' payload
// types above stay loose on purpose: the facts below are recorded so
// a later phase can tighten them, but no code in this tree emits
// these events from received data yet.
//
// Recorded wire facts (app-state sync action values):
//   SyncActionValue labelEditAction = 14, labelAssociationAction = 15,
//   lockChatAction = 50.
//   LabelEditAction: name = 1, color = 2, predefinedId = 3, deleted = 4.
//   LabelAssociationAction: labeled = 1.
//   LockChatAction: locked = 1.
// Recorded emit shapes:
//   labels.edit: { id, name, color, deleted, predefinedId: String | undefined }
//   labels.association: { type: 'add' | 'remove', association:
//       { type: 'Chat', chatId: index[2], labelId: index[1] }
//     | { type: 'Message', chatId: index[2], messageId: index[3], labelId: index[1] } }
//     where `index` is the SyncActionData.index JSON parts array.
//   chats.lock: { id, locked: !!locked }
//
// Why this stays BLOCKED: HB-1035 addendum 14 built the app-state
// RECEIVE pipeline — credentials now carry the shared sync keys,
// src/services/appstate.ts decodes and MAC-verifies
// SyncdSnapshot/SyncdPatch payloads, and the client core resyncs
// the recorded collections, surfacing verified actions on its
// 'appstate-sync' event. What still does not exist is the
// processSyncAction equivalent that derives these typed service
// events (labels.*, chats.lock, …) from the applied actions —
// the actions surface raw (index parts + action field + inner
// bytes) for host derivation. Until that derivation exists,
// tightening these payload types would describe events nothing
// can produce. The LT-hash expansion also still carries its
// recorded verification debt.

/**
 * The v3 client configuration surface (options carried over; the
 * excluded ones live in EXCLUDED_CONFIG_OPTIONS with their reasons).
 * Every field is optional; defaults are noted per field.
 * HB-768: autoJoinChannels / autoJoinLimit / cachedGroupMetadata
 * were removed — they were declared with no runtime consumer and no
 * path from ClientOptions, so setting them silently did nothing.
 * HB-768 addendum 1: fetchAgent / customUploadHosts / mediaCache
 * were removed for the same reason (the media service's own
 * customUploadHosts option, a plain string list, is unaffected).
 */
export interface ClientConfigOptions {
	/** WebSocket endpoint URL. Default: the production endpoint. */
	websocketUrl?: string
	/** TCP/WS connect timeout in ms. Default: 30000. */
	connectTimeoutMs?: number
	/** Default iq query timeout in ms. Default: 10000. */
	defaultQueryTimeoutMs?: number
	/** Keep-alive ping interval in ms. Default: 25000. */
	keepAliveIntervalMs?: number
	/** Custom HTTP/WebSocket agent. Default: none. */
	agent?: unknown
	/** Structured logger. Default: a silent logger. */
	logger?: unknown
	/** Pinned protocol version triple. Default: the version pinned at release. */
	version?: [number, number, number]
	/** Browser identity tuple sent in the client payload. Default: a desktop web identity. */
	browser?: [string, string, string]
	/** Display name pushed for the account. Default: none. */
	pushName?: string
	/** Print the pairing QR to the terminal. Default: false. */
	printQrInTerminal?: boolean
	/** Emit events for the account's own actions. Default: true. */
	emitOwnEvents?: boolean
	/** Delay between message retry attempts in ms. Default: 250. */
	retryRequestDelayMs?: number
	/** Maximum send retries per message. Default: 5. */
	maxMsgRetryCount?: number
	/** Lifetime of a pairing QR in ms. Default: 60000. */
	qrTimeout?: number
	/** Auth state (credentials + key store). Default: in-memory. */
	auth?: unknown
	/** Predicate deciding whether a history-sync message is processed. Default: accept all. */
	shouldSyncHistoryMessage?: (message: unknown) => boolean
	/** Streaming sink for history-sync chunks. Default: none. */
	historySink?: { write(chunk: unknown): void | Promise<void> }
	/** Key-store transaction options. Default: library defaults. */
	transactionOpts?: { maxCommitRetries?: number; delayBetweenTriesMs?: number }
	/** Send an available presence on connect. Default: true. */
	markOnlineOnConnect?: boolean
	/** Default country calling code for number normalisation. Default: none. */
	countryCode?: string
	/** Retry-counter cache store. Default: in-memory bounded cache. */
	msgRetryCounterCache?: unknown
	/** Cap for the sent-message cache. Default: 1000. */
	sentMessagesCacheSize?: number
	/** Session watchdog options, or false to disable. Default: disabled. */
	sessionWatchdog?: false | { intervalMs?: number }
	/** Ban-sentinel options, or false to disable. Default: disabled. */
	banSentinel?: false | Record<string, unknown>
	/** Per-user device-list cache. Default: in-memory bounded cache. */
	userDevicesCache?: unknown
	/** Incoming call offer cache. Default: in-memory bounded cache. */
	callOfferCache?: unknown
	/** Placeholder-resend cache. Default: in-memory bounded cache. */
	placeholderResendCache?: unknown
	/** Width of generated link-preview thumbnails in px. Default: 192. */
	linkPreviewImageThumbnailWidth?: number
	/** Sync the full history on first connect. Default: false. */
	syncFullHistory?: boolean
	/** Fire the initial props/blocklist/privacy queries on connect. Default: true. */
	fireInitQueries?: boolean
	/** Generate high-quality link previews. Default: false. */
	generateHighQualityLinkPreview?: boolean
	/** Recreate signal sessions automatically when they go stale. Default: true. */
	enableAutoSessionRecreation?: boolean
	/** Keep a recent-message cache for retry handling. Default: true. */
	enableRecentMessageCache?: boolean
	/** Predicate for jids whose traffic should be ignored. Default: ignore none. */
	shouldIgnoreJid?: (jid: string) => boolean
	/** Hook to patch an outgoing message before it is sent. Default: identity. */
	patchMessageBeforeSending?: (message: unknown) => unknown
	/** Verify MACs on app-state sync. Default: true. */
	appStateMacVerification?: { patch?: boolean; snapshot?: boolean }
	/** Free-form transport/fetch options passed through to the HTTP layer. Default: {}. */
	options?: Record<string, unknown>
	/** Host callback resolving a stored message by key (for retries). Default: none. */
	getMessage?: (key: unknown) => Promise<unknown>
	/** Factory for the signal repository. Default: the built-in repository. */
	makeSignalRepository?: (auth: unknown) => unknown
}

/** Options deliberately NOT carried into v3, each with its reason. */
// HB-988 addendum 8: the exported table and its entries
// are frozen — a host could append a fake exclusion or
// rewrite a reason, and the export then promised a
// config surface the runtime never judged.
export const EXCLUDED_CONFIG_OPTIONS = Object.freeze([
	Object.freeze({
		name: 'mobile',
		reason: 'the mobile API mode exists in the old type surface but the runtime rejects it; v3 does not carry dead options'
	}),
	Object.freeze({
		name: 'forkCompatHelpers',
		reason: 'fork-compatibility helper exports are not part of the v3 surface'
	})
] as const)
