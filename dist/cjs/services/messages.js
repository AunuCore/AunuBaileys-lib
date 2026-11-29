"use strict";
// MessagesService (L5): the send/receive pipeline of
// spec/send-receive-pipeline.md.
//
// Locked invariants implemented here:
// - Receive order (Bagian 3): decrypt -> identity normalisation -> dedup
//   -> store commit -> receipt -> announce. A DELIVERY receipt is never
//   sent for a message that was not committed; a decrypt failure
//   produces a structured event and stops, with no store write. One
//   bounded pre-check runs before decryption (HB-621 + HB-627): when
//   the stanza's id is already committed under any linked address
//   form, decryption is skipped entirely and the stanza takes the
//   dedup branch (delivery receipt re-sent, no failure counting) —
//   the signal layer consumes one-time key material on the first
//   decrypt, so re-decrypting a redelivery can only fail and would
//   strike the failure counter against a healthy session. The locked
//   order above still governs every genuinely new message. One
//   bounded exception, and it is not a delivery receipt: when a 1:1
//   peer's consecutive decrypt failures reach the escalation threshold,
//   the service rebuilds that peer's session (resetPeer) and then sends
//   a retry receipt for the crossing message — a re-send REQUEST that
//   acknowledges nothing (O-1470-A facet a; spec Bagian 3 + Bagian 7).
// - Dedup keys are namespaced `chat|sender|direction|id` (Bagian 5).
// - Sends are serialised per chat by a lock with a 30 s bound (Bagian 6);
//   the bound applies to the WAIT and to the HOLD: a waiter that
//   outlives it fails with 'messages/lock-timeout', and a holder that
//   outlives it has its operation rejected with the same structured
//   error while the watchdog event fires — the lock is then released
//   so the chat is never wedged by one stuck send (HB-562).
// - Outbound messages are committed to the store (outbound dedup) only
//   after the send itself succeeds (Bagian 6.5): when the port offers a
//   tracked send, that means after its promise resolves (the frame is
//   flushed); a failed send commits nothing and flows into the bounded
//   retry / dead-letter path instead of being recorded as sent.
// - Retries are bounded (5 attempts, exponential backoff from 1 s
//   with factor 2 capped at 30 s, through an injectable sleep — the
//   spec Bagian 7 budget) and exhausted/permanent failures land in an
//   observable bounded dead-letter list (Bagian 7).
Object.defineProperty(exports, "__esModule", { value: true });
exports.MessagesService = exports.peerIdFromJid = exports.generateMessageId = exports.MemoryMessageStore = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const content_js_1 = require("./content.js");
const message_edit_js_1 = require("./message-edit.js");
const meta_ai_js_1 = require("./meta-ai.js");
const message_proto_js_1 = require("./message-proto.js");
const MAX_CHATS_IN_STORE = 1_000;
const MAX_MESSAGES_PER_CHAT = 1_000;
/**
 * Cap on distinct per-sender receive queues (HB-540). Senders beyond
 * the cap share one overflow chain, so the map stays bounded while
 * serialisation coarsens instead of disappearing (invariant A).
 */
const MAX_RECEIVE_QUEUES = 1_000;
/** In-memory store: per-chat bounded maps inside a bounded chat map. */
class MemoryMessageStore {
    chats = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_CHATS_IN_STORE });
    upsert(chatId, message) {
        let chat = this.chats.get(chatId);
        if (chat === undefined) {
            chat = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_MESSAGES_PER_CHAT });
            this.chats.set(chatId, chat);
        }
        chat.set(message.id, message);
    }
    get(chatId, id) {
        return this.chats.get(chatId)?.get(id);
    }
}
exports.MemoryMessageStore = MemoryMessageStore;
const DEDUP_LIMIT = 10_000;
const DEAD_LETTER_LIMIT = 500;
/** Send retry budget (spec Bagian 7): 5 attempts, exponential backoff from 1 s, factor 2, capped at 30 s. */
const MAX_SEND_ATTEMPTS = 5;
const SEND_BACKOFF_BASE_MS = 1_000;
const SEND_BACKOFF_CAP_MS = 30_000;
const LOCK_DEFAULT_TIMEOUT_MS = 30_000;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
/** Consecutive decrypt failures from one peer that trigger the session-recovery escalation event (O-1470-A). */
const DECRYPT_FAILURE_ESCALATION_THRESHOLD = 3;
/**
 * Abandon bound for a per-chat lock whose holder never settles
 * (observation K5, run-1520): a multiple of the lock bound. The
 * caller-facing bound (lockTimeoutMs) rejects the caller and keeps
 * the lock held for the in-flight send (HB-562); the abandon bound
 * is the far larger horizon past which a send that still has not
 * settled is treated as abandoned — the lock is released and the
 * chat unwedges, observably. Ten times the caller bound keeps the
 * two horizons far apart: no send that settles within ten lock
 * bounds ever loses its exclusivity.
 */
const LOCK_ABANDON_MULTIPLE = 10;
/** Separate retry budget for sender-key distribution (HB-518): it is not charged against the message-send budget. */
const MAX_DISTRIBUTION_ATTEMPTS = 3;
/** Delivery records are an optimisation (re-sending a distribution is always safe), so the map is capped and evicts oldest-first. */
const MAX_DISTRIBUTION_GROUPS = 1_000;
/** Per-message cap on 1:1 retry-receipt re-sends: a peer that keeps asking beyond this is answered with 'retry-limit', not another copy. */
const MAX_MESSAGE_RETRY_RESENDS = 5;
/** The retry counter map is bookkeeping only, so it is capped like every other collection. */
const RETRY_COUNT_LIMIT = 1_000;
const defaultSleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});
/** Generate one message id: 16 random bytes as upper-case hex (this layer's own generator). */
const generateMessageId = () => (0, node_crypto_1.randomBytes)(16).toString('hex').toUpperCase();
exports.generateMessageId = generateMessageId;
const errorCodeOf = (err) => {
    if (err instanceof errors_js_1.KernelError) {
        return err.code;
    }
    return 'messages/unknown-error';
};
const isPermanent = (err) => {
    if (err instanceof errors_js_1.KernelError) {
        return (err.code.startsWith('content/') ||
            err.code === 'messages/no-session' ||
            err.code === 'messages/lock-timeout' ||
            err.code === 'messages/invalid-input');
    }
    return false;
};
const isTransient = (err) => err instanceof errors_js_1.TransportError || err instanceof errors_js_1.SessionError || err instanceof errors_js_1.SignalError;
/** Encode a non-negative integer as `bytes` big-endian bytes (retry-receipt key ids and registration ids travel in this form). */
const uintBytesBE = (value, bytes) => {
    const out = new Uint8Array(bytes);
    let remaining = value;
    for (let i = bytes - 1; i >= 0; i--) {
        out[i] = remaining & 0xff;
        remaining = Math.floor(remaining / 256);
    }
    return out;
};
/** Read a big-endian byte array back into a number; undefined when it is not a byte array of 1..6 bytes. */
const uintFromBytesBE = (value) => {
    if (!(value instanceof Uint8Array) || value.byteLength === 0 || value.byteLength > 6) {
        return undefined;
    }
    let result = 0;
    for (const byte of value) {
        result = result * 256 + byte;
    }
    return result;
};
/**
 * The raw 32-byte form of a curve public key for the retry-receipt
 * bundle shape: provider keys arrive 33-byte 0x05-prefixed and are
 * stripped; an already-raw 32-byte key passes through. Anything
 * else is not a key this shape can carry (undefined).
 */
const rawKeyBytes = (value) => {
    if (!(value instanceof Uint8Array)) {
        return undefined;
    }
    if (value.byteLength === 32) {
        return new Uint8Array(value);
    }
    if (value.byteLength === 33 && value[0] === 5) {
        return new Uint8Array(value.subarray(1));
    }
    return undefined;
};
/**
 * The provider form of a curve public key carried by a retry
 * receipt: the raw 32-byte form gains its 0x05 prefix back; a
 * 33-byte prefixed key passes through. Anything else is malformed.
 */
const prefixedKeyBytes = (value) => {
    if (!(value instanceof Uint8Array)) {
        return undefined;
    }
    if (value.byteLength === 33 && value[0] === 5) {
        return new Uint8Array(value);
    }
    if (value.byteLength === 32) {
        const out = new Uint8Array(33);
        out[0] = 5;
        out.set(value, 1);
        return out;
    }
    return undefined;
};
/** A key id that fits the retry-receipt 3-byte id form. */
const isKeyId = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xff_ff_ff;
/** The node children of a stanza node, shape-guarded: malformed (null / non-object) entries are dropped, never dereferenced. */
const nodeChildrenOf = (node) => {
    if (!Array.isArray(node.content)) {
        return [];
    }
    return node.content.filter((child) => child !== null && typeof child === 'object');
};
/** The signal peer id for a JID: its user part, device-stripped. */
const peerIdFromJid = (jid) => {
    const at = jid.lastIndexOf('@');
    const userPart = at > 0 ? jid.slice(0, at) : jid;
    const colon = userPart.lastIndexOf(':');
    return colon > 0 ? userPart.slice(0, colon) : userPart;
};
exports.peerIdFromJid = peerIdFromJid;
const stanzaTypeFor = (kind) => {
    switch (kind) {
        case 'reaction':
            return 'reaction';
        case 'pollCreation':
        case 'pollVote':
        case 'pollResult':
            return 'poll';
        case 'event':
            return 'event';
        case 'image':
        case 'video':
        case 'audio':
        case 'document':
        case 'sticker':
        case 'stickerAudio':
        case 'stickerPack':
        case 'album':
            return 'media';
        default:
            return 'text';
    }
};
class MessagesService {
    name = 'messages';
    /**
     * Optional hook invoked after a received message is committed (and
     * after its receipt is on the wire). PollManager registers here to
     * ingest encrypted votes. Hook failures are isolated: they never break
     * the receive pipeline.
     */
    onContent;
    port;
    bus;
    store;
    sleep;
    lockTimeoutMs;
    lockAbandonMs;
    now;
    dedup = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    deadLetterList = [];
    locks = new Map();
    /**
     * Per-sender receive queues (HB-540): stanzas from one sender are
     * handled strictly in arrival order, so a sender-key distribution
     * commits before a group ciphertext from the same sender decrypts.
     * Entries are deleted as soon as they drain; see MAX_RECEIVE_QUEUES
     * for the overflow rule.
     */
    receiveQueues = new Map();
    /** Shared chain for senders arriving while the queue map is at budget. */
    overflowReceive;
    /**
     * Groups whose current sender-key distribution is known delivered,
     * per member peer id. Keyed by the sender-key id, the chain's
     * stable identity (the distribution bytes themselves are a
     * creation-time snapshot, so they are stable too). A group send
     * consults this before distributing: members already recorded are
     * skipped, members that failed are retried on the next send, and a
     * rotated chain (a new key id) invalidates the record so everyone
     * is re-supplied.
     * `previousMembers` (HB-541 addendum 1) are members of the
     * previous chain who have not yet received the new one: after a
     * rotation they stay answerable to retry receipts, and each one
     * joins `members` only once its own re-send resolves. They are
     * never counted as holders of the new chain — claiming them in
     * `members` would make the next group send skip them, the
     * HB-541-main failure. A group send drops the field when it
     * re-supplies everyone (it rewrites the whole record).
     */
    distributionDelivered = new Map();
    /** Re-send counts for 1:1 retry receipts, keyed `${peerChat}:${messageId}`. */
    retryCounts = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    /**
     * Dedup keys whose receipt actually left (HB-561): a committed
     * message whose receipt send failed is NOT in here, so a
     * redelivery of that message re-sends the receipt instead of being
     * swallowed by the dedup early-return. Same bound as the dedup map.
     */
    receipted = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    /**
     * Consecutive decrypt-failure counts per (chat, canonical peer)
     * pair (O-1470-A; keying per channel since HB-630 — a sender's
     * 1:1 ratchet session and its group sender-key chain are
     * independent sessions, so failures on one must neither arm nor
     * consume the other's recovery); reset by the next successful
     * decrypt on the same (chat, peer) pair.
     */
    decryptFailures = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    /** Cached 'readreceipts' privacy value; undefined until the host or a settings event supplies one. */
    readReceiptsPrivacy;
    /** Host-supplied bot message secret resolver (D-1457-A); see MessagesServiceOptions. */
    botMessageSecret;
    /** Opt-in view-once resend (D-1505-A); see MessagesServiceOptions. */
    viewOnceResend;
    notificationUnsubscribe;
    unsubscribe;
    receiptUnsubscribe;
    settingsUnsubscribe;
    disposed = false;
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        this.store = options.store ?? new MemoryMessageStore();
        this.sleep = options.sleep ?? defaultSleep;
        this.lockTimeoutMs =
            options.lockTimeoutMs !== undefined && Number.isFinite(options.lockTimeoutMs) && options.lockTimeoutMs > 0
                ? // Clamped to the 32-bit timer range (HB-547): an
                    // unclamped lockTimeoutMs above MAX_TIMER_MS overflows
                    // the watchdog setTimeout to ~1ms and every waiter
                    // would time out almost immediately.
                    Math.min(Math.round(options.lockTimeoutMs), MAX_TIMER_MS)
                : LOCK_DEFAULT_TIMEOUT_MS;
        this.lockAbandonMs = Math.min(this.lockTimeoutMs * LOCK_ABANDON_MULTIPLE, MAX_TIMER_MS);
        this.now = options.now ?? Date.now;
        this.readReceiptsPrivacy =
            typeof options.readReceiptsPrivacy === 'string' && options.readReceiptsPrivacy.length > 0
                ? options.readReceiptsPrivacy
                : undefined;
        this.botMessageSecret = options.botMessageSecret;
        this.viewOnceResend = options.viewOnceResend === true;
    }
    get messageStore() {
        return this.store;
    }
    deadLetters() {
        return [...this.deadLetterList];
    }
    start() {
        // A service restarted after dispose (ServiceHost startAll after
        // disposeAll) must send again: the disposed latch is a property
        // of the current run, not of the instance's lifetime.
        this.disposed = false;
        if (this.unsubscribe !== undefined) {
            return;
        }
        this.unsubscribe = this.port.onNode('message', (node) => {
            this.enqueueReceive(node);
        });
        this.notificationUnsubscribe = this.port.onNode('notification', (node) => {
            try {
                this.handleViewOnceUnavailableNotice(node);
            }
            catch {
                // The notice handler guards every field it reads; this
                // catch is the last line so a malformed notice can
                // never escape into the stanza route.
            }
        });
        this.receiptUnsubscribe = this.port.onNode('receipt', (node) => {
            void this.handleRetryReceipt(node).catch(() => {
                // A failed re-send is reported on the bus inside the
                // handler; nothing may escape as an orphaned rejection.
            });
        });
        // The host shares one bus across services: PrivacyService emits
        // 'settings.update' on that same bus, but the event is typed in
        // ServiceEventMap, not in this service's MessagesEventMap — hence
        // the typed view over the same bus instance.
        const sharedBus = this.bus;
        this.settingsUnsubscribe = sharedBus.on('settings.update', (payload) => {
            if (payload.category === 'readreceipts' && typeof payload.value === 'string') {
                this.readReceiptsPrivacy = payload.value;
            }
        });
    }
    dispose() {
        this.disposed = true;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.notificationUnsubscribe?.();
        this.notificationUnsubscribe = undefined;
        this.receiptUnsubscribe?.();
        this.receiptUnsubscribe = undefined;
        this.settingsUnsubscribe?.();
        this.settingsUnsubscribe = undefined;
        this.locks.clear();
        this.receiveQueues.clear();
        this.overflowReceive = undefined;
    }
    // ---- send ---------------------------------------------------------------
    async send(chatJid, content, opts = {}) {
        if (typeof chatJid !== 'string' || chatJid.length === 0) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send requires a non-empty chat JID');
        }
        // The lock is keyed on the RESOLVED address (HB-556): two
        // callers naming the same peer in different address forms
        // resolve to one target, and serialisation must follow the
        // target, not the caller's spelling. A resolution failure is
        // not thrown here — sendOnce reproduces it inside the
        // retry/dead-letter path, exactly as before.
        let lockKey = chatJid;
        try {
            lockKey = (0, content_js_1.assertAddressable)((0, message_proto_js_1.contentKindOf)(content), chatJid, {
                ...(opts.alternateAddress !== undefined ? { alternateAddress: opts.alternateAddress } : {}),
                ...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
                identity: this.port.identity
            }).address;
        }
        catch {
            lockKey = chatJid;
        }
        // One message id is pinned for the whole call (HB-557): a
        // retry re-sends the SAME message, so every attempt must carry
        // the id the first attempt used — regenerating per attempt
        // would deliver duplicates under different ids and defeat the
        // receiver's dedup. A caller-supplied id is honoured as-is.
        const pinnedOpts = { ...opts };
        if (pinnedOpts.messageId === undefined) {
            pinnedOpts.messageId = (0, exports.generateMessageId)();
        }
        // The message secret is pinned the same way (HB-634): a
        // biz-required kind (or any kind under the secure-meta label)
        // would otherwise be rebuilt per attempt with a FRESH random
        // secret while the id stays pinned, so an early attempt that
        // reached the peer before its send failed transiently leaves
        // the peer holding a secret the committed record — taken from
        // the successful later attempt — never names. Generating the
        // secret once here, under exactly the conditions buildOutgoing
        // would generate one, makes every attempt stamp the same
        // secret. A caller-supplied secret passes through unchanged;
        // kinds that need no secret stay secretless.
        if (pinnedOpts.messageSecret === undefined) {
            let kind;
            try {
                kind = (0, message_proto_js_1.contentKindOf)(content);
            }
            catch {
                kind = undefined;
            }
            if (kind !== undefined && (content_js_1.BIZ_REQUIRED_KINDS.has(kind) || pinnedOpts.secureMetaServiceLabel === true)) {
                pinnedOpts.messageSecret = new Uint8Array((0, node_crypto_1.randomBytes)(32));
            }
        }
        const lock = await this.acquireLock(lockKey);
        const lockAcquiredAt = this.now();
        const operation = this.sendWithRetry(chatJid, content, pinnedOpts);
        let settled = false;
        const tracked = operation.then((result) => {
            settled = true;
            return result;
        }, (err) => {
            settled = true;
            throw err;
        });
        try {
            return await Promise.race([tracked, lock.expired]);
        }
        finally {
            if (settled) {
                lock.release();
            }
            else {
                // HB-562 facet (run-1485): the caller is rejected with
                // 'messages/lock-timeout' now, but the in-flight send is
                // NOT abandoned and the lock is NOT freed early — freeing
                // it here let the next send to this chat start while this
                // one was still in flight, breaking per-chat
                // serialisation (invariant C), and the timed-out send
                // then committed as an orphan the caller could not see.
                // Instead the lock stays held until the send settles:
                // a late success commits under the pinned id (visible in
                // the store), a late failure lands in the dead-letter
                // list inside sendWithRetry, and the release below runs
                // exactly once, from this continuation.
                //
                // Observation K5 (run-1520): "until the send settles"
                // has a hole — a send whose tracked promise NEVER
                // settles (a transport that hangs without ever closing)
                // held the lock forever and every later send to the
                // chat timed out at acquisition, permanently. The
                // abandon watchdog bounds that horizon: if the send
                // still has not settled LOCK_ABANDON_MULTIPLE lock
                // bounds after acquisition, the lock is released and
                // 'messages.lock-abandoned' fires. The send itself is
                // not cancelled — a settle after the abandon still
                // commits or dead-letters exactly as above, and its
                // release() call is a no-op by then — but a chat whose
                // transport died silently unwedges instead of staying
                // locked for the life of the process. Serialisation is
                // unaffected for any send that settles within the
                // abandon horizon, which is ten lock bounds wide.
                const abandonTimer = setTimeout(() => {
                    this.bus.emit('messages.lock-abandoned', { chatId: lockKey, heldMs: this.now() - lockAcquiredAt });
                    lock.release();
                }, this.lockAbandonMs);
                void tracked.catch(() => undefined).then(() => {
                    clearTimeout(abandonTimer);
                    lock.release();
                });
            }
        }
    }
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
    async sendStanza(node) {
        const trackedSend = this.port.sendNodeTracked;
        if (typeof trackedSend === 'function') {
            await trackedSend.call(this.port, node);
        }
        else {
            this.port.sendNode(node);
        }
    }
    async sendWithRetry(chatJid, content, opts) {
        let attempts = 0;
        for (;;) {
            attempts += 1;
            try {
                return await this.sendOnce(chatJid, content, opts, attempts);
            }
            catch (err) {
                const retryable = !isPermanent(err) && isTransient(err) && attempts < MAX_SEND_ATTEMPTS;
                if (retryable) {
                    await this.sleep(Math.min(SEND_BACKOFF_BASE_MS * 2 ** (attempts - 1), SEND_BACKOFF_CAP_MS));
                    continue;
                }
                this.recordDeadLetter(chatJid, content, err, attempts);
                throw err;
            }
        }
    }
    async sendOnce(chatJid, content, opts, _attempt) {
        const kind = (0, message_proto_js_1.contentKindOf)(content);
        const decision = (0, content_js_1.assertAddressable)(kind, chatJid, {
            ...(opts.alternateAddress !== undefined ? { alternateAddress: opts.alternateAddress } : {}),
            ...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
            identity: this.port.identity
        });
        const target = decision.address;
        const built = (0, content_js_1.buildOutgoing)(content, {
            ...(opts.messageSecret !== undefined ? { messageSecret: opts.messageSecret } : {}),
            ...(opts.viewOnce !== undefined ? { viewOnce: opts.viewOnce } : {}),
            ...(opts.aiLabel !== undefined ? { aiLabel: opts.aiLabel } : {}),
            ...(opts.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: opts.secureMetaServiceLabel } : {})
        });
        const id = opts.messageId ?? (0, exports.generateMessageId)();
        const isGroup = (0, identity_js_1.classifyAddress)(target) === 'group';
        let encType;
        let ciphertext;
        if (isGroup) {
            // The distribution must be delivered before the first
            // group ciphertext that needs it — and, on a retry, before
            // a re-encrypted one: ensureGroupDistribution consults the
            // delivery record, so members already supplied are skipped
            // and members that failed are retried instead of assumed.
            await this.ensureGroupDistribution(target, opts);
            ciphertext = await this.port.signal.encryptForGroup(target, built.protoBytes);
            encType = 'skmsg';
        }
        else {
            const peerId = (0, exports.peerIdFromJid)(target);
            try {
                const encrypted = await this.port.signal.encryptForPeer(peerId, built.protoBytes);
                encType = encrypted.kind;
                ciphertext = encrypted.body;
            }
            catch (err) {
                if (err instanceof errors_js_1.SignalError && opts.peerBundle !== undefined) {
                    await this.port.signal.processPeerBundle(peerId, opts.peerBundle);
                    const encrypted = await this.port.signal.encryptForPeer(peerId, built.protoBytes);
                    encType = encrypted.kind;
                    ciphertext = encrypted.body;
                }
                else if (err instanceof errors_js_1.SignalError) {
                    throw new errors_js_1.KernelError('messages/no-session', `no signal session exists for ${target} and no peer bundle was supplied`, { chatId: target, cause: err.code });
                }
                else {
                    throw err;
                }
            }
        }
        const stanzaContent = [{ tag: 'enc', attrs: { v: '2', type: encType }, content: ciphertext }];
        if (built.requiresBiz) {
            // The <biz> companion node (catalog 4.3): without it the server
            // accepts an interactive stanza but the recipient never renders it.
            stanzaContent.push({
                tag: 'biz',
                attrs: {
                    actual_actors: '2',
                    host_storage: '2',
                    privacy_mode_ts: `${Math.floor(this.now() / 1000)}`
                },
                content: []
            });
        }
        const stanza = {
            tag: 'message',
            attrs: { to: target, id, type: stanzaTypeFor(kind) },
            content: stanzaContent
        };
        // Bagian 6.5: the commit below happens only once the send itself
        // has succeeded. With a tracked send that is the moment the frame
        // is flushed; a rejection is a structured transient failure, so it
        // flows into sendWithRetry (and, once attempts are exhausted, the
        // dead-letter list) instead of being committed as sent. Ports
        // without a tracked send keep the synchronous handoff.
        await this.sendStanza(stanza);
        // Commit the outbound message to the store (and the outbound
        // dedup namespace) immediately after the successful send, before
        // waiting on anything else. The envelope rides along: a retry
        // receipt answers from this record, so the re-send must rebuild
        // the same wrapper — built.messageSecret is the secret actually
        // stamped (supplied, or generated for a biz-required kind), not
        // just the one the caller passed in.
        const stored = {
            id,
            chatId: target,
            from: this.port.creds()?.me?.id ?? '',
            fromMe: true,
            content,
            timestamp: this.now(),
            ...(built.messageSecret !== undefined ? { messageSecret: new Uint8Array(built.messageSecret) } : {}),
            ...(opts.viewOnce !== undefined ? { viewOnce: opts.viewOnce } : {}),
            ...(opts.aiLabel !== undefined ? { aiLabel: opts.aiLabel } : {}),
            ...(opts.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: opts.secureMetaServiceLabel } : {})
        };
        this.store.upsert(target, stored);
        this.dedup.set(`${target}|${stored.from}|out|${id}`, true);
        return stored;
    }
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
    async ensureGroupDistribution(groupId, opts) {
        const members = opts.groupMembers;
        if (!members || members.length === 0) {
            throw new errors_js_1.KernelError('messages/group-members-required', 'a group send requires groupMembers: the sender-key distribution is encrypted per recipient and is never broadcast in the clear', { chatId: groupId });
        }
        const { distributionMessage, keyId } = await this.port.signal.createGroupSession(groupId);
        let record = this.distributionDelivered.get(groupId);
        if (record && record.keyId !== keyId) {
            // The sender key rotated: the record belongs to a different
            // chain, so every member needs the new distribution.
            this.distributionDelivered.delete(groupId);
            record = undefined;
        }
        const selfJid = this.port.creds()?.me?.id;
        const selfId = selfJid !== undefined ? (0, exports.peerIdFromJid)(selfJid) : undefined;
        const delivered = record?.members ?? new Set();
        const pending = members.filter((member) => {
            const peerId = (0, exports.peerIdFromJid)(member);
            return peerId !== selfId && (record === undefined || !record.members.has(peerId));
        });
        for (const member of pending) {
            await this.sendDistributionToMember(groupId, member, distributionMessage, opts.groupPeerBundles);
            delivered.add((0, exports.peerIdFromJid)(member));
        }
        if (this.distributionDelivered.size >= MAX_DISTRIBUTION_GROUPS && !this.distributionDelivered.has(groupId)) {
            // Oldest-first eviction: the record is only an optimisation,
            // re-distributing is always safe.
            const oldest = this.distributionDelivered.keys().next().value;
            if (oldest !== undefined) {
                this.distributionDelivered.delete(oldest);
            }
        }
        this.distributionDelivered.set(groupId, { keyId, members: delivered });
    }
    /**
     * Encrypt one distribution for one member and send it, with its own
     * bounded retry budget. The send is tracked when the port offers
     * it (HB-526 addendum): a rejected tracked send is a transient
     * failure inside this budget, and the member is only marked
     * delivered by the caller once this resolves — a frame that never
     * left must never become a delivery record.
     */
    async sendDistributionToMember(groupId, member, distributionMessage, bundles) {
        const peerId = (0, exports.peerIdFromJid)(member);
        const protoBytes = (0, message_proto_js_1.buildSenderKeyDistributionProto)(groupId, distributionMessage);
        let attempts = 0;
        for (;;) {
            attempts += 1;
            try {
                let encrypted;
                try {
                    encrypted = await this.port.signal.encryptForPeer(peerId, protoBytes);
                }
                catch (err) {
                    if (err instanceof errors_js_1.SignalError) {
                        const bundle = bundles?.[peerId];
                        if (bundle !== undefined) {
                            await this.port.signal.processPeerBundle(peerId, bundle);
                            encrypted = await this.port.signal.encryptForPeer(peerId, protoBytes);
                        }
                        else {
                            throw new errors_js_1.KernelError('messages/no-session', `no signal session exists for group member ${member} and no bundle was supplied`, { chatId: groupId, cause: err.code });
                        }
                    }
                    else {
                        throw err;
                    }
                }
                await this.sendStanza({
                    tag: 'message',
                    attrs: { to: member, id: (0, exports.generateMessageId)(), type: 'text' },
                    content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
                });
                return;
            }
            catch (err) {
                const retryable = isTransient(err) && attempts < MAX_DISTRIBUTION_ATTEMPTS;
                if (retryable) {
                    await this.sleep(100 * 2 ** (attempts - 1));
                    continue;
                }
                throw err;
            }
        }
    }
    // ---- receive --------------------------------------------------------------
    /**
     * The receive-queue key for a stanza: the SENDER's peer id, never
     * the chat. A sender-key distribution arrives in the sender's 1:1
     * chat while the group ciphertext it unlocks arrives in the group
     * chat — only the shared sender key serialises the two (HB-540).
     * Stanzas whose sender cannot be determined share the empty key;
     * handleIncoming rejects them with a structured event either way.
     */
    receiveKeyOf(node) {
        const from = typeof node.attrs?.['from'] === 'string' ? node.attrs['from'] : '';
        if (from.length === 0) {
            return '';
        }
        let sender = from;
        if ((0, identity_js_1.classifyAddress)(from) === 'group') {
            const participant = typeof node.attrs?.['participant'] === 'string' ? node.attrs['participant'] : '';
            if (participant.length === 0) {
                return '';
            }
            sender = participant;
        }
        // Canonicalise through the identity map when the sender's other
        // address form is already linked, so a distribution arriving
        // under one form serialises with group traffic under the other.
        let canonical = sender;
        try {
            canonical = this.port.identity.pnFor(sender) ?? sender;
        }
        catch {
            canonical = sender;
        }
        return (0, exports.peerIdFromJid)(canonical);
    }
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
    enqueueReceive(node) {
        const key = this.receiveKeyOf(node);
        let entry = this.receiveQueues.get(key);
        if (entry === undefined) {
            if (this.receiveQueues.size >= MAX_RECEIVE_QUEUES) {
                entry = this.overflowReceive ??= { tail: Promise.resolve(), pending: 0 };
            }
            else {
                entry = { tail: Promise.resolve(), pending: 0 };
                this.receiveQueues.set(key, entry);
            }
        }
        const current = entry;
        const isOverflow = current === this.overflowReceive;
        current.pending += 1;
        const previous = current.tail;
        let releaseInner;
        const mine = new Promise((resolve) => {
            releaseInner = resolve;
        });
        current.tail = previous.then(() => mine);
        const startedAt = this.now();
        void (async () => {
            let timer;
            try {
                await Promise.race([
                    previous,
                    new Promise((resolve) => {
                        timer = setTimeout(() => {
                            this.bus.emit('messages.lock-watchdog', { chatId: key, waitedMs: this.now() - startedAt });
                            resolve();
                        }, this.lockTimeoutMs);
                    })
                ]);
            }
            finally {
                if (timer !== undefined) {
                    clearTimeout(timer);
                }
            }
            try {
                if (!this.disposed) {
                    await this.handleIncoming(node);
                }
            }
            catch {
                // handleIncoming routes every expected failure to an event;
                // this catch is the last line against an orphaned rejection.
            }
            finally {
                releaseInner?.();
                current.pending -= 1;
                if (!isOverflow && current.pending <= 0 && this.receiveQueues.get(key) === current) {
                    this.receiveQueues.delete(key);
                }
            }
        })();
    }
    async handleIncoming(node) {
        const chatId = typeof node.attrs?.['from'] === 'string' ? node.attrs['from'] : '';
        const id = typeof node.attrs?.['id'] === 'string' ? node.attrs['id'] : '';
        if (chatId.length === 0 || id.length === 0) {
            this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/missing-address' });
            return;
        }
        const isGroup = (0, identity_js_1.classifyAddress)(chatId) === 'group';
        const participant = typeof node.attrs?.['participant'] === 'string' ? node.attrs['participant'] : undefined;
        const sender = isGroup ? (participant ?? '') : chatId;
        if (sender.length === 0) {
            this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/missing-participant' });
            return;
        }
        const children = Array.isArray(node.content) ? node.content : [];
        // Wire children are typed as nodes, but a malformed stanza can
        // carry null / non-object entries; reading `.tag` off one throws
        // a raw TypeError and the stanza then dies silently in the
        // handler's catch. Filter to real nodes first, so a malformed
        // child yields the structured 'messages/no-enc-node' event.
        const isNodeChild = (child) => child !== null && typeof child === 'object';
        // Bot msmsg payloads (D-1457-A) ride beside the signal ciphertext:
        // either as their own `msmsg` child or as an `enc` child typed
        // 'msmsg'. They are NOT signal ciphertext, so they are peeled off
        // before the enc lookup and decrypted on their own key schedule;
        // the ordinary enc flow below is untouched when one is present.
        const botNode = children.find((child) => isNodeChild(child) && child.tag === 'msmsg') ??
            children.find((child) => isNodeChild(child) && child.tag === 'enc' && child.attrs?.['type'] === 'msmsg');
        const encNode = children.find((child) => isNodeChild(child) && child.tag === 'enc' && child !== botNode);
        if (encNode === undefined || !(encNode.content instanceof Uint8Array)) {
            // Bot-only stanza (HB-580): the msmsg payload IS the
            // message, so it goes through the same locked order as any
            // other stanza (Bagian 3) — decrypt, dedup, commit,
            // receipt, announce — instead of being announced on
            // arrival with no dedup, no commit and no receipt, which
            // made the server redeliver it forever and re-announced
            // the payload on every redelivery. The payload is
            // decrypted FIRST: a payload that fails to decrypt is an
            // uncommitted message and gets no receipt, exactly like a
            // signal decrypt failure.
            if (botNode !== undefined && botNode.content instanceof Uint8Array) {
                const botOutcome = this.decryptBotMsmsg(botNode, chatId, id, sender);
                if (botOutcome === 'failed') {
                    return;
                }
                if (botOutcome !== undefined) {
                    const canonicalSender = this.port.identity.pnFor(sender) ?? sender;
                    const dedupKeys = this.dedupKeysFor(chatId, sender, canonicalSender, id);
                    if (dedupKeys.some((key) => this.dedup.has(key))) {
                        // Already committed once: no re-announce, but a
                        // receipt that never left is still owed (HB-561).
                        if (!dedupKeys.some((key) => this.receipted.has(key))) {
                            this.sendReceipt(chatId, id, sender, isGroup, dedupKeys);
                        }
                        return;
                    }
                    // A bot-only stanza carries no store content, so the
                    // dedup record is its commit point (Bagian 3 step 4);
                    // only after it may the receipt leave and the payload
                    // be announced.
                    for (const key of dedupKeys) {
                        this.dedup.set(key, true);
                    }
                    this.sendReceipt(chatId, id, sender, isGroup, dedupKeys);
                    this.announceBotMsmsg(botOutcome, chatId, id, sender);
                    return;
                }
            }
            this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/no-enc-node' });
            return;
        }
        // Canonicalise the sender BEFORE any decryption (HB-549):
        // sessions and sender keys are keyed by peer id, and a peer
        // whose two address forms are already linked must decrypt
        // under ONE canonical id — decrypting under the raw form the
        // stanza happened to arrive in looks up a session that was
        // established under the other form and fails. Only mappings
        // known before this stanza are used; the participant_alt link
        // below still runs after decryption, in spec order.
        const canonicalSenderJid = this.canonicalJid(sender);
        const senderPeerId = (0, exports.peerIdFromJid)(canonicalSenderJid);
        // Dedup BEFORE decrypt (HB-621 + HB-627): a redelivery of an
        // already-committed message can never survive a second
        // decrypt — the first decrypt consumed the one-time pre-key
        // (1:1 pkmsg), the ratchet message key (1:1 msg), or the
        // sender-key iteration (group) — so decrypting first makes
        // every legitimate redelivery a decrypt failure that strikes
        // the failure counter and, at the threshold, resets a healthy
        // session. When the id is already committed under any linked
        // address form, skip decryption entirely: the delivery
        // receipt is re-sent (the server redelivers precisely because
        // it never saw one), nothing is counted, nothing is
        // reprocessed. Genuinely new messages fall through to the
        // locked decrypt -> commit -> receipt order below unchanged.
        const earlyCanonicalSender = this.port.identity.pnFor(sender) ?? sender;
        const earlyDedupKeys = this.dedupKeysFor(chatId, sender, earlyCanonicalSender, id);
        if (earlyDedupKeys.some((key) => this.dedup.has(key))) {
            this.sendReceipt(chatId, id, sender, isGroup, earlyDedupKeys);
            return;
        }
        const encType = typeof encNode.attrs?.['type'] === 'string' ? encNode.attrs['type'] : 'msg';
        // A sender-key distribution in the clear: the chain key inside
        // would be visible to anyone routing the stanza, including the
        // server. Refuse it outright — distributions only arrive
        // encrypted inside an authenticated 1:1 session (decrypted
        // below), never as a plaintext group stanza. Real group
        // ciphertext does not parse as a distribution shape, so the
        // check cannot misroute it.
        let parsed;
        if (isGroup && encType === 'skmsg') {
            try {
                const candidate = (0, message_proto_js_1.parseMessageProto)(encNode.content);
                if ('senderKeyDistribution' in candidate.content) {
                    this.bus.emit('messages.decrypt-failure', { chatId, id, code: 'messages/plaintext-distribution-rejected' });
                    return;
                }
            }
            catch {
                // Not a distribution stanza: fall through to decryption.
            }
        }
        if (parsed === undefined) {
            let plaintext;
            try {
                plaintext = isGroup
                    ? await this.port.signal.decryptFromGroup(chatId, senderPeerId, encNode.content)
                    : await this.port.signal.decryptFromPeer(senderPeerId, encType, encNode.content);
            }
            catch (err) {
                await this.noteDecryptFailure(chatId, id, canonicalSenderJid, errorCodeOf(err));
                return;
            }
            try {
                parsed = (0, message_proto_js_1.parseMessageProto)(plaintext);
            }
            catch (err) {
                await this.noteDecryptFailure(chatId, id, canonicalSenderJid, errorCodeOf(err));
                return;
            }
            // A successful decrypt breaks the consecutive-failure run
            // for this (chat, peer) channel (O-1470-A, HB-630).
            this.decryptFailures.delete(this.failureKeyOf(chatId, canonicalSenderJid));
        }
        // Identity normalisation (Bagian 3 step 2): when the stanza carries
        // both address forms of the sender, link them so later dedup and
        // addressing see one canonical peer.
        const alternate = typeof node.attrs?.['participant_alt'] === 'string' ? node.attrs['participant_alt'] : undefined;
        if (alternate !== undefined) {
            try {
                if ((0, identity_js_1.classifyAddress)(sender) === 'user-pn' && (0, identity_js_1.classifyAddress)(alternate) === 'user-lid') {
                    this.port.identity.link(sender, alternate);
                    this.serviceBus().emit('lid-mapping.update', { mappings: [{ lid: alternate, pn: sender }] });
                }
                else if ((0, identity_js_1.classifyAddress)(sender) === 'user-lid' && (0, identity_js_1.classifyAddress)(alternate) === 'user-pn') {
                    this.port.identity.link(alternate, sender);
                    this.serviceBus().emit('lid-mapping.update', { mappings: [{ lid: sender, pn: alternate }] });
                }
            }
            catch {
                // A malformed pairing hint never blocks the message itself.
            }
        }
        const canonicalSender = this.port.identity.pnFor(sender) ?? sender;
        // Dedup is checked under every address form of the sender the
        // identity map NOW links (MS-002 / HB-549 facet): a first
        // delivery that arrived before the PN/LID link was known was
        // recorded under the raw form, so checking only the canonical
        // key would let a cross-form redelivery process twice.
        const dedupKeys = this.dedupKeysFor(chatId, sender, canonicalSender, id);
        if (dedupKeys.some((key) => this.dedup.has(key))) {
            // Already committed once: no reprocessing. But a committed
            // message whose receipt failed to leave is owed that
            // receipt (HB-561): the redelivery that dedup just caught
            // is the retry opportunity, so re-send the receipt before
            // returning instead of acknowledging nothing, forever.
            if (!dedupKeys.some((key) => this.receipted.has(key))) {
                this.sendReceipt(chatId, id, sender, isGroup, dedupKeys);
            }
            return;
        }
        // A sender-key distribution is processed as part of handling, before
        // the commit point, so a following group message can decrypt. Only
        // distributions decrypted from the sender's authenticated 1:1
        // session reach this point — a distribution in the clear was
        // rejected above and never passed to the provider — so `sender`
        // here is the authenticated 1:1 peer, never an unverified
        // participant attribute.
        if ('senderKeyDistribution' in parsed.content) {
            const distribution = parsed.content
                .senderKeyDistribution;
            try {
                // The group is named inside the distribution itself: the
                // stanza arrived as a 1:1 message, so `chatId` here is
                // the sender's chat, not the group.
                await this.port.signal.processGroupDistribution(distribution.groupId, senderPeerId, distribution.distribution);
            }
            catch (err) {
                this.bus.emit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(err) });
                return;
            }
        }
        const stored = {
            id,
            chatId,
            from: sender,
            fromMe: false,
            content: parsed.content,
            timestamp: this.now(),
            // The envelope is part of the message: a retry receipt
            // answers from this record, and the re-send must rebuild
            // the same view-once wrapper / secret / label the peer
            // originally sent (HB-533 addendum). The secret is copied
            // — parsed bytes alias the decrypted buffer.
            ...(parsed.messageSecret !== undefined ? { messageSecret: new Uint8Array(parsed.messageSecret) } : {}),
            ...(parsed.viewOnce !== undefined ? { viewOnce: parsed.viewOnce } : {}),
            ...(parsed.aiLabel !== undefined ? { aiLabel: parsed.aiLabel } : {})
        };
        this.store.upsert(chatId, stored);
        for (const key of dedupKeys) {
            this.dedup.set(key, true);
        }
        // Receipt strictly after commit (Bagian 3 step 5). Success is
        // recorded against the dedup keys (HB-561): a failure leaves
        // them unmarked, so a redelivery re-sends the receipt from
        // the dedup branch above.
        this.sendReceipt(chatId, id, sender, isGroup, dedupKeys);
        this.bus.emit('messages.upsert', { message: stored });
        // A bot msmsg payload riding beside the ciphertext (HB-580)
        // is decrypted and announced only now — after dedup, commit
        // and receipt — so a redelivery that dedup catches never
        // announces the payload a second time, and the announcement
        // never precedes the commit (Bagian 3 step 6).
        if (botNode !== undefined && botNode.content instanceof Uint8Array) {
            const botOutcome = this.decryptBotMsmsg(botNode, chatId, id, sender);
            if (botOutcome !== undefined && botOutcome !== 'failed') {
                this.announceBotMsmsg(botOutcome, chatId, id, sender);
            }
        }
        // Reaction and delete-for-everyone arrive as ordinary protocol
        // messages whose parsed content carries the target key; surface
        // them on their dedicated events as well, after the commit.
        if ('reaction' in parsed.content) {
            const reaction = parsed.content.reaction;
            this.serviceBus().emit('messages.reaction', { reactions: [{ key: reaction.key, text: reaction.text }] });
        }
        if ('delete' in parsed.content) {
            const deletion = parsed.content.delete;
            this.serviceBus().emit('messages.delete', { keys: [deletion.key] });
        }
        this.processEncryptedEdit(parsed, stored, sender);
        if (this.onContent !== undefined) {
            try {
                this.onContent({ message: stored, parsed });
            }
            catch {
                // Hook failures are isolated from the pipeline by design.
            }
        }
    }
    /**
     * View-once-unavailable notices (D-1505-A): a `<notification>` of
     * the recorded fanout type reports that a view-once message is no
     * longer available on the phone. The notice is surfaced as
     * 'messages.view-once-unavailable' with whatever key material the
     * stanza actually carries — every attribute is shape-guarded and
     * nothing is fabricated for a stanza that lacks it. Only when the
     * host opted in (`viewOnceResend`) does the service also ask the
     * phone to send the message again, using the tree's recorded
     * retry-receipt shape; a failed ask is reported on
     * 'messages.receipt-failed', never thrown into the stanza route.
     */
    handleViewOnceUnavailableNotice(node) {
        if (node.attrs?.['type'] !== 'view_once_unavailable_fanout') {
            return;
        }
        const chatId = typeof node.attrs?.['from'] === 'string' ? node.attrs['from'] : '';
        const id = typeof node.attrs?.['id'] === 'string' ? node.attrs['id'] : '';
        if (chatId.length === 0 || id.length === 0) {
            return;
        }
        const participant = typeof node.attrs?.['participant'] === 'string' ? node.attrs['participant'] : undefined;
        const key = { chatId, id };
        if (participant !== undefined && participant.length > 0) {
            key.participant = participant;
        }
        const payload = { key };
        const rawTimestamp = typeof node.attrs?.['t'] === 'string' ? Number(node.attrs['t']) : Number.NaN;
        if (Number.isFinite(rawTimestamp) && rawTimestamp > 0) {
            payload.timestamp = Math.trunc(rawTimestamp);
        }
        const pushName = typeof node.attrs?.['pushName'] === 'string' ? node.attrs['pushName'] : undefined;
        if (pushName !== undefined && pushName.length > 0) {
            payload.pushName = pushName;
        }
        this.bus.emit('messages.view-once-unavailable', payload);
        if (!this.viewOnceResend) {
            return;
        }
        try {
            this.port.sendNode({
                tag: 'receipt',
                attrs: { id, to: chatId, type: 'retry', ...(key.participant !== undefined ? { participant: key.participant } : {}) }
            });
        }
        catch (err) {
            this.bus.emit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) });
        }
    }
    /** The decrypt-failure counter key for one channel: chat + canonical sender (HB-630). */
    failureKeyOf(chatId, canonicalSenderJid) {
        return `${chatId}\n${canonicalSenderJid}`;
    }
    /** The canonical (phone-number) form of a JID when the identity map already links its other form; the JID itself otherwise. */
    canonicalJid(jid) {
        try {
            return this.port.identity.pnFor(jid) ?? jid;
        }
        catch {
            return jid;
        }
    }
    buildReceiptNode(chatId, id, sender, isGroup) {
        const attrs = { id, to: chatId };
        if (isGroup) {
            attrs['participant'] = sender;
        }
        return { tag: 'receipt', attrs };
    }
    /**
     * Every dedup key form of one incoming message (Bagian 5 +
     * MS-002): the canonical sender form, the raw form the stanza
     * arrived in, and the other address form whenever the identity
     * map links one. A first delivery recorded before the PN/LID
     * link was known sits under the raw form; a later redelivery
     * under the other form canonicalises differently, so dedup must
     * consult — and commit — all of the forms, or the same message
     * is processed twice. For a 1:1 chat the chat itself is the
     * sender in both forms, so the chat component varies with the
     * sender form; for a group the chat is fixed and only the
     * participant component varies.
     */
    dedupKeysFor(chatId, sender, canonicalSender, id) {
        const forms = new Set([canonicalSender, sender]);
        try {
            const lid = this.port.identity.lidFor(canonicalSender);
            if (lid !== undefined) {
                forms.add(lid);
            }
        }
        catch {
            // A malformed form never blocks dedup on the known forms.
        }
        try {
            const pn = this.port.identity.pnFor(sender);
            if (pn !== undefined) {
                forms.add(pn);
            }
        }
        catch {
            // Same as above.
        }
        if (chatId === sender || chatId === canonicalSender) {
            return [...forms].map((form) => `${form}|${form}|in|${id}`);
        }
        return [...forms].map((form) => `${chatId}|${form}|in|${id}`);
    }
    /**
     * Send the delivery receipt for a committed message and record
     * the success against every dedup key form (HB-561): a failure
     * leaves the keys unmarked, so a redelivery re-sends the receipt
     * from the dedup branch instead of acknowledging nothing.
     */
    sendReceipt(chatId, id, sender, isGroup, dedupKeys) {
        try {
            this.port.sendNode(this.buildReceiptNode(chatId, id, sender, isGroup));
            for (const key of dedupKeys) {
                this.receipted.set(key, true);
            }
        }
        catch (err) {
            this.bus.emit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) });
        }
    }
    /**
     * Encrypted message-edit wiring (D-1475-A): when the decoded
     * message carries a secret-encrypted edit add-on in the object
     * shape message-edit.ts records, decrypt it with the ORIGINAL
     * message's secret (from its store record) and surface the
     * decrypted replacement as a 'messages.update' — the treatment
     * the report prescribes, equivalent to a plaintext edit.
     * Failures surface on 'messages.decrypt-failure' with the
     * module's structured code and never break the pipeline.
     *
     * PARTIAL by design: this tree's proto parser records no field
     * for the add-on, so no stanza the current parser accepts can
     * carry one in its content — the hook recognises the recorded
     * object shape the moment a parser revision (or a host-side
     * decoder feeding this service) surfaces it. Inventing the
     * missing wire field here would violate the no-invented-wire
     * rule, so the wire half stays outstanding, recorded in the
     * batch report.
     */
    processEncryptedEdit(parsed, stored, editor) {
        const fromContent = (0, message_edit_js_1.isEncryptedMessageEdit)(parsed.content);
        if (!fromContent && !(0, message_edit_js_1.isEncryptedMessageEdit)(parsed)) {
            return;
        }
        const candidate = fromContent ? parsed.content : parsed;
        const record = candidate;
        const wrapped = record['secretEncryptedMessage'];
        const node = typeof wrapped === 'object' && wrapped !== null ? wrapped : record;
        const keyRecord = node['targetMessageKey'];
        const originalMsgId = typeof keyRecord === 'object' && keyRecord !== null ? keyRecord['id'] : undefined;
        const original = typeof originalMsgId === 'string' && originalMsgId.length > 0 ? this.store.get(stored.chatId, originalMsgId) : undefined;
        try {
            const decrypted = (0, message_edit_js_1.decryptMessageEdit)({
                message: candidate,
                // An original with no recorded secret cannot decrypt the
                // add-on: the empty secret makes the module answer with
                // its structured secret-invalid code instead of guessing.
                messageSecret: original?.messageSecret ?? new Uint8Array(0),
                senderJid: original?.from ?? stored.from,
                editorJid: editor
            });
            this.serviceBus().emit('messages.update', {
                updates: [{ key: { chatId: stored.chatId, id: decrypted.originalMsgId }, message: decrypted.message.content }]
            });
        }
        catch (err) {
            this.bus.emit('messages.decrypt-failure', { chatId: stored.chatId, id: stored.id, code: errorCodeOf(err) });
        }
    }
    /**
     * Decrypt one bot msmsg payload (D-1457-A) WITHOUT announcing it:
     * the announcement is a separate step (announceBotMsmsg) so the
     * caller can hold it until after dedup, commit and receipt
     * (HB-580, Bagian 3). Returns undefined when the host supplied no
     * secret for this stanza — the payload is then not this
     * service's to open and the stanza flows on untouched — and
     * 'failed' when decryption was attempted and failed, which is
     * reported on 'messages.decrypt-failure' with the structured
     * 'meta-ai/...' code: the payload was addressed to this path,
     * not to the signal pipeline. The candidate message ids are the
     * id forms the stanza itself names, plus the stanza id; the
     * candidate targets are the account's own ids (its phone-number
     * form and, when the identity map links one, its LID form).
     */
    decryptBotMsmsg(node, chatId, id, sender) {
        if (this.botMessageSecret === undefined || !(node.content instanceof Uint8Array)) {
            return undefined;
        }
        let secret;
        try {
            secret = this.botMessageSecret({ chatId, id, sender });
        }
        catch {
            secret = undefined;
        }
        if (secret === undefined) {
            return undefined;
        }
        const attr = (name) => {
            const value = node.attrs?.[name];
            return typeof value === 'string' && value.length > 0 ? value : undefined;
        };
        const messageIdCandidates = [attr('botEditTargetId'), attr('stanzaId'), attr('metaTargetId'), id].filter((candidate) => candidate !== undefined);
        const targetJidCandidates = [];
        try {
            const me = this.port.creds()?.me?.id;
            if (typeof me === 'string' && me.length > 0) {
                targetJidCandidates.push(me);
                const lid = this.port.identity.lidFor(me);
                if (lid !== undefined && lid !== me) {
                    targetJidCandidates.push(lid);
                }
            }
        }
        catch {
            // No usable own-id candidates: decryption still proceeds
            // with the bare (id-only) combinations.
        }
        try {
            return (0, meta_ai_js_1.parseMsmsgBotMessage)({
                encrypted: node.content,
                secret,
                messageIdCandidates,
                targetJidCandidates
            });
        }
        catch (err) {
            this.bus.emit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(err) });
            return 'failed';
        }
    }
    /** Announce a decrypted bot msmsg payload as the 'messages.meta-ai' service event (D-1457-A). */
    announceBotMsmsg(outcome, chatId, id, sender) {
        this.serviceBus().emit('messages.meta-ai', {
            payload: {
                chatId,
                id,
                from: sender,
                text: outcome.text,
                response: outcome.response,
                ...(outcome.messageId !== undefined ? { messageId: outcome.messageId } : {})
            }
        });
    }
    /**
     * One decrypt failure (O-1470-A): the failure event fires and the
     * peer's consecutive-failure counter advances; at the threshold
     * the escalation event fires (and keeps firing on later failures
     * of the same run, as before). Facet (a) — answering the failure
     * run with a retry receipt — was deferred in the 3.0.1 batch: the
     * pinned pipeline tests required a decrypt failure to produce no
     * receipt of any kind, and the provider contract then had no
     * session-rebuild primitive. The owner reversed that call on
     * 2026-11-29 and authorised changing the pinned test and spec
     * Bagian 3, and the contract now exposes resetPeer — so at the
     * threshold crossing of a 1:1 run the service recovers in place
     * (recoverPeerSession): bundle first, reset second, retry receipt
     * last. Recovery re-arms at every multiple of the threshold
     * (HB-609 addendum 1): a run whose first recovery attempt could
     * not complete — above all a bundle that could not be built —
     * gets a fresh attempt at the next multiple instead of wedging
     * the conversation for good.
     * Below the threshold nothing is sent, exactly as the pinned
     * tests demand, and failures that never enter this counter (a
     * bot-only stanza, a missing enc node, a rejected plaintext
     * distribution) still produce no receipt of any kind. The retry
     * receipt is not a delivery receipt: it acknowledges nothing —
     * the message was never committed — it only asks the peer to
     * re-send that one message under the rebuilt session. Group runs
     * stop at the escalation: resetPeer preserves group sender-key
     * state by contract, so it cannot rebuild what a group failure
     * lost, and dropping the sender's healthy 1:1 session over a
     * sender-key failure would destroy unrelated state.
     *
     * Awaited by the receive path: the per-sender queue serialises
     * this peer's stanzas, so no later stanza from the peer is
     * decrypted against a half-reset session.
     */
    async noteDecryptFailure(chatId, id, canonicalSenderJid, code) {
        this.bus.emit('messages.decrypt-failure', { chatId, id, code });
        // The counter is keyed per (chat, sender) channel (HB-630):
        // the 1:1 ratchet session and a group sender-key chain are
        // independent sessions, so a group failure run must neither
        // consume the 1:1 recovery arming nor trigger a premature 1:1
        // reset — keying by sender alone mixed the two channels into
        // one count and did both.
        const failureKey = this.failureKeyOf(chatId, canonicalSenderJid);
        const failures = (this.decryptFailures.get(failureKey) ?? 0) + 1;
        this.decryptFailures.set(failureKey, failures);
        if (failures < DECRYPT_FAILURE_ESCALATION_THRESHOLD) {
            return;
        }
        this.bus.emit('messages.decrypt-failure-escalation', {
            chatId,
            peerId: (0, exports.peerIdFromJid)(canonicalSenderJid),
            failures,
            code
        });
        if (failures % DECRYPT_FAILURE_ESCALATION_THRESHOLD === 0 && (0, identity_js_1.classifyAddress)(chatId) !== 'group') {
            await this.recoverPeerSession(chatId, id, canonicalSenderJid, failures);
        }
    }
    /**
     * Threshold recovery for one 1:1 peer (O-1470-A facet a): build
     * the recovery bundle FIRST, drop the stale session and identity
     * pin via resetPeer SECOND, and publish the retry receipt for the
     * crossing message LAST. The receipt carries the fresh session
     * material (HB-609): a `<retry>` child, our `<registration>` id,
     * and a `<keys>` bundle built from our own current pre-key
     * bundle — so a conforming peer builds a NEW session from that
     * material and re-sends as a pre-key message. A BARE receipt
     * could never do that: with no bundle and no registration
     * mismatch, the peer re-sends under its existing session
     * (msg-type), and the only session that could decrypt that is
     * the one resetPeer just deleted.
     *
     * The bundle-first order is the HB-609 addendum 1 fix: the bundle
     * is built from OUR OWN key material and does not depend on the
     * peer session, so building it before the reset costs nothing —
     * and if it cannot be built (our own signed pre-key is corrupt,
     * say — exactly the state in which recovery matters most), the
     * reset must NOT happen: the surviving session is the only one
     * that can still decrypt the peer's re-sends, and destroying it
     * in exchange for a bare receipt wedged the conversation
     * permanently. A bundle failure therefore aborts the attempt —
     * no reset, no receipt — and surfaces on
     * 'messages.session-reset-failed' with code
     * 'messages/recovery-bundle-unavailable', never as a throw out
     * of the receive path. If the reset itself fails, no receipt is
     * sent either — asking for a redelivery we cannot yet accept
     * would only burn the peer's re-send — and the failure surfaces
     * on the same event. Either way the attempt is not the last
     * chance: noteDecryptFailure re-arms recovery at every multiple
     * of the threshold, so a later failure in the same run retries
     * the whole sequence. A retry receipt whose send itself fails
     * surfaces on 'messages.receipt-failed', like every other
     * receipt send.
     */
    async recoverPeerSession(chatId, id, canonicalSenderJid, failures) {
        const peerId = (0, exports.peerIdFromJid)(canonicalSenderJid);
        const content = await this.buildRecoveryReceiptContent(id, failures);
        if (content === undefined) {
            this.bus.emit('messages.session-reset-failed', { chatId, peerId, code: 'messages/recovery-bundle-unavailable' });
            return;
        }
        try {
            await this.port.signal.resetPeer(peerId);
        }
        catch (err) {
            this.bus.emit('messages.session-reset-failed', { chatId, peerId, code: errorCodeOf(err) });
            return;
        }
        try {
            this.port.sendNode({
                tag: 'receipt',
                attrs: { id, to: chatId, type: 'retry' },
                content
            });
        }
        catch (err) {
            this.bus.emit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) });
        }
    }
    /**
     * Build the session material a recovery retry receipt carries
     * (HB-609): our registration id, one fresh one-time pre-key, our
     * signed pre-key and our identity key, in the recorded retry
     * receipt shape — a `<retry>` child (count = the failure count
     * that triggered recovery), a `<registration>` child holding the
     * registration id as 4 big-endian bytes, and a `<keys>` child
     * with `type` / `identity` / `prekey` / `skey` elements (key ids
     * as 3 big-endian bytes, public keys in their raw 32-byte form).
     * A `<device-identity>` element is stamped only when the creds
     * carry the account's opaque device-identity blob
     * (accountDetails); this service has no other source for it.
     * Every value is shape-guarded before it is stamped; any failure
     * or malformed value answers undefined and the caller aborts the
     * recovery attempt without touching the session (HB-609
     * addendum 1) — this never throws.
     */
    async buildRecoveryReceiptContent(id, failures) {
        try {
            const bundle = await this.port.signal.ownPreKeyBundle({ oneTimeCount: 1 });
            const identity = await this.port.signal.identityKeyPair();
            const registrationId = await this.port.signal.registrationId();
            if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 0xff_ff_ff_ff) {
                return undefined;
            }
            const identityRaw = rawKeyBytes(identity?.publicKey);
            const signed = bundle?.signedPreKey;
            const signedRaw = rawKeyBytes(signed?.keyPair?.publicKey);
            const signature = signed?.signature;
            const oneTime = Array.isArray(bundle?.preKeys) ? bundle.preKeys[0] : undefined;
            const oneTimeRaw = rawKeyBytes(oneTime?.keyPair?.publicKey);
            if (identityRaw === undefined ||
                signed === undefined ||
                !isKeyId(signed.keyId) ||
                signedRaw === undefined ||
                !(signature instanceof Uint8Array) ||
                signature.byteLength !== 64 ||
                oneTime === undefined ||
                !isKeyId(oneTime.keyId) ||
                oneTimeRaw === undefined) {
                return undefined;
            }
            const keysChildren = [
                { tag: 'type', attrs: {}, content: new Uint8Array([5]) },
                { tag: 'identity', attrs: {}, content: identityRaw },
                {
                    tag: 'prekey',
                    attrs: {},
                    content: [
                        { tag: 'id', attrs: {}, content: uintBytesBE(oneTime.keyId, 3) },
                        { tag: 'value', attrs: {}, content: oneTimeRaw }
                    ]
                },
                {
                    tag: 'skey',
                    attrs: {},
                    content: [
                        { tag: 'id', attrs: {}, content: uintBytesBE(signed.keyId, 3) },
                        { tag: 'value', attrs: {}, content: signedRaw },
                        { tag: 'signature', attrs: {}, content: new Uint8Array(signature) }
                    ]
                }
            ];
            const accountDetails = this.port.creds()?.accountDetails;
            if (accountDetails instanceof Uint8Array && accountDetails.byteLength > 0) {
                keysChildren.push({ tag: 'device-identity', attrs: {}, content: new Uint8Array(accountDetails) });
            }
            return [
                {
                    tag: 'retry',
                    attrs: { count: `${failures}`, id, t: `${Math.floor(this.now() / 1000)}`, v: '1' }
                },
                { tag: 'registration', attrs: {}, content: uintBytesBE(registrationId, 4) },
                { tag: 'keys', attrs: {}, content: keysChildren }
            ];
        }
        catch {
            return undefined;
        }
    }
    // ---- retry receipts -----------------------------------------------------------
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
     *
     * A 1:1 receipt may also carry the peer's fresh session bundle
     * (`<registration>` + `<keys>` children, the shape the recovery
     * receipt of HB-609 stamps in the opposite direction): the bundle
     * is injected via processPeerBundle before the re-send, so the
     * re-send leaves as a pre-key message under the fresh session
     * (HB-614). A receipt of type 'mediaretry' is not answered here
     * at all — it is surfaced as 'messages.media-update' (HB-623).
     */
    /** The shared service bus viewed with the service event map (see start()). */
    serviceBus() {
        return this.bus;
    }
    /**
     * Surface a non-retry receipt stanza as 'message-receipt.update'.
     * Only the attributes this layer already reads on receipts are
     * carried (id, chat, type, participant); a stanza without an id or
     * an addressable chat is not an event.
     */
    emitReceiptUpdate(node) {
        const attr = (name) => {
            const value = node.attrs?.[name];
            return typeof value === 'string' && value.length > 0 ? value : undefined;
        };
        const messageId = attr('id');
        const chatId = attr('from') ?? attr('to');
        if (messageId === undefined || chatId === undefined) {
            return;
        }
        const receipt = { chatId, messageId };
        const type = attr('type');
        if (type !== undefined) {
            receipt['type'] = type;
        }
        const participant = attr('participant');
        if (participant !== undefined) {
            receipt['participant'] = participant;
        }
        this.serviceBus().emit('message-receipt.update', { receipts: [receipt] });
    }
    /**
     * Surface a `mediaretry` receipt as 'messages.media-update'
     * (HB-623): the peer could not decrypt our media and the server
     * is asking for a re-upload. The declared event was never
     * emitted — the receipt fell through to the generic
     * 'message-receipt.update' and the `<rmr>` child was never read,
     * so the host got no actionable signal. The parsed update
     * carries the message id, the chat, the participant when
     * present, and the `<rmr>` child's string attributes plus its
     * raw content bytes when present, all shape-guarded. No
     * re-upload API is built here: re-uploading is a later design
     * decision; this only restores the observable signal.
     */
    emitMediaRetryUpdate(node) {
        const attr = (name) => {
            const value = node.attrs?.[name];
            return typeof value === 'string' && value.length > 0 ? value : undefined;
        };
        const messageId = attr('id');
        const chatId = attr('from') ?? attr('to');
        if (messageId === undefined || chatId === undefined) {
            return;
        }
        const update = { id: messageId, chatId };
        const participant = attr('participant');
        if (participant !== undefined) {
            update['participant'] = participant;
        }
        const rmr = nodeChildrenOf(node).find((child) => child.tag === 'rmr');
        if (rmr !== undefined) {
            const rmrAttrs = rmr.attrs ?? {};
            for (const [key, value] of Object.entries(rmrAttrs)) {
                if (typeof value === 'string' && value.length > 0 && !(key in update)) {
                    update[key] = value;
                }
            }
            if (rmr.content instanceof Uint8Array && rmr.content.byteLength > 0) {
                update['rmrData'] = new Uint8Array(rmr.content);
            }
        }
        this.serviceBus().emit('messages.media-update', { updates: [update] });
    }
    async handleRetryReceipt(node) {
        if (node.attrs?.['type'] === 'mediaretry') {
            this.emitMediaRetryUpdate(node);
            return;
        }
        if (node.attrs?.['type'] !== 'retry') {
            this.emitReceiptUpdate(node);
            return;
        }
        const toAttr = typeof node.attrs?.['to'] === 'string' && node.attrs['to'].length > 0 ? node.attrs['to'] : undefined;
        const fromAttr = typeof node.attrs?.['from'] === 'string' && node.attrs['from'].length > 0 ? node.attrs['from'] : undefined;
        // Group form (HB-548): the group may sit in EITHER attribute —
        // the direct form addresses the receipt to the group, the
        // server-routed form addresses it to our own JID with the
        // group as `from`. Checking only `to ?? from` routed the
        // server-routed form into the 1:1 branch below, where the
        // group JID became the "peer chat" and the request was lost.
        const groupJid = [toAttr, fromAttr].find((jid) => jid !== undefined && (0, identity_js_1.classifyAddress)(jid) === 'group');
        if (groupJid !== undefined) {
            await this.handleGroupRetryReceipt(node, groupJid);
            return;
        }
        // 1:1: the requesting peer is always `from`, in both the bare
        // form (no `to`) and the server-routed form (`to` is our JID).
        // The peer chat is canonicalised before the store lookup, the
        // retry counter and the re-send (HB-549 faset 2): outbound
        // messages are stored under the resolved (canonical) chat, so
        // a request arriving under the peer's other address form would
        // otherwise miss the store and be answered not-in-store.
        const peerChat = fromAttr === undefined ? undefined : this.canonicalJid(fromAttr);
        const messageId = typeof node.attrs?.['id'] === 'string' && node.attrs['id'].length > 0 ? node.attrs['id'] : undefined;
        if (peerChat === undefined || messageId === undefined) {
            return;
        }
        const retryKey = `${peerChat}:${messageId}`;
        const retryCountBefore = this.retryCounts.get(retryKey) ?? 0;
        const retryCount = retryCountBefore + 1;
        this.retryCounts.set(retryKey, retryCount);
        if (retryCount > MAX_MESSAGE_RETRY_RESENDS) {
            this.bus.emit('messages.retry-not-found', { chatId: peerChat, messageId, reason: 'retry-limit' });
            return;
        }
        const stored = this.store.get(peerChat, messageId);
        if (stored === undefined || !stored.fromMe) {
            // The store holds inbound and outbound messages in one
            // per-chat namespace, but a retry receipt may only be
            // answered for a message WE sent (MS-001 / HB-533 facet):
            // an id that names an INBOUND message is treated exactly
            // like an unknown id, never reflected back to the peer as
            // our own outbound message under the same id.
            this.bus.emit('messages.retry-not-found', { chatId: peerChat, messageId, reason: 'not-in-store' });
            return;
        }
        // The receipt may carry the peer's fresh session bundle
        // (HB-614): a `<keys>` + `<registration>` the peer stamped
        // because ITS session is gone. Injecting it BEFORE the
        // re-send builds a fresh session, so the re-send leaves as a
        // pre-key message the peer can actually decrypt — answering
        // under the stale existing session produced copies the peer
        // could never read, and answering with no session at all
        // dead-lettered a message the peer explicitly asked for. A
        // malformed or engine-rejected bundle is ignored and the
        // existing path runs; parsing and injection never throw out
        // of this handler.
        const bundle = this.parseRetryReceiptBundle(node);
        let bundleInjected = false;
        if (bundle !== undefined) {
            try {
                await this.port.signal.processPeerBundle((0, exports.peerIdFromJid)(peerChat), bundle);
                bundleInjected = true;
            }
            catch {
                bundleInjected = false;
            }
        }
        // The re-send goes through send(), not sendWithRetry directly:
        // send() owns the per-chat lock, so a retry re-send is serialised
        // with any in-flight send to the same chat instead of jumping
        // the queue (spec Bagian 6). The stored envelope rides along,
        // so the re-send rebuilds the same view-once wrapper / secret /
        // label instead of degrading to a plain message (HB-533
        // addendum). The handler stays fire-and-forget — a failed
        // re-send is reported on the bus, never an orphaned rejection
        // — but the send itself now waits its turn.
        void this.send(peerChat, stored.content, {
            messageId,
            ...(stored.messageSecret !== undefined ? { messageSecret: stored.messageSecret } : {}),
            ...(stored.viewOnce !== undefined ? { viewOnce: stored.viewOnce } : {}),
            ...(stored.aiLabel !== undefined ? { aiLabel: stored.aiLabel } : {}),
            ...(stored.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: stored.secureMetaServiceLabel } : {})
        }).catch((err) => {
            const code = errorCodeOf(err);
            if (code === 'messages/no-session' && !bundleInjected) {
                // No session and no usable bundle (HB-614): the
                // re-send could never have worked, so it must not
                // burn the retry cap or stand as a dead letter — the
                // peer asked explicitly, and a later receipt carrying
                // a bundle can still be answered. Roll the cap charge
                // back, drop the dead-letter record this attempt just
                // made, and surface the unresolvable state instead of
                // a send failure.
                if (retryCountBefore > 0) {
                    this.retryCounts.set(retryKey, retryCountBefore);
                }
                else {
                    this.retryCounts.delete(retryKey);
                }
                this.dropDeadLetter(peerChat, stored.content, code);
                this.bus.emit('messages.retry-unresolvable', { chatId: peerChat, messageId, peerId: (0, exports.peerIdFromJid)(peerChat) });
                return;
            }
            this.bus.emit('messages.receipt-failed', { chatId: peerChat, id: messageId, code });
        });
    }
    /**
     * Parse the session bundle a 1:1 retry receipt may carry
     * (HB-614): a `<registration>` child (the peer's registration id
     * as big-endian bytes) and a `<keys>` child holding `identity`,
     * `skey` (id + value + signature) and a one-time pre-key under a
     * `prekey` (or `key`) element, each key id as big-endian bytes
     * and each public key in raw 32-byte (or 0x05-prefixed 33-byte)
     * form. Every field is shape-guarded — plausible byte lengths
     * only — and any malformation answers undefined (ignore the
     * bundle, fall through to the existing path); this never throws.
     */
    parseRetryReceiptBundle(node) {
        try {
            const children = nodeChildrenOf(node);
            const keysNode = children.find((child) => child.tag === 'keys');
            const registrationNode = children.find((child) => child.tag === 'registration');
            if (keysNode === undefined || registrationNode === undefined) {
                return undefined;
            }
            const registrationId = uintFromBytesBE(registrationNode.content);
            if (registrationId === undefined) {
                return undefined;
            }
            const keysChildren = nodeChildrenOf(keysNode);
            const typeNode = keysChildren.find((child) => child.tag === 'type');
            if (typeNode !== undefined &&
                typeNode.content instanceof Uint8Array &&
                typeNode.content.byteLength > 0 &&
                typeNode.content[0] !== 5) {
                return undefined;
            }
            const identityNode = keysChildren.find((child) => child.tag === 'identity');
            const identityKey = prefixedKeyBytes(identityNode?.content);
            if (identityKey === undefined) {
                return undefined;
            }
            const skeyNode = keysChildren.find((child) => child.tag === 'skey');
            if (skeyNode === undefined) {
                return undefined;
            }
            const skeyChildren = nodeChildrenOf(skeyNode);
            const skeyId = uintFromBytesBE(skeyChildren.find((child) => child.tag === 'id')?.content);
            const skeyPublic = prefixedKeyBytes(skeyChildren.find((child) => child.tag === 'value')?.content);
            const skeySignature = skeyChildren.find((child) => child.tag === 'signature')?.content;
            if (skeyId === undefined ||
                !isKeyId(skeyId) ||
                skeyPublic === undefined ||
                !(skeySignature instanceof Uint8Array) ||
                skeySignature.byteLength !== 64) {
                return undefined;
            }
            const bundle = {
                registrationId,
                identityKey,
                signedPreKey: { keyId: skeyId, publicKey: skeyPublic, signature: new Uint8Array(skeySignature) }
            };
            const prekeyNode = keysChildren.find((child) => child.tag === 'prekey') ?? keysChildren.find((child) => child.tag === 'key');
            if (prekeyNode !== undefined) {
                const prekeyChildren = nodeChildrenOf(prekeyNode);
                const prekeyId = uintFromBytesBE(prekeyChildren.find((child) => child.tag === 'id')?.content);
                const prekeyPublic = prefixedKeyBytes(prekeyChildren.find((child) => child.tag === 'value')?.content);
                if (prekeyId === undefined || !isKeyId(prekeyId) || prekeyPublic === undefined) {
                    return undefined;
                }
                bundle.oneTimePreKey = { keyId: prekeyId, publicKey: prekeyPublic };
            }
            return bundle;
        }
        catch {
            return undefined;
        }
    }
    /** Remove the most recent dead-letter record matching a chat, content reference and error code (HB-614 rollback). */
    dropDeadLetter(chatId, content, errorCode) {
        for (let i = this.deadLetterList.length - 1; i >= 0; i--) {
            const entry = this.deadLetterList[i];
            if (entry !== undefined && entry.chatId === chatId && entry.content === content && entry.errorCode === errorCode) {
                this.deadLetterList.splice(i, 1);
                return;
            }
        }
    }
    /** Group branch of handleRetryReceipt: re-send the sender-key distribution to a recorded member. */
    async handleGroupRetryReceipt(node, groupId) {
        const requester = typeof node.attrs?.['participant'] === 'string'
            ? node.attrs['participant']
            : typeof node.attrs?.['from'] === 'string'
                ? node.attrs['from']
                : '';
        if (requester.length === 0) {
            return;
        }
        const record = this.distributionDelivered.get(groupId);
        const requesterId = (0, exports.peerIdFromJid)(requester);
        // A member is answerable if they hold the current chain
        // (`members`) or held the previous one and are still owed the
        // new chain (`previousMembers`, HB-541 addendum 1): after a
        // rotation the record no longer lists them in `members`, but
        // their retry receipt is the legitimate way to supply them.
        if (!record || (!record.members.has(requesterId) && !record.previousMembers?.has(requesterId))) {
            return;
        }
        // The group branch is capped like the 1:1 branch (HB-555),
        // but the counter is keyed on (group, requester) ONLY — not
        // on the receipt's message id (MS-004 / HB-555 facet): the id
        // is chosen by the requester, so keying the cap on it let a
        // member rotate ids and reset the counter on every request,
        // and a receipt WITHOUT an id skipped the cap entirely. The
        // id is semantically irrelevant for a distribution re-send —
        // what is being rationed is re-sends to one requester in one
        // group. Past the cap the answer is the same structured
        // 'retry-limit' event the 1:1 branch emits (with an empty id
        // when the receipt carried none).
        const messageId = typeof node.attrs?.['id'] === 'string' && node.attrs['id'].length > 0 ? node.attrs['id'] : undefined;
        const retryKey = `${groupId}:${(0, exports.peerIdFromJid)(requester)}`;
        const retryCount = (this.retryCounts.get(retryKey) ?? 0) + 1;
        this.retryCounts.set(retryKey, retryCount);
        if (retryCount > MAX_MESSAGE_RETRY_RESENDS) {
            this.bus.emit('messages.retry-not-found', { chatId: groupId, messageId: messageId ?? '', reason: 'retry-limit' });
            return;
        }
        try {
            const { distributionMessage, keyId } = await this.port.signal.createGroupSession(groupId);
            await this.sendDistributionToMember(groupId, requester, distributionMessage, undefined);
            if (record.keyId !== keyId) {
                // The sender key rotated since the record was made: the
                // re-send carried the new chain to the requester, and
                // the other members of the old chain are still owed it
                // (HB-541 addendum 1). They are carried forward as
                // `previousMembers` — members of the old chain who have
                // not yet received the new one — so their retry
                // receipts keep being answered, and each one joins
                // `members` only once its own re-send resolves.
                // Claiming them in `members` here would be the
                // HB-541-main failure again: the next group send would
                // skip them, yet they hold only the old chain. The
                // record is written only AFTER the send resolves
                // (HB-541): writing it before a failing send would
                // falsely claim the requester holds the new chain, and
                // the next group send would skip them yet resolve —
                // silent non-delivery.
                const previousMembers = new Set([...record.members, ...(record.previousMembers ?? [])]);
                previousMembers.delete(requesterId);
                this.distributionDelivered.set(groupId, { keyId, members: new Set([requesterId]), previousMembers });
            }
            else if (record.previousMembers?.has(requesterId)) {
                // A member owed the new chain from an earlier rotation
                // has now received it via this retry: promote them into
                // the current holders, so the next group send does not
                // re-supply them. The stored record is re-read first:
                // it may have been replaced while the send was in
                // flight, and mutating a detached copy would be lost.
                const current = this.distributionDelivered.get(groupId);
                if (current && current.keyId === keyId) {
                    current.previousMembers?.delete(requesterId);
                    current.members.add(requesterId);
                }
            }
        }
        catch (err) {
            this.bus.emit('messages.distribution-failed', { chatId: groupId, member: requester, code: errorCodeOf(err) });
        }
    }
    // ---- read receipts -----------------------------------------------------------
    /**
     * Send read receipts for messages present in the store. Ids with no
     * committed message are skipped; the return value is the number of
     * receipts actually sent, so the skip stays observable.
     */
    readMessages(chatId, ids) {
        // The receipt type follows the 'readreceipts' privacy setting:
        // anything other than 'all' means the peer must not learn the
        // messages were read, so the self-only form is sent instead.
        // Until the setting is known the default stays 'read'.
        const type = this.readReceiptsPrivacy !== undefined && this.readReceiptsPrivacy !== 'all' ? 'read-self' : 'read';
        let sent = 0;
        for (const id of ids) {
            if (this.store.get(chatId, id) === undefined) {
                continue;
            }
            try {
                this.port.sendNode({ tag: 'receipt', attrs: { id, to: chatId, type } });
                sent += 1;
            }
            catch (err) {
                this.bus.emit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) });
            }
        }
        return sent;
    }
    // ---- internals -----------------------------------------------------------------
    recordDeadLetter(chatId, content, err, attempts) {
        const entry = {
            chatId,
            content,
            errorCode: errorCodeOf(err),
            attempts,
            at: this.now()
        };
        this.deadLetterList.push(entry);
        while (this.deadLetterList.length > DEAD_LETTER_LIMIT) {
            // Eviction past the cap is observable, never silent
            // (HB-605; resource-budget Bagian 4: the oldest entry may
            // be evicted only after being recorded — it was recorded
            // by its own 'messages.dead-letter' event when it landed,
            // and its eviction is recorded here).
            const evicted = this.deadLetterList.shift();
            if (evicted !== undefined) {
                this.bus.emit('messages.dead-letter-evicted', { entry: evicted });
            }
        }
        this.bus.emit('messages.dead-letter', { entry });
    }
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
    async acquireLock(chatId) {
        let entry = this.locks.get(chatId);
        if (entry === undefined) {
            entry = { tail: Promise.resolve(), waiters: 0 };
            this.locks.set(chatId, entry);
        }
        const current = entry;
        current.waiters += 1;
        const startedAt = this.now();
        let releaseInner;
        const mine = new Promise((resolve) => {
            releaseInner = resolve;
        });
        const previous = current.tail;
        current.tail = previous.then(() => mine);
        let timer;
        try {
            await Promise.race([
                previous,
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        this.bus.emit('messages.lock-watchdog', { chatId, waitedMs: this.now() - startedAt });
                        reject(new errors_js_1.KernelError('messages/lock-timeout', `per-chat lock for ${chatId} was not acquired within ${this.lockTimeoutMs}ms`, {
                            chatId,
                            timeoutMs: this.lockTimeoutMs
                        }));
                    }, this.lockTimeoutMs);
                })
            ]);
        }
        catch (err) {
            // Timed out while waiting: step out of the queue so the chain
            // behind us is not blocked by a waiter that already gave up.
            releaseInner?.();
            current.waiters -= 1;
            throw err;
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
        if (this.disposed) {
            releaseInner?.();
            current.waiters -= 1;
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed while waiting for a chat lock');
        }
        // Hold watchdog (HB-562): armed at acquisition, disarmed by
        // release(). The startedAt of the hold is the acquisition
        // moment, so waitedMs on the event is the bound itself.
        const acquiredAt = this.now();
        let rejectHold;
        const expired = new Promise((_resolve, reject) => {
            rejectHold = reject;
        });
        const holdTimer = setTimeout(() => {
            this.bus.emit('messages.lock-watchdog', { chatId, waitedMs: this.now() - acquiredAt });
            rejectHold?.(new errors_js_1.KernelError('messages/lock-timeout', `per-chat lock for ${chatId} was held longer than ${this.lockTimeoutMs}ms`, {
                chatId,
                timeoutMs: this.lockTimeoutMs
            }));
        }, this.lockTimeoutMs);
        let released = false;
        const release = () => {
            if (released) {
                return;
            }
            released = true;
            clearTimeout(holdTimer);
            releaseInner?.();
            current.waiters -= 1;
            if (current.waiters <= 0 && this.locks.get(chatId) === current) {
                this.locks.delete(chatId);
            }
        };
        return { release, expired };
    }
}
exports.MessagesService = MessagesService;
//# sourceMappingURL=messages.js.map