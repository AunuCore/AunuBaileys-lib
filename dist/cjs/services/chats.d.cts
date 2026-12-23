import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import { AppStatePatcher } from './appstate.js';
import { type ChatThemeInput, type ContentInput } from './message-proto.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface ChatModification {
    archive?: boolean;
    pin?: boolean;
    /** Mute end timestamp in seconds, or null to unmute. */
    mute?: number | null;
    markRead?: boolean;
    delete?: boolean;
    clear?: boolean;
    star?: {
        messageId: string;
        fromMe?: boolean;
        starred: boolean;
        participant?: string;
    };
}
/** HB-795 addendum 114 (fix1557): bound for one purge-hook await (ms) — the attach paths' bound, so a hanging host hook refuses structured instead of wedging clearChat. */
export declare const CHAT_PURGE_HOOK_TIMEOUT_MS = 5000;
export declare class ChatsService implements DomainService {
    private readonly bus?;
    readonly name = "chats";
    private readonly patcher;
    /**
     * HB-1004 addendum 384 (fix1634): the patcher applyPatch
     * slot, snapshotted and bound at construction — the slot
     * was judged once and then read live per patch, so a
     * flipping getter handed every app-state spec to a
     * function that was never judged.
     */
    private readonly applyPatchBound;
    /**
     * HB-1004 addendum 200: the bus emit slot, snapshotted
     * and bound at construction (the addendum 187 shape) —
     * every emit site read `this.bus?.emit` live, so an
     * emit getter turning hostile after construction threw
     * raw after the patch had already landed.
     */
    private readonly busEmit;
    /** HB-795 addendum 93: the pinned chat-secret purge hook, snapshotted like the emit slot. */
    private readonly purgeChatSecretsHook;
    /**
     * HB-631 addendum 4: the disposed latch. dispose() was a
     * no-op — patches still departed and emits still published
     * from a disposed service, and the patcher this service
     * owns was never disposed, so its queued patches sent
     * after teardown. Only an owned patcher is disposed here;
     * a host-injected patcher stays the host's lifecycle.
     */
    private disposedFlag;
    /**
     * HB-631 addendum 14: the lifecycle epoch. The latch
     * alone cannot tell a call that began before a
     * dispose -> start cycle from one that began after
     * it — the latch is clear again in the new lifecycle,
     * so a pre-dispose call still in flight published its
     * emit (and its remaining keys' patches) into the
     * new lifecycle, regressing the host store to
     * pre-dispose values. Mutators pin the epoch at
     * their head; dispose and a revive start move it.
     */
    private lifecycleEpoch;
    private readonly ownsPatcher;
    private readonly applyDisposeWaiters;
    private assertLive;
    private epochCurrent;
    /** Refuse a patch that would depart from a dead lifecycle epoch. */
    private assertEpoch;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, patcher?: AppStatePatcher, hooks?: {
        purgeChatSecrets?: (chatId: string) => Promise<void>;
    });
    private purgeChatSecrets;
    start(): void;
    dispose(): void;
    private apply;
    /**
     * HB-1004 addendum 209: forward one event through
     * the bound snapshot, isolated — a host emit that
     * throws synchronously (or returns a rejecting
     * thenable) loses this event only; it must never
     * fail a call whose patch already landed, nor skip
     * the modifications behind it in the same call (the
     * group-service shape).
     */
    private emitEvent;
    /** Apply one chat modification: every key present is applied, in the order below. */
    chatModify(jid: string, mod: ChatModification): Promise<void>;
    archiveChat(jid: string, archived: boolean): Promise<void>;
    pinChat(jid: string, pinned: boolean): Promise<void>;
    muteChat(jid: string, muteEndTimestampSeconds: number | null): Promise<void>;
    /**
     * Mute for a relative duration instead of an absolute end
     * timestamp: the host no longer does its own clock arithmetic
     * (the classic seconds-vs-milliseconds slip produced mutes
     * ending in 1970 or in the year 56000). The duration is a
     * positive safe integer of seconds bounded by
     * MAX_MUTE_DURATION_SECONDS; `nowSeconds` is injectable for
     * tests and defaults to the current time.
     */
    muteChatFor(jid: string, durationSeconds: number, nowSeconds?: number): Promise<void>;
    markChatRead(jid: string, read?: boolean): Promise<void>;
    deleteChat(jid: string): Promise<void>;
    clearChat(jid: string): Promise<void>;
    starMessage(jid: string, messageId: string, starred: boolean, fromMe?: boolean, participant?: string): Promise<void>;
    /**
     * Favorites: one patch against the 'favorites' index of the
     * 'regular_low' collection (apiVersion 5). The action is
     * SyncActionValue field 56, a repeated list of favorite entries
     * whose field 1 is the chat id; adding uses a SET mutation and
     * removing a REMOVE mutation.
     */
    addToFavorites(jids: string[]): Promise<void>;
    removeFromFavorites(jids: string[]): Promise<void>;
    private favoritesPatch;
    /**
     * D-1698-B / D-1704-J: build the recorded direct-chat theme
     * content (a protocol message of type CHAT_THEME_SETTING carrying
     * the theme setting) for a host to send through the messages
     * service. The input is validated by running it through the one
     * shared content builder, so a malformed theme fails here with
     * the builder's structured error, not at send time.
     */
    buildDirectChatThemeContent(input: ChatThemeInput): ContentInput;
    setDirectChatWallpaper(jid: string, imageBytes?: Uint8Array): Promise<never>;
    resetDirectChatWallpaper(jid: string): Promise<never>;
    setDirectChatColorScheme(jid: string, scheme: string): Promise<never>;
    /** Exposed for tests and hosts that need the encoded index bytes. */
    static encodeIndex(index: string[]): Uint8Array;
}
/** HB-1069: the tc-token storage namespace (the donor keys namespace). */
export declare const TC_TOKEN_NAMESPACE = "tctoken";
/** HB-1069: the index sentinel key inside the tc-token namespace. */
export declare const TC_TOKEN_INDEX_KEY = "__index";
/** HB-1069: one rolling bucket, in seconds (604800 = 7 days; the window keeps four). */
export declare const TC_TOKEN_BUCKET_SECONDS = 604800;
/** HB-1069 addendum 1: clock-skew allowance on a token timestamp — one bucket of drift is tolerated; further into the future a timestamp can never age out. */
export declare const TC_TOKEN_MAX_FUTURE_SKEW_SECONDS = 604800;
/** HB-1069 addendum 2: distinct peers with tc-token work in flight (locks and issuances). */
export declare const MAX_TC_TOKEN_IN_FLIGHT_PEERS = 256;
/** HB-1069 addendum 9 (fix1347): operations queued behind one peer's tc-token lock, the running head included. */
export declare const MAX_TC_TOKEN_PEER_QUEUE_DEPTH = 32;
/** HB-1069: longest token bytes stored or attached. */
export declare const MAX_TC_TOKEN_BYTES = 8192;
/** HB-1069: token nodes one issuance result examines. */
export declare const MAX_TC_TOKEN_NODES_EXAMINED = 256;
/** HB-1069: storage JIDs the index sentinel remembers (oldest dropped). */
export declare const MAX_TC_TOKEN_INDEX_ENTRIES = 4096;
/** The string key/value store the tc-token entries ride (the auth-state store shape). */
export interface TcTokenStorePort {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
}
/** One stored trusted-contact token. */
export interface TcTokenEntry {
    token: Uint8Array;
    /** Token timestamp (epoch seconds) the issuance stamped. */
    timestamp: number;
    /** Sender timestamp (epoch seconds) of the last issuance, when known. */
    senderTimestamp?: number;
}
export interface TcTokenManagerDeps {
    store: TcTokenStorePort;
    /** Session query for the issuance iq; without it issuance is a structured refusal. */
    query?: (node: BinaryNode) => Promise<BinaryNode>;
    /** Clock override (ms); a throwing, non-finite or out-of-domain reading falls back to the wall clock. */
    now?: () => number;
    /**
     * Storage-JID resolver (the LID resolution the donor keys
     * storage by). A failure or an unusable answer falls back
     * to the canonical JID itself.
     */
    resolveStorageJid?: (jid: string) => Promise<string | undefined> | string | undefined;
    /**
     * Issuance-JID resolver: with issueToLid false the LID
     * resolves to its PN, with true the PN resolves to its
     * LID. A failure falls back to the canonical JID.
     */
    resolveIssuanceJid?: (jid: string, issueToLid: boolean) => Promise<string | undefined> | string | undefined;
    /** Issue tokens to the LID form instead of the PN form (default false). */
    issueToLid?: boolean;
    /** Bound for one store call (ms); a store that never settles refuses structured instead of wedging the lock chains (fix1309). */
    storeTimeoutMs?: number;
    /** Bound for one resolver call (ms); a resolver that never settles falls back to the JID itself instead of hanging the read/issuance path (HB-1069 addendum 17, fix1548). */
    resolverTimeoutMs?: number;
    /** Bound for one issuance query call (ms); a query that never settles refuses structured instead of parking the single-flight entry forever (HB-1069 addendum 20, fix1688). */
    queryTimeoutMs?: number;
}
/**
 * HB-1069: the regular-user gate — PN/LID/hosted user domains
 * only, never the PSA ('0'), the recorded bot phone ranges, or
 * a bot-domain address.
 */
export declare const isTcTokenRegularUser: (value: unknown) => boolean;
/**
 * HB-1069 addendum 5: the attach-side domain for a token
 * timestamp — the same judgement the load guard makes.
 * The attach validators (presence, contacts, messages)
 * accepted any timestamp under the 2100 ceiling, so a
 * far-future or long-expired token a custom port answered
 * attached forever, although the load guard would never
 * read it back. A timestamp attaches only while the
 * strict domain holds and the rolling bucket window has
 * not expired it.
 */
export declare const isTcTokenTimestampLive: (timestamp: number, nowSeconds: number) => boolean;
/**
 * HB-1069: the trusted-contact token manager — issuance and
 * read over the 'tctoken' namespace. The send-path attachment
 * itself lives with the message/presence senders, which call
 * buildTcTokenNode; this manager owns the token lifecycle.
 */
export declare class TcTokenManager {
    private readonly storeGet;
    private readonly storeSet;
    private readonly query;
    private readonly nowFn;
    private readonly resolveStorageJid;
    private readonly resolveIssuanceJid;
    private readonly issueToLid;
    private readonly storeTimeoutMs;
    private readonly resolverTimeoutMs;
    private readonly queryTimeoutMs;
    private readonly inFlight;
    private readonly storeWriteChains;
    private indexWriteGeneration;
    private readonly indexWriteIntents;
    private readonly peerLocks;
    private indexLock;
    private withPeerLock;
    private withIndexLock;
    constructor(deps: TcTokenManagerDeps);
    private boundedStore;
    private enqueueStoreWrite;
    private awaitStoreWritesSettled;
    private boundedQuery;
    private nowSeconds;
    private storageKey;
    private boundedResolver;
    private storageJidOf;
    private issuanceFormOf;
    /**
     * HB-1069 addendum 13 (fix1475): every storage form
     * one peer can sit under — the resolver's current
     * answer first (the canonical write target), the
     * canonical JID itself, and the linked alternates
     * both resolvers name. A token stored before the
     * PN<->LID link was learned sits under the PN form;
     * the single resolver answer flipped to the LID
     * form afterwards, so reads missed the live token,
     * the due check re-issued inside the same bucket
     * (the addendum 11/12 markers sat unread in the old
     * entry), and the orphaned entry kept a second
     * store/index slot for one peer. Reads merge every
     * form (the youngest token wins, timestamps take
     * their maxima); writes land on the primary form
     * and blank the migrated ones.
     */
    private storageFormsOf;
    /** The merged view of one peer's per-form entries: the youngest token wins; sender/attempt stamps take their maxima. */
    private mergeTcEntries;
    private readMergedEntry;
    /** Write the merged entry on the primary form, blank the migrated forms (the store port has no delete; an empty entry states nothing), and move the index to the primary. */
    private writeMergedEntry;
    private readStoredEntry;
    /**
     * HB-1069 addendum 4: the write-path read. A store
     * read that fails is a verdict, not an absent entry —
     * the lenient read above flattened both into
     * undefined, so one transient failure inside a write
     * critical section became a destructive write from an
     * empty snapshot (index rewritten peer-only, an older
     * token overwriting a newer one, a preserved sender
     * timestamp erased). A corrupt stored value still
     * decodes as absent; only the store's own failure
     * refuses the write.
     */
    private readStoredEntryForWrite;
    private writeStoredEntry;
    private updateIndex;
    private updateIndexLocked;
    private repairStaleIndexWrite;
    /**
     * Read one peer's stored token. Never throws: a
     * non-regular peer, an unreadable entry and an expired
     * token all answer undefined; an expired token is
     * cleared while its sender timestamp is preserved.
     */
    readTcToken(jid: string): Promise<TcTokenEntry | undefined>;
    /**
     * Build the <tctoken> attach node for one peer's stored
     * token, or undefined when no live token is stored.
     * Never throws (the read contract).
     */
    buildTcTokenNode(jid: string): Promise<BinaryNode | undefined>;
    /**
     * Store the token an issuance result carried. The
     * fallback JID (the storage JID the issuance was for)
     * wins over the token node's own jid attribute when
     * both name the same peer (LID-vs-PN form); a token
     * node naming a DIFFERENT peer is never stored under
     * the fallback (HB-1069 addendum 6, fix1238). The
     * incoming timestamp is required and a newer timestamp
     * wins over the stored one. Answers whether a token
     * was stored.
     */
    storeTcTokenFromResult(result: BinaryNode, fallbackJid: string): Promise<boolean>;
    private storeFromResultForms;
    /**
     * Issue a fresh token for one peer when the rolling
     * bucket says one is due (no sender timestamp, or the
     * sender bucket is older than the current bucket).
     * Concurrent calls for one peer share one issuance.
     * Answers whether a token was issued and stored.
     */
    issueTcTokenIfNeeded(jid: string): Promise<boolean>;
    private recordIssuanceAttempt;
    private issueTcToken;
}
//# sourceMappingURL=chats.d.ts.map