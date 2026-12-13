import type { ContentInput } from './message-proto.js';
import type { StoredMessage } from './messages.js';
export declare const STATUS_BROADCAST_JID = "status@broadcast";
export interface StatusEntry {
    id: string;
    /** The status author (the stored message's sender). */
    author: string;
    timestamp: number;
    content: ContentInput;
}
/**
 * Extract a status entry from a stored message (D-1709-B): only a
 * message committed in the broadcast status chat is a status post;
 * anything else extracts to undefined.
 */
export declare const extractStatusEntry: (message: StoredMessage) => StatusEntry | undefined;
export interface StatusStore {
    /** Save one entry (or a stored message, extracted first). Returns the entry, or undefined when the message is not a status post. */
    saveStatus(input: StatusEntry | StoredMessage): StatusEntry | undefined;
    /** All stored entries, newest first; optionally only one author's. */
    getStatuses(author?: string): StatusEntry[];
    /** Pull a batch of stored messages through the extractor into the store; returns the saved entries still stored, newest retained within the result byte budget (HB-982 addendum 102). */
    fetchStatuses(messages: Iterable<StoredMessage>): StatusEntry[];
    readonly size: number;
    clear(): void;
}
/** Default entry bound for the status store (invariant A: every collection is bounded). */
export declare const MAX_STATUS_ENTRIES = 1000;
/** HB-975 addendum 50: written ceiling on a configured entry bound — a positive safe integer alone accepted 1e12, a practically unbounded status collection. */
export declare const MAX_STATUS_ENTRIES_CEILING = 100000;
/** Largest batch fetchStatuses pulls from its iterable in one call (HB-982 addendum 12). */
export declare const MAX_STATUS_FETCH_BATCH = 10000;
/** HB-982 addendum 102: byte budget for the copies one fetchStatuses call retains in its result — the entry caps alone let a 10.000-entry batch of 1 MiB contents retain gigabytes of result copies for a far smaller store. */
export declare const MAX_STATUS_FETCH_RESULT_BYTES: number;
/** Create a bounded status store (D-1709-B): the oldest entries are evicted past the bound. */
export declare const makeStatusStore: (options?: {
    maxEntries?: number;
}) => StatusStore;
//# sourceMappingURL=status-store.d.ts.map