import { type ContentInput } from './message-proto.js';
/** Recorded selection cap: at most 100 shared messages. */
export declare const GROUP_HISTORY_MAX_MESSAGES = 100;
/** Recorded selection window: the last 30 days. */
export declare const GROUP_HISTORY_WINDOW_MS: number;
/** Recorded pinned ride-along cap: at most 1 out-of-window pin. */
export declare const GROUP_HISTORY_MAX_PINNED = 1;
/** Local bound on a decompressed history payload (invariant A). */
export declare const GROUP_HISTORY_MAX_PLAIN_BYTES: number;
/** fix2076 (HB-982 addendum 241): bound on the compressed payload itself — the plain bound plus stored-block overhead headroom, so a lawful compressGroupHistory output always fits. */
export declare const GROUP_HISTORY_MAX_COMPRESSED_BYTES: number;
/** HB-982 addendum 186 (fix1544): candidates one selection examines — the host array is snapshotted under this bound, never materialised whole for a 100-message result. */
export declare const GROUP_HISTORY_MAX_CANDIDATES_EXAMINED = 16384;
/** HB-1004 addendum 359 (fix1545): linked alternates one retry verdict enumerates. */
export declare const GROUP_HISTORY_MAX_ALTERNATES_EXAMINED = 64;
/** HB-982 addendum 187 (fix1546): poll options one add-option list carries (the content catalog's poll bound) and the longest poll name/option text it surfaces. */
export declare const GROUP_HISTORY_MAX_POLL_OPTIONS = 64;
export declare const GROUP_HISTORY_MAX_POLL_TEXT_LENGTH = 1024;
/** One message offered to the history selection. */
export interface GroupHistoryCandidate {
    id: string;
    /** The author address (the dedupe key's participant). */
    participant: string;
    fromMe: boolean;
    /** Epoch milliseconds the message was sent. */
    timestampMs: number;
    content: ContentInput;
    /** The message is in an error state; errored messages never share. */
    error?: boolean;
    /** The message is pinned in the group. */
    pinned?: boolean;
    /** Disappearing expiry (epoch ms); an expired message never shares. */
    expiresAtMs?: number;
}
/** One poll's add-option list for the history receiver. */
export interface PollAddOptionList {
    pollMessageId: string;
    name: string;
    options: string[];
}
/**
 * Select the messages one history share carries (HB-795
 * addendum 90): shareable candidates inside the 30-day
 * window, deduplicated by id:participant:fromMe (first
 * occurrence wins), newest 100 kept, answered in
 * chronological order.
 */
export declare const selectGroupHistoryMessages: (candidates: unknown, nowMs: unknown) => GroupHistoryCandidate[];
/**
 * Select the pinned ride-along (HB-795 addendum 90): at
 * most one pinned, non-media, shareable message from
 * OUTSIDE the selection window — the newest such pin —
 * so a long-lived pin survives a history share that the
 * window alone would drop.
 */
export declare const selectOutOfWindowPinnedMessages: (candidates: unknown, nowMs: unknown) => GroupHistoryCandidate[];
/**
 * Build the poll add-option lists for a selection (HB-795
 * addendum 90): one list per selected poll creation,
 * naming the poll message and its options in stated
 * order, deduplicated — the list a history receiver
 * renders the poll from.
 */
export declare const buildPollAddOptionLists: (selected: unknown) => PollAddOptionList[];
/**
 * Compress one history payload with zlib (RFC 1950, the
 * recorded bundle compression). The payload is the
 * caller's serialized selection; the wire bundle that
 * would carry it is deferred (see buildGroupHistoryBundle).
 */
export declare const compressGroupHistory: (payload: unknown) => Uint8Array;
/** Open one zlib history payload; corrupt bytes refuse structured, never partial. */
export declare const decompressGroupHistory: (payload: unknown) => Uint8Array;
/** Inputs of the history retry authorization verdict. */
export interface GroupHistoryRetryAuthInput {
    /** The member the history bundle was built for. */
    bundleRecipient: string;
    /** The address asking for the bundle again. */
    requester: string;
    /** Our own phone-number id, when known. */
    ownId?: string;
    /** Our own LID id, when known. */
    ownLid?: string;
    /** Linked alternate forms of one address (the identity map's PN/LID link). */
    alternatesOf?: (jid: string) => readonly string[];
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
export declare const authorizeGroupHistoryRetry: (input: GroupHistoryRetryAuthInput) => boolean;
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
export declare const buildGroupHistoryBundle: () => never;
//# sourceMappingURL=group-history.d.ts.map