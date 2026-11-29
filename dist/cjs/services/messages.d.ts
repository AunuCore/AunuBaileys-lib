import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { PeerPreKeyBundle } from '../signal/provider.js';
import type { DomainService } from './host.js';
import { type ContentInput, type ParsedMessage, type ViewOnceVersion } from './message-proto.js';
export interface StoredMessage {
    id: string;
    chatId: string;
    from: string;
    fromMe: boolean;
    content: ContentInput;
    timestamp: number;
    /**
     * Envelope preserved from the original send / receive, so a 1:1
     * retry-receipt re-send rebuilds the same wrapper instead of
     * degrading the message to a plain one (HB-533 addendum): the
     * stamped secret (a copy — never the caller's buffer), the
     * view-once wrapper version, and the AI label. Absent when the
     * original message carried none of them.
     */
    messageSecret?: Uint8Array;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    /**
     * Send-side only: the secure-meta label is a stanza-level <biz>
     * decision, not a proto field, so the parser never recovers it
     * from a received message — an inbound commit leaves this absent
     * and a retry of a received message cannot restore the label.
     * The outbound commit records the caller's option, and the retry
     * re-send replays it so the <biz> companion node is rebuilt.
     */
    secureMetaServiceLabel?: boolean;
}
export interface MessageStore {
    upsert(chatId: string, message: StoredMessage): void;
    get(chatId: string, id: string): StoredMessage | undefined;
}
/** In-memory store: per-chat bounded maps inside a bounded chat map. */
export declare class MemoryMessageStore implements MessageStore {
    private readonly chats;
    upsert(chatId: string, message: StoredMessage): void;
    get(chatId: string, id: string): StoredMessage | undefined;
}
export interface DeadLetterEntry {
    chatId: string;
    content: ContentInput;
    errorCode: string;
    attempts: number;
    at: number;
}
export type MessagesEventMap = {
    'messages.upsert': {
        message: StoredMessage;
    };
    'messages.decrypt-failure': {
        chatId: string;
        id: string;
        code: string;
    };
    /**
     * Consecutive decrypt failures from one peer reached the escalation
     * threshold (O-1470-A): at this point the host should rebuild the
     * session with that peer — the signal provider contract exposes
     * no session-rebuild primitive, so the rebuild itself is the
     * host's move, surfaced here instead of silently retrying message
     * by message (spec Bagian 7).
     */
    'messages.decrypt-failure-escalation': {
        chatId: string;
        peerId: string;
        failures: number;
        code: string;
    };
    'messages.dead-letter': {
        entry: DeadLetterEntry;
    };
    'messages.receipt-failed': {
        chatId: string;
        id: string;
        code: string;
    };
    'messages.lock-watchdog': {
        chatId: string;
        waitedMs: number;
    };
    /** A retry-receipt re-send of the sender-key distribution failed (inbound path; outbound failures throw to the send caller instead). */
    'messages.distribution-failed': {
        chatId: string;
        member: string;
        code: string;
    };
    /** A 1:1 retry receipt could not be answered: the message is not in the store, or the per-message re-send budget is exhausted. */
    'messages.retry-not-found': {
        chatId: string;
        messageId: string;
        reason: 'not-in-store' | 'retry-limit';
    };
};
export interface SendOptions {
    messageId?: string;
    messageSecret?: Uint8Array;
    peerBundle?: PeerPreKeyBundle;
    alternateAddress?: string;
    allowLidWhenPnUnknown?: boolean;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    secureMetaServiceLabel?: boolean;
    /**
     * Group sends only: the member JIDs the sender-key distribution
     * must be encrypted for, one authenticated 1:1 stanza each. The
     * distribution is never broadcast to the group in the clear — a
     * group send without members is a structured error, not a
     * plaintext fallback.
     */
    groupMembers?: string[];
    /** Pre-key bundles for group members without an established 1:1 session, keyed by peer id (peerIdFromJid(member)). */
    groupPeerBundles?: Record<string, PeerPreKeyBundle>;
}
export interface MessagesServiceOptions {
    store?: MessageStore;
    /** Injectable sleep for retry backoff; tests pass an instant one. */
    sleep?: (ms: number) => Promise<void>;
    /** Per-chat lock bound in milliseconds (spec default 30 s). */
    lockTimeoutMs?: number;
    now?: () => number;
    /**
     * Initial cached value of the 'readreceipts' privacy setting, when
     * the host already knows it. The cache is kept current afterwards by
     * 'settings.update' events on the shared bus; until a value is known
     * the service behaves as if the setting were 'all'.
     */
    readReceiptsPrivacy?: string;
    /**
     * Host-supplied bot message secret resolver (D-1457-A): when it
     * returns the 32-byte secret for an incoming stanza, an `msmsg`
     * bot payload on that stanza is decrypted and surfaced as the
     * 'messages.meta-ai' service event. When it returns undefined (or
     * is not configured), msmsg payloads are left untouched — the key
     * material lives with the host, never in this service.
     */
    botMessageSecret?: (info: {
        chatId: string;
        id: string;
        sender: string;
    }) => Uint8Array | undefined;
}
/** Generate one message id: 16 random bytes as upper-case hex (this layer's own generator). */
export declare const generateMessageId: () => string;
/** The signal peer id for a JID: its user part, device-stripped. */
export declare const peerIdFromJid: (jid: string) => string;
export declare class MessagesService implements DomainService {
    readonly name = "messages";
    /**
     * Optional hook invoked after a received message is committed (and
     * after its receipt is on the wire). PollManager registers here to
     * ingest encrypted votes. Hook failures are isolated: they never break
     * the receive pipeline.
     */
    onContent: ((info: {
        message: StoredMessage;
        parsed: ParsedMessage;
    }) => void) | undefined;
    private readonly port;
    private readonly bus;
    private readonly store;
    private readonly sleep;
    private readonly lockTimeoutMs;
    private readonly now;
    private readonly dedup;
    private readonly deadLetterList;
    private readonly locks;
    /**
     * Per-sender receive queues (HB-540): stanzas from one sender are
     * handled strictly in arrival order, so a sender-key distribution
     * commits before a group ciphertext from the same sender decrypts.
     * Entries are deleted as soon as they drain; see MAX_RECEIVE_QUEUES
     * for the overflow rule.
     */
    private readonly receiveQueues;
    /** Shared chain for senders arriving while the queue map is at budget. */
    private overflowReceive;
    /**
     * Groups whose current sender-key distribution is known delivered,
     * per member peer id. Keyed by the sender-key id, the chain's
     * stable identity (the distribution bytes themselves are a
     * creation-time snapshot, so they are stable too). A group send
     * consults this before distributing: members already recorded are
     * skipped, members that failed are retried on the next send, and a
     * rotated chain (a new key id) invalidates the record so everyone
     * is re-supplied.
     */
    private readonly distributionDelivered;
    /** Re-send counts for 1:1 retry receipts, keyed `${peerChat}:${messageId}`. */
    private readonly retryCounts;
    /**
     * Dedup keys whose receipt actually left (HB-561): a committed
     * message whose receipt send failed is NOT in here, so a
     * redelivery of that message re-sends the receipt instead of being
     * swallowed by the dedup early-return. Same bound as the dedup map.
     */
    private readonly receipted;
    /** Consecutive decrypt-failure counts per canonical peer JID (O-1470-A); reset by the next successful decrypt from that peer. */
    private readonly decryptFailures;
    /** Cached 'readreceipts' privacy value; undefined until the host or a settings event supplies one. */
    private readReceiptsPrivacy;
    /** Host-supplied bot message secret resolver (D-1457-A); see MessagesServiceOptions. */
    private readonly botMessageSecret;
    private unsubscribe;
    private receiptUnsubscribe;
    private settingsUnsubscribe;
    private disposed;
    constructor(port: SessionPort, bus: TypedBus<MessagesEventMap>, options?: MessagesServiceOptions);
    get messageStore(): MessageStore;
    deadLetters(): DeadLetterEntry[];
    start(): void;
    dispose(): void;
    send(chatJid: string, content: ContentInput, opts?: SendOptions): Promise<StoredMessage>;
    /**
     * The one send path for every stanza this service emits with content
     * (messages and sender-key distributions): the tracked send when the
     * port offers it, the synchronous handoff otherwise. A distribution
     * sent through the untracked path used to report success while its
     * frame never left (HB-526 addendum): the caller then recorded the
     * member as delivered and never re-supplied the chain. Routing both
     * paths through here keeps a tracked rejection visible to the
     * caller's retry budget instead of silently recorded as delivered.
     * Receipt stanzas stay on the plain sendNode — they are
     * fire-and-forget by design and never feed a delivery record.
     */
    private sendStanza;
    private sendWithRetry;
    private sendOnce;
    /**
     * Deliver the current sender-key distribution to every member that
     * does not already hold it, one authenticated 1:1 stanza per member.
     * The distribution bytes are secret key material: they are encrypted
     * under each member's 1:1 session and never sent to the group
     * itself, so no router — including the server — ever sees the chain
     * key. Each member has its own bounded retry budget, separate from
     * the message-send budget; a member that ultimately cannot be
     * reached fails the send loudly instead of being silently skipped.
     */
    private ensureGroupDistribution;
    /**
     * Encrypt one distribution for one member and send it, with its own
     * bounded retry budget. The send is tracked when the port offers
     * it (HB-526 addendum): a rejected tracked send is a transient
     * failure inside this budget, and the member is only marked
     * delivered by the caller once this resolves — a frame that never
     * left must never become a delivery record.
     */
    private sendDistributionToMember;
    /**
     * The receive-queue key for a stanza: the SENDER's peer id, never
     * the chat. A sender-key distribution arrives in the sender's 1:1
     * chat while the group ciphertext it unlocks arrives in the group
     * chat — only the shared sender key serialises the two (HB-540).
     * Stanzas whose sender cannot be determined share the empty key;
     * handleIncoming rejects them with a structured event either way.
     */
    private receiveKeyOf;
    /**
     * Serialise handleIncoming per sender (HB-540, invariant C: receive
     * order decrypt → commit → receipt). The stanza dispatcher hands
     * stanzas over synchronously without awaiting, so without this
     * queue a group ciphertext could start decrypting before the
     * distribution stanza right ahead of it had committed its sender
     * key — the message then failed with 'signal/no-sender-key' and,
     * v3 sending no retry receipt on decrypt failure, was lost.
     *
     * The wait for a turn is bounded by the same watchdog as the send
     * locks: on timeout the watchdog event fires and the stanza
     * proceeds anyway — the wait is cancelled, the holder is never
     * killed mid-operation, and no message is dropped over a stuck
     * queue. Queue entries delete themselves as soon as they drain.
     */
    private enqueueReceive;
    private handleIncoming;
    /** The canonical (phone-number) form of a JID when the identity map already links its other form; the JID itself otherwise. */
    private canonicalJid;
    private buildReceiptNode;
    /**
     * Decrypt one bot msmsg payload (D-1457-A) and surface it as the
     * 'messages.meta-ai' service event. Returns false when the host
     * supplied no secret for this stanza — the payload is then not
     * this service's to open and the stanza flows on untouched. A
     * decryption failure is reported on 'messages.decrypt-failure'
     * with the structured 'meta-ai/...' code and still counts as
     * handled: the payload was addressed to this path, not to the
     * signal pipeline. The candidate message ids are the id forms the
     * stanza itself names, plus the stanza id; the candidate targets
     * are the account's own ids (its phone-number form and, when the
     * identity map links one, its LID form).
     */
    private handleBotMsmsg;
    /**
     * One decrypt failure (O-1470-A): the failure event fires and the
     * peer's consecutive-failure counter advances; at the threshold
     * the escalation event fires. Spec Bagian 7 wants a session
     * rebuild on a run of failures, and the provider contract has no
     * rebuild primitive, so the rebuild is surfaced to the host
     * through that event instead of being faked here. Answering the
     * failure with a retry receipt was considered and deliberately
     * NOT done: the pinned pipeline tests require a decrypt failure
     * to produce no receipt of any kind (a receipt may only follow a
     * commit, Bagian 3), so the re-send request stays the peer's and
     * the server's business, driven by the missing receipt.
     */
    private noteDecryptFailure;
    /**
     * Answer a retry receipt: the peer reports it could not decrypt a
     * message and asks for it again.
     *
     * v3-defined shape (the retry-receipt wire shape is NOT yet verified
     * against the real protocol — see WORKLOG): a `receipt` stanza with
     * `type: 'retry'` and `id` the undecryptable message's id. Group
     * form: `to` the group, `participant` (or `from`) the requesting
     * member. 1:1 form: `from` the peer, with `to` either absent or our
     * own JID (the server-routed form).
     *
     * The group request is honoured only for members the local delivery
     * record already lists for the group: handing the sender key to
     * anyone else would let a non-member decrypt the group. A member
     * whose record was lost (e.g. restart) gets the distribution again
     * on the next group send instead.
     *
     * A 1:1 request is answered from the store (spec Bagian 10): the
     * stored content is re-sent under the same message id with fresh
     * encryption, carrying the stored envelope (view-once version,
     * message secret, AI label, secure-meta label) so the re-send is
     * the same message, not a plain one (HB-533 addendum). Re-sends per message are capped; a message that is
     * not in the store, or a request beyond the cap, is answered with a
     * structured 'messages.retry-not-found' event, never silence.
     */
    /** The shared service bus viewed with the service event map (see start()). */
    private serviceBus;
    /**
     * Surface a non-retry receipt stanza as 'message-receipt.update'.
     * Only the attributes this layer already reads on receipts are
     * carried (id, chat, type, participant); a stanza without an id or
     * an addressable chat is not an event.
     */
    private emitReceiptUpdate;
    private handleRetryReceipt;
    /** Group branch of handleRetryReceipt: re-send the sender-key distribution to a recorded member. */
    private handleGroupRetryReceipt;
    /**
     * Send read receipts for messages present in the store. Ids with no
     * committed message are skipped; the return value is the number of
     * receipts actually sent, so the skip stays observable.
     */
    readMessages(chatId: string, ids: string[]): number;
    private recordDeadLetter;
    /**
     * Per-chat mutex with a bounded wait AND a bounded hold (Bagian 6).
     * The wait bound is enforced by racing the queue tail against a
     * timeout: a waiter that outlives it fails with
     * 'messages/lock-timeout' and the watchdog event fires. The hold
     * bound (HB-562) is a per-holder timer started at acquisition: when
     * it fires, the watchdog event fires again and the handle's
     * `expired` promise rejects, so the holder's operation fails with
     * the same structured 'messages/lock-timeout' and the caller's
     * finally releases the lock for the next waiter. The watchdog
     * never kills the transport and never guesses the stuck
     * operation's outcome.
     */
    private acquireLock;
}
//# sourceMappingURL=messages.d.ts.map