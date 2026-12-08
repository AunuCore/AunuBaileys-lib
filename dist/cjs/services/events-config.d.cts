export declare const SERVICE_EVENT_NAMES: readonly ["connection.update", "creds.update", "messaging-history.set", "messaging-history.status", "chats.upsert", "chats.update", "chats.delete", "lid-mapping.update", "presence.update", "contacts.upsert", "contacts.update", "messages.upsert", "messages.update", "messages.delete", "messages.media-update", "messages.reaction", "messages.decrypt-failure", "messages.meta-ai", "message-receipt.update", "groups.upsert", "groups.update", "group-participants.update", "group.join-request", "group.member-tag.update", "blocklist.set", "blocklist.update", "call", "labels.edit", "labels.association", "newsletter.reaction", "newsletter.view", "newsletter-participants.update", "newsletter-settings.update", "newsletter.status", "message-capping.update", "chats.lock", "settings.update", "interop", "session.watchdog"];
export type ServiceEventName = (typeof SERVICE_EVENT_NAMES)[number];
/** Loosely-structured payloads: principal fields only, per event. */
export type ServiceEventMap = {
    'connection.update': {
        connection?: string;
        isOnline?: boolean;
        reason?: string;
    };
    'creds.update': {
        changed?: string[];
    };
    'messaging-history.set': {
        chats?: unknown[];
        messages?: unknown[];
        isLatest?: boolean;
    };
    'messaging-history.status': {
        progress?: number;
        status?: string;
    };
    'chats.upsert': {
        chats: unknown[];
    };
    'chats.update': {
        chats: unknown[];
    };
    'chats.delete': {
        ids: string[];
    };
    'lid-mapping.update': {
        mappings?: {
            lid: string;
            pn: string;
        }[];
    };
    'presence.update': {
        id: string;
        presences: Record<string, unknown>;
    };
    'contacts.upsert': {
        contacts: unknown[];
    };
    'contacts.update': {
        contacts: unknown[];
    };
    'messages.upsert': {
        messages: unknown[];
        type?: string;
    };
    'messages.update': {
        updates: unknown[];
    };
    'messages.delete': {
        keys: unknown[];
    };
    'messages.media-update': {
        updates: unknown[];
    };
    'messages.reaction': {
        reactions: unknown[];
    };
    'messages.decrypt-failure': {
        messageId?: string;
        reason?: string;
    };
    'messages.meta-ai': {
        payload?: unknown;
    };
    'message-receipt.update': {
        receipts: unknown[];
    };
    'groups.upsert': {
        groups: unknown[];
    };
    'groups.update': {
        groups: unknown[];
    };
    'group-participants.update': {
        id: string;
        participants?: string[];
        action?: string;
        author?: string;
        authorPn?: string;
        authorUsername?: string;
    };
    'group.join-request': {
        id: string;
        participant?: string;
        action?: string;
        author?: string;
        authorPn?: string;
        authorUsername?: string;
    };
    'group.member-tag.update': {
        id: string;
        participant?: string;
    };
    'blocklist.set': {
        blocklist: string[];
    };
    'blocklist.update': {
        blocklist: string[];
        action?: string;
    };
    call: {
        from: string;
        callId: string;
        video?: boolean;
        status?: string;
    };
    'labels.edit': {
        label: unknown;
    };
    'labels.association': {
        association: unknown;
        type?: string;
    };
    'newsletter.reaction': {
        jid: string;
        messageId?: string;
        reaction?: string;
    };
    'newsletter.view': {
        jid: string;
        count?: number;
    };
    'newsletter-participants.update': {
        jid: string;
        action?: string;
        user?: string;
        author?: string;
        new_role?: string;
    };
    'newsletter-settings.update': {
        jid: string;
        settings?: Record<string, unknown>;
    };
    'newsletter.status': {
        jid: string;
        status?: string;
    };
    'message-capping.update': {
        cap?: number;
    };
    'chats.lock': {
        id: string;
        locked?: boolean;
    };
    'settings.update': {
        category?: string;
        value?: string;
        coverPhoto?: string;
    };
    interop: {
        type: string;
        payload?: unknown;
    };
    'session.watchdog': {
        state: string;
        detail?: string;
    };
};
/**
 * The v3 client configuration surface (options carried over; the
 * excluded ones live in EXCLUDED_CONFIG_OPTIONS with their reasons).
 * Every field is optional; defaults are noted per field.
 * HB-768: autoJoinChannels / autoJoinLimit / cachedGroupMetadata
 * were removed — they were declared with no runtime consumer and no
 * path from ClientOptions, so setting them silently did nothing.
 */
export interface ClientConfigOptions {
    /** WebSocket endpoint URL. Default: the production endpoint. */
    websocketUrl?: string;
    /** TCP/WS connect timeout in ms. Default: 30000. */
    connectTimeoutMs?: number;
    /** Default iq query timeout in ms. Default: 10000. */
    defaultQueryTimeoutMs?: number;
    /** Keep-alive ping interval in ms. Default: 25000. */
    keepAliveIntervalMs?: number;
    /** Custom HTTP/WebSocket agent. Default: none. */
    agent?: unknown;
    /** Structured logger. Default: a silent logger. */
    logger?: unknown;
    /** Pinned protocol version triple. Default: the version pinned at release. */
    version?: [number, number, number];
    /** Browser identity tuple sent in the client payload. Default: a desktop web identity. */
    browser?: [string, string, string];
    /** Display name pushed for the account. Default: none. */
    pushName?: string;
    /** Fetch implementation/agent for media HTTP. Default: global fetch. */
    fetchAgent?: unknown;
    /** Print the pairing QR to the terminal. Default: false. */
    printQrInTerminal?: boolean;
    /** Emit events for the account's own actions. Default: true. */
    emitOwnEvents?: boolean;
    /** Extra media upload hosts tried before the server-provided ones. Default: []. */
    customUploadHosts?: {
        hostname: string;
    }[];
    /** Delay between message retry attempts in ms. Default: 250. */
    retryRequestDelayMs?: number;
    /** Maximum send retries per message. Default: 5. */
    maxMsgRetryCount?: number;
    /** Lifetime of a pairing QR in ms. Default: 60000. */
    qrTimeout?: number;
    /** Auth state (credentials + key store). Default: in-memory. */
    auth?: unknown;
    /** Predicate deciding whether a history-sync message is processed. Default: accept all. */
    shouldSyncHistoryMessage?: (message: unknown) => boolean;
    /** Streaming sink for history-sync chunks. Default: none. */
    historySink?: {
        write(chunk: unknown): void | Promise<void>;
    };
    /** Key-store transaction options. Default: library defaults. */
    transactionOpts?: {
        maxCommitRetries?: number;
        delayBetweenTriesMs?: number;
    };
    /** Send an available presence on connect. Default: true. */
    markOnlineOnConnect?: boolean;
    /** Default country calling code for number normalisation. Default: none. */
    countryCode?: string;
    /** Media cache store. Default: in-memory bounded cache. */
    mediaCache?: unknown;
    /** Retry-counter cache store. Default: in-memory bounded cache. */
    msgRetryCounterCache?: unknown;
    /** Cap for the sent-message cache. Default: 1000. */
    sentMessagesCacheSize?: number;
    /** Session watchdog options, or false to disable. Default: disabled. */
    sessionWatchdog?: false | {
        intervalMs?: number;
    };
    /** Ban-sentinel options, or false to disable. Default: disabled. */
    banSentinel?: false | Record<string, unknown>;
    /** Per-user device-list cache. Default: in-memory bounded cache. */
    userDevicesCache?: unknown;
    /** Incoming call offer cache. Default: in-memory bounded cache. */
    callOfferCache?: unknown;
    /** Placeholder-resend cache. Default: in-memory bounded cache. */
    placeholderResendCache?: unknown;
    /** Width of generated link-preview thumbnails in px. Default: 192. */
    linkPreviewImageThumbnailWidth?: number;
    /** Sync the full history on first connect. Default: false. */
    syncFullHistory?: boolean;
    /** Fire the initial props/blocklist/privacy queries on connect. Default: true. */
    fireInitQueries?: boolean;
    /** Generate high-quality link previews. Default: false. */
    generateHighQualityLinkPreview?: boolean;
    /** Recreate signal sessions automatically when they go stale. Default: true. */
    enableAutoSessionRecreation?: boolean;
    /** Keep a recent-message cache for retry handling. Default: true. */
    enableRecentMessageCache?: boolean;
    /** Predicate for jids whose traffic should be ignored. Default: ignore none. */
    shouldIgnoreJid?: (jid: string) => boolean;
    /** Hook to patch an outgoing message before it is sent. Default: identity. */
    patchMessageBeforeSending?: (message: unknown) => unknown;
    /** Verify MACs on app-state sync. Default: true. */
    appStateMacVerification?: {
        patch?: boolean;
        snapshot?: boolean;
    };
    /** Free-form transport/fetch options passed through to the HTTP layer. Default: {}. */
    options?: Record<string, unknown>;
    /** Host callback resolving a stored message by key (for retries). Default: none. */
    getMessage?: (key: unknown) => Promise<unknown>;
    /** Factory for the signal repository. Default: the built-in repository. */
    makeSignalRepository?: (auth: unknown) => unknown;
}
/** Options deliberately NOT carried into v3, each with its reason. */
export declare const EXCLUDED_CONFIG_OPTIONS: readonly [{
    readonly name: "mobile";
    readonly reason: "the mobile API mode exists in the old type surface but the runtime rejects it; v3 does not carry dead options";
}, {
    readonly name: "forkCompatHelpers";
    readonly reason: "fork-compatibility helper exports are not part of the v3 surface";
}];
//# sourceMappingURL=events-config.d.ts.map