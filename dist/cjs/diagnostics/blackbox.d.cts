import type { TypedBus } from '../bus/bus.js';
import type { ClientEventMap } from '../client/client.js';
import { type ServiceEventMap } from '../services/events-config.js';
/** Hard caps from the resource budget; host options may only lower them. */
export declare const BLACKBOX_MAX_ENTRIES = 2000;
export declare const BLACKBOX_MAX_BYTES: number;
/** Marker stored in place of the shape of a redacted field. */
export declare const BLACKBOX_REDACTED = "[redacted]";
export type BlackBoxCategory = 'client' | 'pairing' | 'session' | 'service' | 'stanza' | 'generic';
export interface BlackBoxOptions {
    /** Ring capacity in entries. Default 2000; values above the budget cap are clamped to it. */
    maxEntries?: number;
    /** Ring capacity in estimated bytes. Default 32 MiB; values above the budget cap are clamped to it. */
    maxBytes?: number;
    /** Clock override for deterministic tests. Returns milliseconds. */
    now?: () => number;
}
export interface BlackBoxEntry {
    /** Monotonic sequence number within this recorder instance, starting at 1. */
    seq: number;
    timestamp: number;
    category: BlackBoxCategory;
    event: string;
    /** Field path -> type descriptor, or the redaction marker. Never a payload value. */
    shape: Readonly<Record<string, string>>;
    /** Field paths whose shape was replaced by the redaction marker, in walk order. */
    redactedFields: readonly string[];
    /** Estimated bytes this entry occupies in the ring. */
    byteEstimate: number;
    /** Stanza summary, present only on entries recorded through recordStanza(). */
    stanza?: {
        tag: string;
        childCount: number;
        byteLength: number;
    };
}
export interface BlackBoxStats {
    entries: number;
    /** Entries accepted into the ring over the recorder lifetime. */
    recorded: number;
    /** Entries evicted oldest-first to make room for newer ones. */
    evicted: number;
    /** Entries refused: oversized for the byte budget, or offered after dispose(). */
    dropped: number;
    /** Total fields redacted over the recorder lifetime. */
    redactedFieldCount: number;
    estimatedBytes: number;
    maxEntries: number;
    maxBytes: number;
    /** Live bus subscriptions currently held. Zero after dispose(). */
    attachments: number;
    disposed: boolean;
}
export interface BlackBoxSnapshot {
    entries: readonly BlackBoxEntry[];
    stats: BlackBoxStats;
}
export interface BlackBoxAttachOptions<Events extends Record<string, unknown>> {
    events: readonly (keyof Events & string)[];
    category?: BlackBoxCategory;
}
/**
 * The recorder itself. All state lives on the instance; attaching the
 * same recorder to several buses is supported, and dispose() detaches
 * it from every one of them.
 */
export declare class BlackBoxRecorder {
    private readonly maxEntries;
    private readonly maxBytes;
    private readonly now;
    private readonly ring;
    private readonly detachments;
    private estimatedBytes;
    private seq;
    private recordedCount;
    private evictedCount;
    private droppedCount;
    private redactedCount;
    private disposed;
    constructor(options?: BlackBoxOptions);
    get isDisposed(): boolean;
    get size(): number;
    /**
     * Attach to any typed bus for the named events. Returns an
     * idempotent detach function; dispose() also detaches everything.
     */
    attach<Events extends Record<string, unknown>>(bus: TypedBus<Events>, options: BlackBoxAttachOptions<Events>): () => void;
    /** Attach to a client facade bus: session, pairing, and transport lifecycle events. */
    attachClientEvents(bus: TypedBus<ClientEventMap>): () => void;
    /** Attach to a service-layer bus for every known service event name. */
    attachServiceEvents(bus: TypedBus<ServiceEventMap>): () => void;
    /** Record one event payload directly. Returns the stored entry copy, or undefined when the entry was dropped. */
    record(category: BlackBoxCategory, event: string, payload?: unknown): BlackBoxEntry | undefined;
    /**
     * Record one stanza by summary only: tag, child count, and an
     * estimated byte length. The stanza content itself is never walked
     * for shape and never stored.
     */
    recordStanza(node: unknown): BlackBoxEntry | undefined;
    /** Bounded copy of the current ring, oldest first. Safe to share: it holds metadata only. */
    entries(): BlackBoxEntry[];
    /** Host inspection point: a bounded entries copy plus the counters. */
    snapshot(): BlackBoxSnapshot;
    stats(): BlackBoxStats;
    /** Empty the ring without detaching; counters keep accumulating so the loss stays observable. */
    clear(): void;
    /**
     * Detach from every bus and empty the ring. Idempotent. Afterwards
     * record() counts drops instead of storing, and attach() throws a
     * structured error.
     */
    dispose(): void;
    private store;
}
//# sourceMappingURL=blackbox.d.ts.map