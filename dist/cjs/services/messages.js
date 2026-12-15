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
exports.MessagesService = exports.sessionPeerIdFromJid = exports.peerIdFromJid = exports.assertSendableMedia = exports.buildBizCompanionNode = exports.generateMessageId = exports.MemoryMessageStore = void 0;
const node_crypto_1 = require("node:crypto");
const client_js_1 = require("../client/client.js");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const content_js_1 = require("./content.js");
const interop_js_1 = require("./interop.js");
const iq_js_1 = require("./iq.js");
const message_edit_js_1 = require("./message-edit.js");
const meta_ai_js_1 = require("./meta-ai.js");
const message_proto_js_1 = require("./message-proto.js");
/**
 * HB-1004 addenda 132/139/147: read one host-supplied value,
 * converting a throwing getter (or a Proxy trap) into the
 * structured invalid-input refusal instead of letting the raw
 * host throw escape the constructor snapshot.
 */
/**
 * HB-1004 addendum 222: `Array.isArray` itself throws on a
 * revoked proxy, so the bare shape probes at the constructor
 * boundary leaked a raw TypeError where every other verdict
 * there is the structured invalid-input refusal. A value
 * that cannot answer IsArray is not an array: false lets
 * the site's structured refusal (or the hostRead behind it)
 * speak instead.
 */
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
/**
 * HB-1004 addendum 223: `typeof fn === 'function'` accepts a
 * revoked callable proxy — the verdict passes, then the
 * `.bind` that pins the snapshot throws raw out of the
 * constructor (or a seam is silently dead from
 * construction). A live function answers getPrototypeOf; a
 * revoked one throws. Liveness is part of the function
 * verdict at this boundary.
 */
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        // HB-1004 addendum 224: the caught value itself may
        // be a revoked proxy a host getter threw — asking
        // `instanceof` about it throws afresh and replaces
        // this structured refusal with a raw TypeError.
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('messages/invalid-input', 'a host-supplied value could not be read (its accessor threw)');
    }
};
const MAX_CHATS_IN_STORE = 1_000;
/** Caps on one receipt stanza's participant entries and one media-retry stanza's copied attributes (HB-982 addendum 1), mirroring the 1024 participant bound on the other stanza surfaces: past it the surplus is dropped, never announced. */
const MAX_RECEIPT_PARTICIPANTS = 1024;
/** HB-982 addendum 46: raw child entries examined per stanza scan — the child caps count usable object children, so non-object entries ahead of a valid child no longer force a whole-array walk; this separate budget keeps every scan bounded. */
const MAX_NODE_CHILDREN_EXAMINED = 8192;
/** Device-identity blob cap, mirroring the creds boundary (HB-614 addendum 14). */
const MAX_ACCOUNT_DETAILS_BYTES = 1024 * 1024;
const MAX_MEDIA_RETRY_ATTRS = 1024;
const MAX_MESSAGES_PER_CHAT = 1_000;
/**
 * Cap on distinct per-sender receive queues (HB-540). Senders beyond
 * the cap share one overflow chain, so the map stays bounded while
 * serialisation coarsens instead of disappearing (invariant A).
 */
const MAX_RECEIVE_QUEUES = 1_000;
/**
 * Depth cap of ONE sender's receive queue (HB-742), aligned with
 * the send queue's default bound: the queue-count cap alone left
 * each queue's depth unbounded, so one flooding peer parked every
 * stanza (node + promise + closure) in memory with no drop and no
 * eviction — the one unbounded collection on the receive path
 * (invariant A). Past the cap the stanza is dropped OBSERVABLY
 * ('messages.receive-queue-overflow'); it was never receipted, so
 * the server redelivers it and a transient flood loses nothing.
 */
const MAX_RECEIVE_QUEUE_DEPTH = 500;
/**
 * Byte budget of ONE sender's receive queue (HB-742 addendum 1):
 * the depth cap alone bounds the stanza COUNT, so retention scaled
 * with stanza size — 500 parked bodies at the frame bound each.
 * Bytes are accounted per queue entry while a stanza is parked or
 * in flight; a stanza that would push a non-empty queue past the
 * budget is dropped with the same observable overflow event as the
 * depth cap (it was never receipted, so the server redelivers it).
 * A single stanza larger than the budget is still admitted when
 * the queue is empty — the budget bounds retention, it does not
 * invent a per-message size limit this layer never had.
 */
const MAX_RECEIVE_QUEUE_BYTES = 8 * 1024 * 1024;
/**
 * Wire-size estimate of one stanza: tag, attributes and body
 * bytes, recursively over child nodes. The walk is iterative
 * with NO depth cap (HB-742 addendum 2): the old recursive walk
 * stopped counting past depth 32, so a subtree nested deeper —
 * well inside the decoder's own depth bound — was accounted as
 * zero bytes and the receive-queue byte budget never applied to
 * it. A visited set keeps a cyclic or shared host-built node
 * graph from looping or double-counting retained bytes, and the
 * walk stops early once the budget is provably exceeded: the
 * admission check only needs to know the stanza does not fit.
 */
const stanzaByteSize = (node) => {
    let size = 0;
    const seen = new Set();
    const stack = [node];
    while (stack.length > 0) {
        const current = stack.pop();
        // A malformed stanza can carry null / non-node children (the
        // receive path's own structural verdicts report those further
        // down); the byte walk must never deref one into a raw
        // TypeError that kills the stanza before it can be reported.
        if (current === null || typeof current !== 'object' || seen.has(current)) {
            continue;
        }
        seen.add(current);
        const currentNode = current;
        // HB-1004 addendum 81: a throwing getter on tag/attrs/
        // content used to kill the stanza synchronously in
        // enqueueReceive with no event at all. A node that cannot
        // be read counts as absent; the walk continues.
        let tag;
        try {
            tag = currentNode.tag;
        }
        catch {
            continue;
        }
        if (typeof tag !== 'string') {
            continue;
        }
        size += tag.length;
        let attrs;
        try {
            attrs = currentNode.attrs;
        }
        catch {
            attrs = undefined;
        }
        if (attrs !== undefined && typeof attrs === 'object' && attrs !== null) {
            // HB-982 addendum 13: charge per attribute and stop
            // at the budget instead of materialising every entry
            // of a hostile attrs object first.
            let keys = [];
            try {
                keys = Object.keys(attrs);
            }
            catch {
                keys = [];
            }
            for (const key of keys) {
                let value;
                try {
                    value = attrs[key];
                }
                catch {
                    continue;
                }
                size += key.length + (typeof value === 'string' ? value.length : 0) + 32;
                if (size > MAX_RECEIVE_QUEUE_BYTES) {
                    return size;
                }
            }
        }
        let content;
        try {
            content = currentNode.content;
        }
        catch {
            continue;
        }
        if (content instanceof Uint8Array) {
            // HB-1004 addendum 77: charge the intrinsic length — a
            // shadowed claim under the budget let a multi-MiB
            // stanza ride the receive queue uncharged.
            size += actualByteLength(content);
        }
        else if (typeof content === 'string') {
            size += content.length;
        }
        else if (Array.isArray(content)) {
            // HB-982 addendum 13: charge a per-child overhead and
            // check the budget DURING the push — 100,000 children
            // used to be read and stacked in full before the
            // budget check below ever ran.
            // HB-982 addendum 46: the walk also stops at the
            // examined budget — element reads past it are charged
            // from the array length alone (reading the length
            // invokes no element getter), so a 20.000-entry junk
            // content is not walked whole by the estimator after
            // the stanza scans already capped their reads.
            try {
                let examined = 0;
                for (const child of content) {
                    examined += 1;
                    if (examined > MAX_NODE_CHILDREN_EXAMINED) {
                        // HB-742 addendum 3: the flat per-child
                        // tail charge let large bodies parked
                        // past the examined bound ride the
                        // receive queue uncharged — a stanza
                        // with thousands of tiny children ahead
                        // of fat tail bodies was admitted at a
                        // fraction of its retained size. The
                        // tail is now sampled (bounded reads,
                        // the last child always among them):
                        // sampled children join the walk like
                        // examined ones, and every unsampled
                        // tail child is charged at the largest
                        // direct body the samples actually
                        // carried, so a fat tail charges its
                        // real weight against the budget.
                        const tailStart = examined - 1;
                        const remaining = content.length - tailStart;
                        const step = Math.max(1, Math.floor(remaining / 64));
                        let sampled = 0;
                        let sampledMaxBody = 0;
                        // HB-742 addendum 4: a sampled child is
                        // weighed by its whole subtree (bounded),
                        // not its direct body alone — a tail of
                        // children whose fat bodies sat one level
                        // deeper sampled as zero, and every
                        // unsampled child then charged the flat
                        // overhead while megabytes rode the queue
                        // uncharged. The measure is a small
                        // guarded walk: bodies charge intrinsically,
                        // nodes charge the same per-child overhead
                        // as the main walk, and the node budget
                        // keeps a hostile subtree from turning the
                        // sample into a second full walk.
                        const sampledSubtreeBytes = (root) => {
                            let weight = 0;
                            let budget = 64;
                            const pending = [root];
                            while (pending.length > 0 && budget > 0) {
                                const current = pending.pop();
                                budget -= 1;
                                if (current === null || typeof current !== 'object') {
                                    continue;
                                }
                                weight += 128;
                                let nodeContent;
                                try {
                                    nodeContent = current.content;
                                }
                                catch {
                                    continue;
                                }
                                if (nodeContent instanceof Uint8Array) {
                                    weight += actualByteLength(nodeContent);
                                }
                                else if (typeof nodeContent === 'string') {
                                    weight += nodeContent.length;
                                }
                                else if (Array.isArray(nodeContent)) {
                                    try {
                                        for (const grandchild of nodeContent) {
                                            pending.push(grandchild);
                                        }
                                    }
                                    catch {
                                        // A hostile iterator ends this
                                        // branch of the measure.
                                    }
                                }
                            }
                            return weight;
                        };
                        const sampleAt = (index) => {
                            let tailChild;
                            try {
                                tailChild = content[index];
                            }
                            catch {
                                return;
                            }
                            sampled += 1;
                            if (tailChild !== null && typeof tailChild === 'object') {
                                sampledMaxBody = Math.max(sampledMaxBody, sampledSubtreeBytes(tailChild));
                            }
                            stack.push(tailChild);
                        };
                        for (let index = tailStart; index < content.length; index += step) {
                            sampleAt(index);
                        }
                        if ((content.length - 1 - tailStart) % step !== 0) {
                            sampleAt(content.length - 1);
                        }
                        size += sampled * 128 + (remaining - sampled) * Math.max(128, sampledMaxBody);
                        break;
                    }
                    size += 128;
                    if (size > MAX_RECEIVE_QUEUE_BYTES) {
                        return size;
                    }
                    stack.push(child);
                }
            }
            catch {
                // HB-1004 addendum 81: a hostile content iterator
                // counts as no further children, never a throw.
            }
        }
        if (size > MAX_RECEIVE_QUEUE_BYTES) {
            return size;
        }
    }
    return size;
};
/** Per-peer budget of retry-receipt bundle injections (HB-614 addendum 6), separate from the re-send cap: see handleRetryReceipt. */
const MAX_RETRY_BUNDLE_INJECTIONS = 5;
/**
 * Cap on distinct per-peer retry-receipt chains (HB-885 addendum 1),
 * mirroring the receive-queue budget: peers beyond the cap share one
 * overflow chain, so the map stays bounded while serialisation
 * coarsens instead of disappearing (invariant A).
 */
const MAX_RETRY_RECEIPT_CHAINS = 1_000;
/**
 * Depth cap of ONE peer's retry-receipt chain (HB-885 addendum 1),
 * mirroring the receive-queue depth cap: the chain-count cap alone
 * left each chain's backlog unbounded, so one flooding peer parked
 * every later receipt — including legitimate ones from OTHER peers
 * queued behind it on the old single global chain — with no drop
 * and no bound. Past the cap the receipt is dropped OBSERVABLY
 * ('messages.retry-receipt-overflow'); a dropped retry receipt
 * loses nothing permanently, because the peer re-asks on its next
 * decrypt failure.
 */
const MAX_RETRY_RECEIPTS_PER_PEER = 500;
/** In-memory store: per-chat bounded maps inside a bounded chat map. */
/**
 * HB-737 add. 6: a cycle-safe deep copy of plain stored data —
 * the store must not alias the caller's objects, or a host
 * mutating a record after committing it (even into a cyclic
 * shape) poisons the committed record the duplicate-id guard
 * and the retry paths read back.
 */
// HB-982 addendum 83: the copy carries the status-store
// copyContentValue discipline — depth/node/byte budgets and
// guarded reads. Unbounded recursion turned a 200.000-level
// content into a raw RangeError out of upsert/get, and Proxy
// ownKeys/iterator traps plus `new Uint8Array(proxyView)`
// escaped as raw TypeErrors.
const MAX_STORED_DEPTH = 64;
const MAX_STORED_NODES = 10_000;
const MAX_STORED_BYTES = 1024 * 1024;
const storedByteLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
const storedSubarray = Uint8Array.prototype.subarray;
const copyStoredValue = (value, seen = new Map(), depth = 0, budget = { nodes: 0, bytes: 0 }) => {
    if (depth > MAX_STORED_DEPTH) {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value nests deeper than the copy depth cap', {});
    }
    budget.nodes += 1;
    if (budget.nodes > MAX_STORED_NODES) {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value holds more nodes than the copy breadth cap', {});
    }
    if (value instanceof Uint8Array) {
        // Measure and copy intrinsically: a Proxy-wrapped view
        // throws on the byteLength accessor, and a shadowed
        // length lies to the byte budget.
        let byteLength = -1;
        try {
            byteLength = storedByteLengthGetter === undefined ? value.byteLength : storedByteLengthGetter.call(value);
        }
        catch {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value carries an unmeasurable byte field', {});
        }
        budget.bytes += byteLength;
        if (budget.bytes > MAX_STORED_BYTES) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value holds more bytes than the copy breadth cap', {});
        }
        try {
            return new Uint8Array(storedSubarray.call(value, 0, byteLength));
        }
        catch {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored byte field could not be copied', {});
        }
    }
    if (typeof value === 'string') {
        budget.bytes += value.length;
        if (budget.bytes > MAX_STORED_BYTES) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value holds more bytes than the copy breadth cap', {});
        }
        return value;
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const existing = seen.get(value);
    if (existing !== undefined) {
        return existing;
    }
    if (Array.isArray(value)) {
        let arrayLength = -1;
        try {
            arrayLength = value.length;
        }
        catch {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value could not be read (an accessor threw)', {});
        }
        if (arrayLength > MAX_STORED_NODES) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value holds more nodes than the copy breadth cap', {});
        }
        const copy = [];
        seen.set(value, copy);
        try {
            for (const entry of value) {
                copy.push(copyStoredValue(entry, seen, depth + 1, budget));
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value could not be read (an accessor threw)', {});
        }
        return copy;
    }
    const copy = {};
    seen.set(value, copy);
    let storedKeys;
    try {
        storedKeys = Object.keys(value);
    }
    catch {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value could not be read (an accessor threw)', {});
    }
    for (const key of storedKeys) {
        budget.bytes += key.length;
        if (budget.bytes > MAX_STORED_BYTES) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value holds more bytes than the copy breadth cap', {});
        }
        let entry;
        try {
            entry = value[key];
        }
        catch {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore stored value could not be read (an accessor threw)', {});
        }
        // HB-507 addendum 3: defineProperty, not assignment —
        // an own '__proto__' key assigned with copy[key] =
        // set the copy's prototype instead of landing as an
        // own property, silently dropping the key.
        Object.defineProperty(copy, key, {
            value: copyStoredValue(entry, seen, depth + 1, budget),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return copy;
};
// HB-1015 addendum 12: the in-memory store validates its
// boundary like the service paths that feed it — a null record
// used to throw a raw TypeError, a numeric id was coerced into
// the string key and read back under '42', and a whitespace
// chat id stored a record no lookup could name.
const STORE_ID_FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const reqStoreIdentifier = (value, what) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CLEAN_ATTR_LENGTH || STORE_ID_FORBIDDEN.test(value)) {
        throw new errors_js_1.KernelError('messages/invalid-input', `MemoryMessageStore ${what} must be a non-empty identifier string`, { what });
    }
    return value;
};
/** HB-974 addendum 26: epoch-millisecond ceiling (year 2100), the domain every other store boundary already takes. */
const MAX_STORED_TIMESTAMP_MS = 4_102_444_800_000;
/**
 * HB-1004 addendum 161: copy the record ONCE, then validate and
 * file the copy. The old shape validated locals it then discarded
 * while upsert re-read `message.fromMe`/`message.id` for the key
 * and copyStoredValue read them a third time — a changing getter
 * filed the record under an id that was never validated, carrying
 * a third id inside. The returned snapshot is the only value the
 * store key and the stored record are built from.
 */
const snapshotStoredMessage = (message, chatId) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore upsert requires a stored message record', {});
    }
    const snapshot = copyStoredValue(message);
    const id = snapshot['id'];
    const recordChatId = snapshot['chatId'];
    const from = snapshot['from'];
    const fromMe = snapshot['fromMe'];
    const timestamp = snapshot['timestamp'];
    const content = snapshot['content'];
    reqStoreIdentifier(id, 'message id');
    reqStoreIdentifier(recordChatId, 'message chatId');
    reqStoreIdentifier(from, 'message from');
    // HB-1015 addendum 18: the record's own chatId must name the
    // chat it is filed under — both were validated as identifiers
    // but never compared, so a record filed in chat A could claim
    // chat B and be unfindable through the chat it names.
    if (recordChatId !== chatId) {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore message chatId must match the chat it is filed under', {});
    }
    if (typeof fromMe !== 'boolean') {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore message fromMe must be a boolean', {});
    }
    // HB-974 addendum 26: the timestamp takes the epoch-ms domain
    // (safe integer within year 2100) — 1e308 and 1.5 used to be
    // stored verbatim and poison every downstream ordering/age
    // computation.
    if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > MAX_STORED_TIMESTAMP_MS) {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore message timestamp must be an epoch-millisecond safe integer', {});
    }
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
        throw new errors_js_1.KernelError('messages/invalid-input', 'MemoryMessageStore message content must be an object', {});
    }
    return snapshot;
};
class MemoryMessageStore {
    chats = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_CHATS_IN_STORE });
    upsert(chatId, message) {
        reqStoreIdentifier(chatId, 'chatId');
        const snapshot = snapshotStoredMessage(message, chatId);
        let chat = this.chats.get(chatId);
        if (chat === undefined) {
            chat = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_MESSAGES_PER_CHAT });
            this.chats.set(chatId, chat);
        }
        // The store key is namespaced by direction, like the dedup key
        // (HB-694): a peer sees the ids of our outbound messages (they
        // ride on every stanza we send), so an inbound message reusing
        // one of those ids must not overwrite the outbound record —
        // a retry receipt for our message would then be answered
        // 'not-in-store' off the peer's record. One id therefore holds
        // one record per direction.
        chat.set(`${snapshot.fromMe ? 'out' : 'in'}:${snapshot.id}`, snapshot);
    }
    get(chatId, id) {
        reqStoreIdentifier(chatId, 'chatId');
        reqStoreIdentifier(id, 'message id');
        const chat = this.chats.get(chatId);
        if (chat === undefined) {
            return undefined;
        }
        // The outbound record wins: retry receipts are answered from
        // it, and it is the record the id was minted for.
        // HB-1004 addendum 51: copy out like upsert copies in —
        // returning the live record let a consumer's mutation
        // (content, fromMe) poison every later reader.
        const record = chat.get(`out:${id}`) ?? chat.get(`in:${id}`);
        return record === undefined ? undefined : copyStoredValue(record);
    }
    /** The inbound record only — the committed-check reads this side explicitly (HB-910). */
    getInbound(chatId, id) {
        reqStoreIdentifier(chatId, 'chatId');
        reqStoreIdentifier(id, 'message id');
        const record = this.chats.get(chatId)?.get(`in:${id}`);
        return record === undefined ? undefined : copyStoredValue(record);
    }
}
exports.MemoryMessageStore = MemoryMessageStore;
const DEDUP_LIMIT = 10_000;
const DEAD_LETTER_LIMIT = 500;
/** Server ack rejections remembered (HB-1043): parked rejections awaiting their commit, and surfaced ones kept so a repeated ack never dead-letters twice. Bounded per tier; each ack table carries a second mirror tier of the same cap (addendum 5), so eviction forgets a verdict only after a flood outnumbers both. */
const MAX_ACK_REJECTIONS = 1_000;
/** Bare-form mirror fallbacks remembered when a mirror commit fails (HB-737 addendum 7): the duplicate-id guard consults the remembered content key when the store cannot answer for the bare form. Bounded like the ack tables; eviction only forgets a long-settled commit. */
const MAX_MIRROR_FALLBACKS = 1_000;
/** Send retry budget (spec Bagian 7): 5 attempts, exponential backoff from 1 s, factor 2, capped at 30 s. */
const MAX_SEND_ATTEMPTS = 5;
const SEND_BACKOFF_BASE_MS = 1_000;
const SEND_BACKOFF_CAP_MS = 30_000;
const LOCK_DEFAULT_TIMEOUT_MS = 30_000;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
// HB-1019: wire timestamps are epoch seconds; anything past
// 2100-01-01 is not a message time. Without an upper bound a
// finite-but-huge `t` (1e308) overflowed to Infinity when scaled
// to milliseconds and was stored/emitted as-is.
const MAX_WIRE_TIMESTAMP_SECONDS = 4_102_444_800;
/** Consecutive decrypt failures from one peer that trigger the session-recovery escalation event (O-1470-A). */
const DECRYPT_FAILURE_ESCALATION_THRESHOLD = 3;
/**
 * Decrypt-path failures that are NOT cryptographic failures on an
 * existing session and must never count towards the escalation
 * threshold. Two families: pre-decrypt validation failures
 * (HB-609 addendum 3) — the engine rejects these BEFORE touching
 * any session state, an unknown ciphertext kind or an
 * empty/non-bytes body — and post-decrypt STORE failures
 * (HB-660 addendum 1) — the plaintext decrypted fine but the
 * provider's session store rejected the write, so the failure is
 * the host store's, not the peer session's; counting it reset a
 * healthy session over a disk problem. The provider is the
 * authority on the split: only these codes take the
 * non-escalating path; every other decrypt error still counts.
 */
const PRE_DECRYPT_VALIDATION_CODES = new Set([
    'signal/unsupported-kind',
    'signal/invalid-ciphertext',
    'signal/store-failed',
    // Address-shape validation (HB-609 addendum 6): the engine's
    // peer/group id parsers reject a malformed address BEFORE any
    // session state is touched — and a reset over the same malformed
    // address would fail the same validation, so counting these only
    // manufactured a false escalation plus a doomed reset attempt.
    'signal/invalid-peer-id',
    'signal/invalid-group-id',
    // Group sender-key LOAD-phase failures (HB-609 addendum 7): no
    // sender-key state exists yet, or the stored state fails its load
    // guard — both are decided before any session state is touched,
    // so they say nothing about the peer's 1:1 session health.
    'signal/no-sender-key',
    'signal/corrupt-sender-key-state',
    // Identity bootstrap failure (HB-609 addendum 8): our own
    // identity store failed before the decrypt touched session
    // state — an infrastructure failure, not a peer session failure,
    // and the recovery it used to trigger failed at the same store.
    'signal/identity-failed',
    // Consumed-key replay (HB-627 addendum 3): the engine refused
    // the stanza because its message key was ALREADY USED — the
    // signature of a redelivery whose dedup/store traces were both
    // evicted, not of a broken session. The provider classifies
    // it; counting it struck and eventually reset a healthy
    // session over a message that had already been committed once.
    'signal/replayed-message',
    // Unclassified provider throw (HB-609 addendum 68): a raw,
    // non-KernelError throw from a host-supplied provider carries
    // no classification at all — it is not evidence the peer
    // session is broken, and counting it reset a healthy session
    // (and discarded its identity pin) over three host failures,
    // the exact hazard the store-failed exclusion above exists
    // for. The in-tree provider wraps its own throws into
    // classified codes, so this entry only ever governs custom
    // providers that throw raw.
    'messages/unknown-error'
]);
/**
 * Decrypt LIVENESS failures (HB-609 addendum 5): the operation did
 * not settle within its bound. A timeout is NOT a pre-decrypt
 * validation failure — the operation keeps running in the
 * background and may well touch (even consume) session state — so
 * it does not belong in the set above; but it is not evidence the
 * peer session is broken either, so it must never advance the
 * escalation counter or trigger a reset of a healthy session. It
 * takes its own non-escalating branch for that reason.
 */
const DECRYPT_LIVENESS_CODES = new Set(['signal/lock-timeout']);
/**
 * Decrypt LOAD-PHASE failures on the 1:1 path (HB-609 addenda 27,
 * 29 and 33): the provider decided the failure BEFORE any session
 * state was touched — there is no session record at all, the
 * record holds no sessions, or a pre-key envelope names key
 * material we no longer hold. None of these is evidence a peer
 * session is broken, so none may advance the escalation counter;
 * but unlike a plain validation failure, the peer DOES need an
 * answer: the bundled retry receipt is the only recovery path a
 * peer whose session (or our key material) is gone has — without
 * it their ratchet messages fail forever until they happen to
 * send a fresh pre-key message of their own. These codes take
 * their own branch: surface the failure, send the bundled
 * receipt, never count a strike and never reset (there is either
 * nothing to reset, or the surviving session is not the problem).
 */
const DECRYPT_LOAD_PHASE_RECEIPT_CODES = new Set([
    'signal/no-session',
    'signal/missing-signed-pre-key',
    'signal/missing-pre-key',
    // Corrupt skipped-key slot (HB-627 addendum 7): the slot is
    // still present but its MAC fails — the message was never
    // committed and a peer re-send under a fresh counter heals
    // both a transit-corrupted ciphertext and a corrupt stored
    // key. It draws the same bundled receipt as the load-phase
    // family, without a strike: the ratchet itself is intact,
    // one buffered key is not.
    'signal/corrupt-skipped-key',
    // Identity change (HB-570 addendum 2): the envelope speaks
    // for an identity key other than the pinned one and the
    // trust check refused it before any session state was
    // touched. The refusal is not evidence the stored session
    // is broken, and it must never reset the peer by itself:
    // resetPeer is the host's deliberate recovery past a TOFU
    // refusal (HB-570), and an automatic reset on wire
    // evidence alone would let any stanza claiming a new
    // identity wipe the pin the refusal exists to protect
    // (HB-1039 addendum 1). The bundled receipt lets a
    // genuinely reinstalled peer re-send once the host has
    // reset; until then the pin stands and the refusal
    // repeats.
    'signal/identity-changed'
]);
/**
 * Order-dependent absent-state failures (HB-540 addendum 1): the
 * state the decrypt needs is supplied by a stanza ahead of this
 * one in the same per-sender queue — a sender-key distribution
 * for the group chain, a pre-key message for the 1:1 session.
 * When the queue watchdog released this stanza while that
 * predecessor was still in flight, the failure says nothing
 * about the session: the predecessor simply has not landed yet.
 * The ack is declined so the server redelivers after it lands,
 * instead of the stanza being acked away uncommitted.
 */
const DECRYPT_ORDER_DEPENDENT_CODES = new Set(['signal/no-sender-key', 'signal/no-session']);
/**
 * Deterministic corrupt-key load failures (HB-609 addendum 37):
 * a stored pre-key record is malformed, so EVERY pre-key message
 * naming it fails in the load phase, before any session state is
 * touched, forever — waiting for the usual three-strike threshold
 * only burns two more genuine messages for no information. The
 * recovery (bundle first, reset second, receipt last) therefore
 * runs at the FIRST failure. The bundle-first order keeps this
 * safe: when the corrupt record is our own current signed
 * pre-key, the recovery bundle cannot be built and the attempt
 * aborts without a reset (HB-609 addendum 1).
 *
 * HB-636 addendum 1: `signal/corrupt-session` belongs to the same
 * family — a stored 1:1 session record that fails the load-time
 * shape guard fails deterministically for every message from that
 * peer (a pre-key message cannot self-heal past it, because the
 * load throws before any session rebuild), so it escalates at the
 * first failure too: the recovery is the immediate reset + retry
 * receipt. It must NOT be added to PRE_DECRYPT_VALIDATION_CODES
 * instead — that path never strikes and never resets, which would
 * wedge the peer behind its corrupt record forever.
 */
const DECRYPT_CORRUPT_KEY_CODES = new Set([
    'signal/corrupt-pre-key',
    'signal/corrupt-signed-pre-key',
    'signal/corrupt-session',
    // HB-636 addendum 34: a corrupt stored identity pin is the
    // same deterministic family — every pre-key message from
    // that peer fails the pin-bind load guard identically, so
    // waiting out the three-strike threshold only burned two
    // more genuine messages before the reset that clears the
    // corrupt pin. The bundle-first recovery order keeps the
    // first-failure escalation safe, exactly as for the
    // corrupt-session record above.
    'signal/corrupt-peer-identity'
]);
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
/**
 * Per-group cap on remembered distribution holders (HB-982
 * addendum 14): the group map was capped but each group's
 * member set grew across sends without bound. The record is
 * an optimisation — evicting the oldest holder only costs a
 * re-distribution, which is always safe.
 */
const MAX_DISTRIBUTION_MEMBERS = 1_024;
/** Devices one 1:1 fan-out encrypts for (HB-1057): a peer account's linked devices are a handful in practice; the cap bounds the per-send encrypt/fetch work one roster answer can demand. */
const MAX_FANOUT_DEVICES = 64;
/** Status audience accounts one post fans out to (HB-1057), mirroring the group-member bound. */
const MAX_STATUS_AUDIENCE = 256;
/** Accounts whose device roster noteDevices remembers (HB-1057); oldest-first eviction — an evicted roster only costs the single-device fallback until the next devices notice. */
const MAX_DEVICE_ROSTERS = 1_000;
/** Failed bundle fetches remembered (HB-1056): within the TTL a peer slot's fetch is not retried, so a send retry loop cannot hammer the encrypt iq for a peer the server just refused. */
const MAX_BUNDLE_FETCH_FAILURES = 1_000;
const BUNDLE_FETCH_FAILURE_TTL_MS = 30_000;
/** Timeout for one peer bundle fetch iq (HB-1056); the query port's own default applies when it is shorter. */
const BUNDLE_FETCH_TIMEOUT_MS = 15_000;
const pruneDistributionMembers = (members) => {
    while (members.size > MAX_DISTRIBUTION_MEMBERS) {
        const oldest = members.values().next().value;
        if (oldest === undefined) {
            break;
        }
        members.delete(oldest);
    }
};
/**
 * Shape-validate a provider-returned holder snapshot
 * (HB-1044 addendum 1): the provider is host-supplied, so the
 * snapshot that becomes the departure-detection baseline is
 * read once into bounded, deduplicated holder lists — a
 * malformed answer is no baseline at all, never a partially
 * trusted one. Returns undefined for anything malformed.
 */
const validatedHoldersSnapshot = (snapshot) => {
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        return undefined;
    }
    const record = snapshot;
    let keyId;
    let holdersRaw;
    let previousRaw;
    try {
        keyId = record['keyId'];
        holdersRaw = record['holders'];
        previousRaw = record['previousHolders'];
    }
    catch {
        return undefined;
    }
    if (typeof keyId !== 'number' || !Number.isInteger(keyId) || keyId < 0 || keyId > 0xffffffff) {
        return undefined;
    }
    const list = (value) => {
        if (!Array.isArray(value)) {
            return undefined;
        }
        const out = [];
        const seen = new Set();
        let examined = 0;
        try {
            for (const entry of value) {
                examined += 1;
                if (examined > MAX_DISTRIBUTION_MEMBERS * 64) {
                    return undefined;
                }
                if (typeof entry !== 'string' ||
                    entry.length === 0 ||
                    entry.length > 256 ||
                    entry.trim().length === 0 ||
                    /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(entry)) {
                    return undefined;
                }
                if (seen.has(entry)) {
                    continue;
                }
                if (out.length >= MAX_DISTRIBUTION_MEMBERS) {
                    return undefined;
                }
                seen.add(entry);
                out.push(entry);
            }
        }
        catch {
            return undefined;
        }
        return out;
    };
    const holders = list(holdersRaw);
    if (holders === undefined) {
        return undefined;
    }
    if (previousRaw !== undefined) {
        const previousHolders = list(previousRaw);
        if (previousHolders === undefined) {
            return undefined;
        }
        return { keyId, holders, previousHolders };
    }
    return { keyId, holders };
};
/**
 * Cap on a caller-supplied group member list (HB-970): every
 * member costs one sequential 1:1 encryption plus one
 * distribution stanza — each with its own retry budget — inside
 * the single per-chat lock, so an unbounded list is unbounded
 * crypto and network work per send(). HB-970 addendum 2: the
 * bound aligns with the recorded roster ceiling
 * (MAX_PARTICIPANTS in the group service) — the earlier 256,
 * borrowed from the broadcast recipient cap, made every
 * legitimate group above 256 members unsendable, and naming a
 * subset instead would starve the members outside it of the
 * sender-key distribution. The list stays bounded by the
 * roster ceiling itself.
 */
const MAX_GROUP_MEMBERS = 1024;
/**
 * Cap on caller-supplied address/id strings (HB-982 addendum 28):
 * a chat JID, a message id and a group member are short by
 * construction — a 200.000-character value used to frame, encrypt
 * and commit verbatim.
 */
const MAX_CALLER_STRING_LENGTH = 256;
/** Per-message cap on 1:1 retry-receipt re-sends: a peer that keeps asking beyond this is answered with 'retry-limit', not another copy. */
const MAX_MESSAGE_RETRY_RESENDS = 5;
/**
 * Retry count at which the base-key collision guard snapshots the
 * stored session's base key (HB-905): a peer whose session was
 * genuinely rebuilt answers later retries under a NEW base key, so
 * a snapshot still matching at a higher count proves the ratchet
 * never moved — the session is reset so the next retry can rebuild
 * it instead of re-sending under the same broken state forever.
 */
const BASE_KEY_CHECK_RETRY = 2;
/** Bound of the base-key snapshot cache (HB-905): bookkeeping only, capped like every other collection (invariant A). */
const BASE_KEY_SNAPSHOT_LIMIT = 1_024;
/** Lifetime of one base-key snapshot (HB-905): a retry series is a short-lived recovery episode; a stale snapshot must not condemn a much later, unrelated series. */
const BASE_KEY_SNAPSHOT_TTL_MS = 15 * 60_000;
/** The retry counter map is bookkeeping only, so it is capped like every other collection. */
const RETRY_COUNT_LIMIT = 1_000;
/** Id records of messages that were never committed (parse failure HB-609 addendum 4, commit failure HB-700) are bookkeeping only, capped like every other collection; eviction is oldest-first. */
const UNCOMMITTED_MESSAGE_ID_LIMIT = 1_000;
const defaultSleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});
/** Generate one message id: 16 random bytes as upper-case hex (this layer's own generator). */
const generateMessageId = () => (0, node_crypto_1.randomBytes)(16).toString('hex').toUpperCase();
exports.generateMessageId = generateMessageId;
/** Flow names that carry their own <interactive> biz child at native_flow v2 (D-1767-A, donor-recorded). */
const BIZ_NAMED_FLOWS = new Set([
    'mpm',
    'cta_catalog',
    'send_location',
    'call_permission_request',
    'wa_payment_transaction_details',
    'automated_greeting_message_view_catalog'
]);
/**
 * Build the <biz> companion node (D-1767-A enriched form): the bare
 * attribute node this tree used to send left interactive stanzas
 * accepted-but-unrendered on the recipient. The recorded enriched
 * shape always carries a <quality_control> child (a fresh 20-byte
 * hex decision id, decision_source 'df'); a named-flow interactive
 * carries an <interactive> child at v2 with the flow name, a generic
 * interactive one at v9 named 'mixed', a list a <list> child at v2
 * named 'product_list', and a review_and_pay / payment_info button
 * stamps the flow name onto the biz node itself as native_flow_name
 * (review_and_pay maps to 'order_details').
 */
const buildBizCompanionNode = (content, privacyModeTs) => {
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    const children = [
        {
            tag: 'quality_control',
            attrs: { decision_id: (0, node_crypto_1.randomBytes)(20).toString('hex'), decision_source: 'df' },
            content: []
        }
    ];
    const attrs = {
        actual_actors: '2',
        host_storage: '2',
        privacy_mode_ts: privacyModeTs
    };
    if (kind === 'interactive') {
        const buttons = content.interactive.buttons ?? [];
        const names = buttons.map((button) => button.name);
        const namedFlow = names.find((name) => BIZ_NAMED_FLOWS.has(name));
        if (namedFlow !== undefined) {
            children.push({ tag: 'interactive', attrs: { v: '2', native_flow_name: namedFlow }, content: [] });
        }
        else {
            children.push({ tag: 'interactive', attrs: { v: '9', native_flow_name: 'mixed' }, content: [] });
        }
        if (names.includes('review_and_pay')) {
            attrs['native_flow_name'] = 'order_details';
        }
        else if (names.includes('payment_info')) {
            attrs['native_flow_name'] = 'payment_info';
        }
    }
    else if (kind === 'list') {
        children.push({ tag: 'list', attrs: { v: '2', native_flow_name: 'product_list' }, content: [] });
    }
    return { tag: 'biz', attrs, content: children };
};
exports.buildBizCompanionNode = buildBizCompanionNode;
/**
 * Canonical serialisation for content comparison (HB-737
 * addendum 1): object keys are sorted recursively, so two content
 * values that are semantically identical produce the same string
 * regardless of the key order the host built them with — plain
 * JSON.stringify is order-sensitive and wrongly refused a
 * legitimate re-send whose content was rebuilt from a different
 * source. Byte arrays serialise by value, and undefined-valued
 * properties are skipped, mirroring JSON.stringify.
 */
/**
 * HB-737 add. 6: the canonical key carries the same depth/cycle
 * guard as the content layer (MAX_CONTENT_DEPTH in
 * message-proto.ts) — the recursion used to run unguarded, so a
 * cyclic or BigInt-carrying content crashed the duplicate-id
 * check with a raw RangeError/TypeError instead of the
 * structured rejection, and a BigInt leaf crashed the bare
 * JSON.stringify. Unkeyable content returns undefined: equality
 * cannot be proven, so the call site treats it as different.
 */
const MAX_CANONICAL_DEPTH = 32;
const canonicalContentKey = (value, depth = 0, ancestors = new Set()) => {
    // HB-1004 addendum 169: keying never throws — a throwing
    // getter, ownKeys trap or iterator in host content escaped
    // raw out of dropDeadLetter's rollback and silenced the
    // retry outcome it was unwinding. Unkeyable content is
    // undefined, exactly like the cycle/BigInt cases below:
    // equality cannot be proven, so callers treat it as
    // different. Each key is also read exactly once — the
    // filter-then-read shape read every getter twice.
    try {
        if (value instanceof Uint8Array) {
            return `bytes:${Array.from(value).join(',')}`;
        }
        if (value === null || typeof value !== 'object') {
            if (typeof value === 'bigint') {
                return undefined;
            }
            return JSON.stringify(value) ?? 'undefined';
        }
        if (depth > MAX_CANONICAL_DEPTH || ancestors.has(value)) {
            return undefined;
        }
        ancestors.add(value);
        try {
            if (Array.isArray(value)) {
                const parts = [];
                for (const entry of value) {
                    const key = canonicalContentKey(entry, depth + 1, ancestors);
                    if (key === undefined) {
                        return undefined;
                    }
                    parts.push(key);
                }
                return `[${parts.join(',')}]`;
            }
            const record = value;
            const parts = [];
            for (const key of Object.keys(record).sort()) {
                const entry = record[key];
                if (entry === undefined) {
                    continue;
                }
                const childKey = canonicalContentKey(entry, depth + 1, ancestors);
                if (childKey === undefined) {
                    return undefined;
                }
                parts.push(`${JSON.stringify(key)}:${childKey}`);
            }
            return `{${parts.join(',')}}`;
        }
        finally {
            ancestors.delete(value);
        }
    }
    catch {
        return undefined;
    }
};
// HB-1004 addendum 226: instanceof runs getPrototypeOf on the
// value, which throws afresh on a revoked proxy — inside a
// catch or classifier that exists to produce the structured
// verdict, the raw TypeError replaced it.
const isKernelErrorValue = (err) => {
    try {
        return err instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 224: the same revoked-value guard for the
// SignalError and transient-family questions the send/receive
// classifiers ask — a host provider throwing a revoked proxy
// made `instanceof` throw afresh inside the classification,
// replacing the structured verdict it exists to produce.
const isSignalErrorValue = (err) => {
    try {
        return err instanceof errors_js_1.SignalError;
    }
    catch {
        return false;
    }
};
const isTransientErrorValue = (err) => {
    try {
        return err instanceof errors_js_1.TransportError || err instanceof errors_js_1.SessionError || err instanceof errors_js_1.SignalError;
    }
    catch {
        return false;
    }
};
/**
 * A MAC failure the provider classified into the validation
 * family (HB-609 addendum 79): the in-tree provider maps a
 * MAC failure on a known or fresh receiving chain, a pre-key
 * envelope's inner MAC, and a group ciphertext that does not
 * decrypt under its derived message key onto
 * 'signal/invalid-ciphertext' (addenda 35/40/41 and the
 * group arm of addendum 28). The code alone does not name
 * the MAC class — the same code carries the closed-chain,
 * version-byte and envelope-shape verdicts (addenda 22/30/80)
 * that must never escalate — so the provider's MAC wording
 * is the discriminator, the same evidence style
 * isNoSessionSignalError already relies on. A single MAC
 * failure is indistinguishable from transit corruption; a
 * consecutive run of them is the signature of a stored
 * chain that has diverged from the peer's, which the
 * validation branch used to wedge forever.
 */
const isMacValidationFailure = (err) => {
    if (errorCodeOf(err) !== 'signal/invalid-ciphertext') {
        return false;
    }
    const message = safeErrorMessage(err);
    return (message.includes('fails its MAC') ||
        message.includes('fails its inner MAC') ||
        message.includes('does not decrypt under the derived message key'));
};
const errorCodeOf = (err) => {
    // HB-1004 addenda 108/109: read the code defensively — a
    // throwing code getter escaped this classifier raw and
    // silenced the receipt-failed/commit-failed events it feeds.
    if (isKernelErrorValue(err)) {
        return (0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/unknown-error';
    }
    return 'messages/unknown-error';
};
const isPermanent = (err) => {
    if (isKernelErrorValue(err)) {
        // HB-1004 addendum 109: pin the code once, read safely —
        // re-reading a flipping/throwing code getter classified
        // one failure under several codes at once.
        const code = (0, safe_render_js_1.safeErrorCode)(err);
        if (code === undefined) {
            return false;
        }
        return (code.startsWith('content/') ||
            code === 'messages/no-session' ||
            // The credentials verdict (HB-790 addenda 3 + 6):
            // unreadable host credentials do not recover inside
            // one send's retry budget — retrying only re-reads
            // the same broken credentials before the identical
            // refusal. The host retries once they recover.
            code === 'messages/no-credentials' ||
            code === 'messages/lock-timeout' ||
            code === 'messages/invalid-input' ||
            // A caller-supplied bundle that fails validation
            // (HB-932): the bundle is deterministic input — the
            // same bytes fail signature/shape validation on every
            // attempt — so retrying it only burns the send budget
            // (and, on the group path, re-verifies the same curve
            // signatures up to fifteen times) before producing
            // the identical refusal.
            code === 'signal/invalid-bundle' ||
            // A builder refusal from the protobuf writer
            // (HB-960 + addendum 1): 'session/bad-protobuf-value'
            // is raised for caller-determined content only — an
            // invalid viewOnce enum reaching the field table, or a
            // single field over the writer's byte cap. The same
            // input fails identically on every attempt, so the
            // code is permanent here, not a transient session
            // failure to burn the whole retry budget on.
            code === 'session/bad-protobuf-value' ||
            // A corrupt persisted holder record (HB-1044
            // addendum 2): the stored bytes fail validation on
            // every load, so retrying inside one send only
            // re-reads the same corrupt record — and the send
            // must fail closed rather than proceed without a
            // departure baseline. The malformed-snapshot
            // refusal is the same deterministic verdict at the
            // messages boundary.
            code === 'signal/corrupt-sender-key-state' ||
            code === 'messages/invalid-holders-snapshot');
    }
    return false;
};
/**
 * Caller-input errors raised BEFORE any frame exists (HB-809
 * family + HB-932): the content builder's `content/*` refusals,
 * the identity layer's `identity/*` outbound-input refusals, the
 * group-members gate, and an invalid caller-supplied bundle.
 * None of these is a delivery failure — no frame was ever built,
 * let alone sent — so none may be recorded as a dead letter; the
 * caller already holds the structured error and fixes its input.
 */
const isCallerInputPreFrameError = (err) => {
    const code = errorCodeOf(err);
    return (code.startsWith('content/') ||
        code.startsWith('identity/') ||
        code === 'messages/group-members-required' ||
        // HB-809 addendum 5: the fan-out binding refusals
        // raise 'messages/invalid-input' inside sendOnce
        // when a head check was deferred (credentials
        // unreadable at the head, recovered by sendOnce) —
        // every invalid-input this path raises is a
        // pre-frame caller refusal (bindings, audience and
        // member shapes are all judged before any frame is
        // built), so it takes the same no-dead-letter
        // treatment as the head refusals.
        code === 'messages/invalid-input' ||
        code === 'signal/invalid-bundle' ||
        // The protobuf builder's deterministic refusal
        // (HB-960 + addendum 1): the frame was never built
        // because the caller's content itself is unencodable,
        // so it is a caller-input error, not a delivery failure.
        code === 'session/bad-protobuf-value');
};
const isTransient = (err) => isTransientErrorValue(err);
/**
 * True only for a SignalError that genuinely means "no session
 * exists" (HB-704): the engine has no dedicated code for it — the
 * provider wraps the engine's 'No session record' failure as
 * 'signal/encrypt-failed' — so the message is the evidence, with a
 * 'no-session' code accepted as well. Every other SignalError
 * (lock-timeout, corrupt-session, a generic encrypt failure, …) is
 * a transient signal failure and must flow into the retry budgets
 * as itself, never be re-labelled 'messages/no-session' permanent.
 */
const isNoSessionSignalError = (err) => isSignalErrorValue(err) &&
    (((0, safe_render_js_1.safeErrorCode)(err) ?? '').includes('no-session') || /no sessions?\b/i.test(safeErrorMessage(err)));
/**
 * True for the deterministic load-phase session failure
 * (HB-636 addendum 14): a stored session record that fails the
 * load-time shape guard throws 'signal/corrupt-session' on EVERY
 * encrypt, forever — no pre-key message can self-heal past it,
 * because the load throws before any session rebuild. The receive
 * side already escalates this family at the first failure
 * (HB-636 addendum 1, DECRYPT_CORRUPT_KEY_CODES); the send side
 * mirrors it: reset the peer (the corrupt record is unusable by
 * definition; resetPeer preserves group sender-key state by
 * contract) and fail fast as 'messages/no-session' instead of
 * burning the whole send retry budget on an identical failure.
 */
const isCorruptSessionSignalError = (err) => isSignalErrorValue(err) && (0, safe_render_js_1.safeErrorCode)(err) === 'signal/corrupt-session';
/**
 * Failure codes of a retry-receipt re-send that prove no frame ever
 * left (HB-614 addendum 2): the lock was never acquired, the input
 * or the addressing was refused, the service was disposed, or there
 * is no session to encrypt under. A re-send that fails this way did
 * not consume anything, so it must not consume the retry cap
 * either; content/* refusals from the builder are pre-frame by
 * construction and are recognised by their prefix at the call site.
 */
const PRE_SEND_FAILURE_CODES = new Set([
    'messages/no-session',
    'messages/lock-timeout',
    'messages/invalid-input',
    'messages/disposed',
    'messages/group-members-required',
    // The backoff wait between attempts threw (HB-614 addendum
    // 11): the failure happened BEFORE the next attempt built any
    // frame, so it is pre-send by the definition above — leaving it
    // out burned one retry-cap unit and kept a dead letter for a
    // re-send that never ran.
    'messages/backoff-failed',
    // The addressing was refused because the target's address
    // forms changed under the send (HB-556 addenda 3 + 5): no
    // frame left, exactly like the lock-timeout refusal above.
    'messages/address-changed',
    // The group send was refused before any frame left because
    // the host credentials could not be read (HB-790 addendum
    // 3): no frame left either, so a retry-receipt re-send that
    // fails this way must not consume the retry cap.
    'messages/no-credentials'
]);
const isPreSendFailure = (code) => PRE_SEND_FAILURE_CODES.has(code) || code.startsWith('content/');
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
/**
 * The true byte length of a Uint8Array (HB-1004 addendum 70):
 * an own `byteLength` data property shadows the prototype
 * accessor, so length checks that trust `value.byteLength`
 * validate the claim while iteration/copying uses the real
 * length. Read through the typed-array prototype getter.
 */
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
const actualByteLength = (value) => {
    try {
        return typedArrayByteLength !== undefined
            ? typedArrayByteLength.call(value)
            : new Uint8Array(value).byteLength;
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 82: stringifying a foreign error can itself
// throw (a throwing message getter, a hostile toString) — inside a
// failure-capture catch that raw throw replaced the structured
// failure being recorded. Render defensively and cap the text.
const safeErrorMessage = (error) => {
    try {
        const text = error instanceof Error ? error.message : String(error);
        return typeof text === 'string' ? text.slice(0, 512) : 'unknown error';
    }
    catch {
        return 'unknown error';
    }
};
/** Read a big-endian byte array back into a number; undefined when it is not a byte array of 1..6 bytes. */
const uintFromBytesBE = (value) => {
    if (!(value instanceof Uint8Array) || actualByteLength(value) === 0 || actualByteLength(value) > 6) {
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
    if (actualByteLength(value) === 32) {
        return new Uint8Array(value);
    }
    if (actualByteLength(value) === 33 && value[0] === 5) {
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
    let out;
    if (actualByteLength(value) === 33 && value[0] === 5) {
        out = new Uint8Array(value);
    }
    else if (actualByteLength(value) === 32) {
        out = new Uint8Array(33);
        out[0] = 5;
        out.set(value, 1);
    }
    if (out === undefined) {
        return undefined;
    }
    // HB-614 addendum 17: the all-zero point is not a curve
    // public key — the parser handed it to the engine, whose
    // verification refusal burned counted injection budget
    // and suppressed the stale-registration reset. Refuse
    // it here, like every other public-key boundary.
    if (out.subarray(1).every((byte) => byte === 0)) {
        return undefined;
    }
    return out;
};
/** A key id that fits the retry-receipt 3-byte id form. Zero is not a key id (HB-614 addendum 13): the signal engine rejects signed/one-time pre-key id 0, so a parser that accepts it builds a bundle the engine will refuse — after the bundle has already suppressed the stale-registration reset and burned counted injection budget. Parser and engine ranges must agree. */
const isKeyId = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 0xff_ff_ff;
/**
 * Bounded node children (HB-982 addendum 13): stop reading the
 * content array once `cap` object children are collected —
 * filtering a 100,000-entry content array in full before a
 * slice(0, cap) read every element getter for nothing.
 */
const nodeChildrenBounded = (node, cap) => {
    // HB-1004 addendum 81: a throwing content/tag getter used to
    // kill the stanza (receipt/mediaretry updates vanished with
    // no event). An unreadable node or child counts as absent.
    let content;
    try {
        content = node.content;
    }
    catch {
        return [];
    }
    if (!Array.isArray(content)) {
        return [];
    }
    const children = [];
    // HB-982 addendum 46: count EVERY entry examined, non-objects
    // included — the cap used to count only collected object
    // children, so 200.000 null entries were walked whole before
    // a valid child behind them was reached.
    let examined = 0;
    try {
        for (const child of content) {
            examined += 1;
            if (examined > MAX_NODE_CHILDREN_EXAMINED) {
                break;
            }
            if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
                try {
                    void child.tag;
                }
                catch {
                    continue;
                }
                children.push(child);
                if (children.length >= cap) {
                    break;
                }
            }
        }
    }
    catch {
        // A hostile content iterator ends the walk with what was read.
    }
    return children;
};
/**
 * Children carrying one of the named tags (HB-982 addendum 59):
 * the cap counts only tag-matching children — capping the raw
 * child scan first let junk siblings shadow the <keys> or
 * <registration> child behind them, so a valid bundle tail was
 * never reached. The walk stops as soon as the cap fills, and
 * a separate examined budget bounds how much junk it reads
 * through (the bundle levels keep the tight budget the
 * addendum-20 read bound established).
 */
const nodeChildrenByTag = (node, tags, cap, examinedCap = MAX_NODE_CHILDREN_EXAMINED) => {
    let content;
    try {
        content = node.content;
    }
    catch {
        return [];
    }
    if (!Array.isArray(content)) {
        return [];
    }
    const children = [];
    let examined = 0;
    try {
        for (const child of content) {
            examined += 1;
            if (examined > examinedCap) {
                break;
            }
            // HB-975 addendum 40/46: an array carrying node
            // properties is no node — it decrypted and
            // committed as an <enc> child and injected as a
            // <keys> bundle child.
            if (child === null || typeof child !== 'object' || Array.isArray(child)) {
                continue;
            }
            let tag;
            try {
                tag = child.tag;
            }
            catch {
                continue;
            }
            if (typeof tag === 'string' && tags.has(tag)) {
                // HB-1004 addendum 168: hand back a pinned
                // snapshot, never the live child — the bundle
                // parser re-read tag and content past this
                // filter (child.tag again in its candidate
                // filters, signatureNode.content four times
                // across instanceof/length/every/copy), so a
                // getter flipping between reads validated one
                // value and injected another: an all-zero
                // signature the shape check had just refused
                // was injected, and a valid <keys> whose tag
                // flipped after the filter was dropped whole.
                // Tag, attrs and content are each read exactly
                // once here; a content or attrs getter that
                // throws pins as absent, exactly as an
                // unreadable child already counted.
                let pinnedContent;
                try {
                    pinnedContent = child.content;
                }
                catch {
                    pinnedContent = undefined;
                }
                let pinnedAttrs;
                try {
                    pinnedAttrs = child.attrs;
                }
                catch {
                    pinnedAttrs = {};
                }
                children.push({
                    tag,
                    attrs: pinnedAttrs !== null && typeof pinnedAttrs === 'object' && !Array.isArray(pinnedAttrs) ? pinnedAttrs : {},
                    ...(pinnedContent !== undefined ? { content: pinnedContent } : {})
                });
                if (children.length >= cap) {
                    break;
                }
            }
        }
    }
    catch {
        // A hostile content iterator ends the walk with what was read.
    }
    return children;
};
/** Examined budget for one retry-bundle level (HB-982 addendum 59): twice the 64-child matching cap, so junk siblings cannot shadow a valid tail yet the scan stays tight. */
const MAX_BUNDLE_CHILDREN_EXAMINED = 128;
/** Examined budget for recovery-bundle one-time pre-key candidates (HB-982 addendum 76): the candidate walk tried every entry of a host list unbounded — 200.000 invalid candidates were read whole before the valid tail. Twice the bundle-level budget, so a broken head still cannot shadow a valid candidate near it. */
const MAX_RECOVERY_PREKEYS_EXAMINED = 256;
const PARTICIPANTS_TAGS = new Set(['participants']);
const RMR_TAGS = new Set(['rmr']);
const REGISTRATION_TAGS = new Set(['registration']);
const BUNDLE_TAGS = new Set(['registration', 'keys']);
const BUNDLE_KEYS_TAGS = new Set(['type', 'identity', 'skey', 'prekey', 'key']);
const BUNDLE_SKEY_TAGS = new Set(['id', 'value', 'signature']);
const BUNDLE_PREKEY_TAGS = new Set(['id', 'value']);
/**
 * One stanza attribute, read exactly once and pinned
 * (HB-1004 addendum 63): the typeof-check-then-read pattern
 * read a getter-backed attribute two or three times, so a
 * flip between reads (peer JID, then 42) threw a raw
 * TypeError out of the receive/retry gates and the stanza
 * vanished with no event. A throwing or non-string attribute
 * is simply absent.
 */
const attrString = (node, name) => {
    try {
        const value = node.attrs?.[name];
        return typeof value === 'string' ? value : undefined;
    }
    catch {
        return undefined;
    }
};
/**
 * HB-1004 addendum 81: one guarded snapshot of a stanza's
 * children — a throwing content getter (or hostile iterator)
 * reads as no children, so the stanza reaches its structured
 * no-enc-node verdict instead of dying silently.
 */
const safeNodeChildren = (node) => {
    let content;
    try {
        content = node.content;
    }
    catch {
        return [];
    }
    if (!Array.isArray(content)) {
        return [];
    }
    const children = [];
    // HB-982 addendum 46: the snapshot walk is examined-capped —
    // copying a 200.000-entry content array whole (every element
    // getter read) fed the bot/enc scan behind it. Entries past
    // the budget are not materialised; the scans that consume
    // this snapshot cap their own work far below it.
    try {
        for (const child of content) {
            if (children.length >= MAX_NODE_CHILDREN_EXAMINED) {
                break;
            }
            children.push(child);
        }
    }
    catch {
        // Keep what was read before the iterator failed.
    }
    return children;
};
/** attrString plus the identifier predicate: blank or whitespace/control-bearing is absent (HB-1018 addenda 21/27). HB-982 addendum 32: overlong values are absent too — a 1.000.000-char receipt participant was forwarded whole. */
const MAX_CLEAN_ATTR_LENGTH = 1024;
const cleanAttrString = (node, name) => {
    const value = attrString(node, name);
    return value !== undefined && value.length <= MAX_CLEAN_ATTR_LENGTH && value.trim().length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) ? value : undefined;
};
/**
 * Shape validation for a caller-supplied group member list
 * (HB-762): when present it must be an array whose every entry is a
 * non-empty string JID. Anything else is a caller input error and
 * is refused with the structured invalid-input error, never a raw
 * TypeError from the distribution path's member dereferences.
 */
/**
 * Validate one encrypt provider result before it reaches a stanza
 * (HB-1011): a host provider answering a kind outside
 * CiphertextKind, or a string/empty/missing body, used to ship
 * verbatim as <enc> while the send committed as delivered — and
 * a distribution member was recorded delivered forever. The
 * body is copied so a provider mutating its buffer after the
 * await cannot rewrite the frame. Malformed results fail with
 * the same structured encrypt-failed verdict as a missing one.
 */
const validatedCiphertext = (result, allowedKinds) => {
    // HB-975 addendum 47: an array is not a ciphertext result
    // record, even when it carries kind/body properties.
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new errors_js_1.SignalError('encrypt-failed', 'encryption produced no result object');
    }
    const record = result;
    const kind = record['kind'];
    const body = record['body'];
    if (typeof kind !== 'string' || !allowedKinds.includes(kind)) {
        throw new errors_js_1.SignalError('encrypt-failed', `encryption produced an unrecorded ciphertext kind "${(0, errors_js_1.safeStringify)(kind)}"`, {
            kind: (0, errors_js_1.safeStringify)(kind)
        });
    }
    // HB-1004 addendum 78: intrinsic length — a shadowed claim let
    // an actually-empty body frame as an empty <enc> child.
    if (!(body instanceof Uint8Array) || actualByteLength(body) === 0) {
        throw new errors_js_1.SignalError('encrypt-failed', 'encryption produced an empty or non-byte ciphertext body', {
            kind: kind
        });
    }
    return { kind: kind, body: new Uint8Array(body) };
};
const validatedGroupCiphertext = (result) => {
    if (!(result instanceof Uint8Array) || actualByteLength(result) === 0) {
        throw new errors_js_1.SignalError('encrypt-failed', 'group encryption produced an empty or non-byte ciphertext body');
    }
    return new Uint8Array(result);
};
const validatedGroupSession = (result) => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new errors_js_1.SignalError('encrypt-failed', 'group session creation produced no result object');
    }
    const record = result;
    const distributionMessage = record['distributionMessage'];
    const keyId = record['keyId'];
    if (!(distributionMessage instanceof Uint8Array) || actualByteLength(distributionMessage) === 0) {
        throw new errors_js_1.SignalError('encrypt-failed', 'group session creation produced an empty or non-byte distribution message');
    }
    if (typeof keyId !== 'number' || !Number.isSafeInteger(keyId) || keyId < 0) {
        throw new errors_js_1.SignalError('encrypt-failed', 'group session creation produced an invalid key id');
    }
    return { distributionMessage: new Uint8Array(distributionMessage), keyId };
};
/**
 * Address-domain bindings (HB-688 addendum 1 family): classifyAddress
 * names the domain, but every ghost-address fix in this batch also
 * needs the user part's shape — a user address is decimal digits, a
 * group id is digits (optionally the creator-timestamp pair), a
 * channel id is digits, and the one named broadcast is `status`.
 * Anything else is an address no session, store key or receipt may
 * be minted for.
 */
const DIGIT_USER_PART = /^\d+$/;
/**
 * HB-849 addendum 12: the digit bindings below carried no
 * length cap — a 200-digit userpart passed every binding
 * and rode out verbatim as a receipt identity no
 * canonical lookup could name (every sibling binding
 * caps the segment at 32 digits). The cap counts
 * significant digits: leading zeros strip first, exactly
 * as canonicalReceiptAddress canonicalises at emit, so a
 * leading-zero spelling still binds and emits canonical.
 */
const isCappedDigitSegment = (segment) => DIGIT_USER_PART.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
const isUserAddress = (jid) => {
    const kind = (0, identity_js_1.classifyAddress)(jid);
    return kind === 'user-pn' || kind === 'user-lid';
};
const isDigitUserAddress = (jid) => {
    if (!isUserAddress(jid)) {
        return false;
    }
    const parsed = (0, jid_js_1.parseJid)(jid);
    return parsed !== undefined && isCappedDigitSegment(parsed.user);
};
const isKnownChatAddress = (jid) => (0, identity_js_1.classifyAddress)(jid) !== 'other';
/**
 * The interop address form is a recorded chat domain of its own
 * (spec/wire-codec.md section 9.4): classifyAddress folds it into
 * 'other', but an interop peer holds a real session and its
 * traffic commits through this same pipeline — the binding
 * recognises the recorded shape (digit user under an integrator
 * prefix) instead of refusing it with the foreign domains.
 */
const isInteropChatAddress = (jid) => {
    const parsed = (0, interop_js_1.parseInteropJid)(jid);
    return parsed !== undefined && isCappedDigitSegment(parsed.user);
};
const isDigitChatAddress = (jid) => {
    if (isInteropChatAddress(jid)) {
        return true;
    }
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        return false;
    }
    switch ((0, identity_js_1.classifyAddress)(jid)) {
        case 'user-pn':
        case 'user-lid':
        case 'newsletter':
            return isCappedDigitSegment(parsed.user);
        case 'group': {
            const segments = parsed.user.split('-');
            return segments.length <= 2 && segments.every(isCappedDigitSegment);
        }
        case 'broadcast':
            return parsed.user === 'status' || isCappedDigitSegment(parsed.user);
        default:
            return false;
    }
};
/**
 * HB-795 addendum 37: the canonical chat address a
 * readMessages caller names, or undefined when the
 * spelling names no recorded chat. The lookup and the
 * wire receipt used to key on the caller's verbatim
 * spelling, so a leading-zero or device spelling of the
 * same chat silently missed the record committed under
 * its canonical id, and a ghost domain resolved as a
 * silent 0. The binding mirrors the chats layer's chat
 * binding: a recorded chat domain (user, group, channel,
 * broadcast and interop forms) with a canonical decimal
 * userpart — each segment canonicalises (device and
 * leading zeros drop) and must then fit the 32-digit
 * segment cap. A bare digit string keys as its
 * phone-number chat.
 */
const canonicalReadChatSegment = (segment) => {
    if (!DIGIT_USER_PART.test(segment)) {
        return undefined;
    }
    const canonical = segment.replace(/^0+(?=\d)/, '');
    return /^(?:0|[1-9][0-9]{0,31})$/.test(canonical) ? canonical : undefined;
};
const canonicalReadChatId = (value) => {
    const interop = (0, interop_js_1.parseInteropJid)(value);
    if (interop !== undefined) {
        const user = canonicalReadChatSegment(interop.user);
        return user === undefined ? undefined : `${interop.integrator}-${user}@${interop.server}`;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        const bare = canonicalReadChatSegment(value);
        return bare === undefined ? undefined : `${bare}@s.whatsapp.net`;
    }
    const segments = parsed.user.split('-');
    switch ((0, identity_js_1.classifyAddress)(value)) {
        case 'user-pn':
        case 'user-lid':
        case 'newsletter': {
            const user = segments.length === 1 ? canonicalReadChatSegment(segments[0]) : undefined;
            return user === undefined ? undefined : `${user}@${parsed.server}`;
        }
        case 'group': {
            if (segments.length > 2) {
                return undefined;
            }
            const canonical = segments.map(canonicalReadChatSegment);
            return canonical.some((segment) => segment === undefined) ? undefined : `${canonical.join('-')}@g.us`;
        }
        case 'broadcast': {
            if (parsed.user === 'status') {
                return 'status@broadcast';
            }
            const user = segments.length === 1 ? canonicalReadChatSegment(segments[0]) : undefined;
            return user === undefined ? undefined : `${user}@broadcast`;
        }
        default:
            return undefined;
    }
};
/**
 * HB-795 addendum 34: one receipt identity, several
 * spellings (device suffix, leading zeros) — the receipt
 * emit and its dedupe keyed on the verbatim string, so the
 * same member twice spelled earned two receipts under
 * ghost identities no canonical lookup could match. The
 * canonical spelling drops the device and the leading
 * zeros (per hyphen segment for group ids); the named
 * broadcast keeps its name. Callers bind the address
 * first (isDigitChatAddress / isDigitUserAddress), so the
 * segments here are decimal or the one recorded name.
 */
const canonicalReceiptAddress = (jid) => {
    const interop = (0, interop_js_1.parseInteropJid)(jid);
    if (interop !== undefined) {
        return `${interop.integrator}-${interop.user.replace(/^0+(?=\d)/, '')}@${interop.server}`;
    }
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        return jid;
    }
    if (parsed.user === 'status' && parsed.server === 'broadcast') {
        return 'status@broadcast';
    }
    const user = parsed.user
        .split('-')
        .map((segment) => segment.replace(/^0+(?=\d)/, ''))
        .join('-');
    return `${user}@${parsed.server}`;
};
/** Receipt types the wire record carries (HB-723 addendum 1): an unrecorded type is omitted, never echoed verbatim. */
const RECORDED_RECEIPT_TYPES = new Set(['read', 'read-self', 'played', 'played-self', 'sender', 'retry', 'mediaretry']);
const assertValidGroupMembers = (members) => {
    if (!isArrayValue(members)) {
        throw new errors_js_1.KernelError('messages/invalid-input', 'send option groupMembers must be an array of member JIDs when supplied', {
            groupMembersType: typeof members
        });
    }
    // HB-982 addendum 60: the cap counts unique validated
    // members — counting raw entries first refused a list of
    // 257 copies of one member although the distribution set
    // never grows. A separate examined budget keeps a lying
    // iterator bounded (HB-970 addendum 1: the refusal still
    // lands during the iteration, not after a full walk).
    const seenMembers = new Set();
    let examinedMembers = 0;
    for (const member of members) {
        examinedMembers++;
        if (examinedMembers > MAX_GROUP_MEMBERS * 64) {
            throw new errors_js_1.KernelError('messages/invalid-input', `send option groupMembers must contain at most ${MAX_GROUP_MEMBERS} members`, {
                memberCount: examinedMembers
            });
        }
        // HB-1018 addendum 1: a whitespace-bearing member is no
        // address either — the length-only guard distributed the
        // sender key to a ghost peer named ' '.
        // HB-982 addendum 28: the member STRING is capped too, not
        // only the list count.
        if (typeof member !== 'string' || member.length === 0 || member.length > MAX_CALLER_STRING_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(member)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send option groupMembers must contain only non-empty string JIDs', {
                memberType: typeof member
            });
        }
        // HB-762 addendum 1: a member outside the user domains
        // (a channel, the group itself, a foreign domain) still
        // received the sender-key distribution — encrypted under
        // the domain-stripped peer id, which collides with the
        // session space of a real user carrying the same digits.
        // Only a digit user address may be distributed to.
        if (!isDigitUserAddress(member)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send option groupMembers must contain only user JIDs', {
                memberType: typeof member
            });
        }
        if (seenMembers.has(member)) {
            continue;
        }
        if (seenMembers.size >= MAX_GROUP_MEMBERS) {
            throw new errors_js_1.KernelError('messages/invalid-input', `send option groupMembers must contain at most ${MAX_GROUP_MEMBERS} members`, {
                memberCount: seenMembers.size + 1
            });
        }
        seenMembers.add(member);
    }
};
/** Content kinds whose slot carries a media descriptor (mirrors the media scope recorded in content.ts). */
const SEND_MEDIA_KINDS = new Set(['image', 'video', 'audio', 'document', 'sticker']);
/**
 * Composite kinds whose nested slots carry media descriptors the
 * HB-973 check must also reach (addendum 1): the sound sticker
 * nests a sticker and an audio descriptor, and a product nests its
 * image. Each entry maps a nested slot name to the media kind its
 * refusal is reported under.
 */
const NESTED_MEDIA_SLOTS = {
    stickerAudio: [
        ['sticker', 'sticker'],
        ['audio', 'audio']
    ],
    product: [['image', 'image']]
};
/**
 * One media slot's HB-973 verdict: a slot carrying neither a
 * 32-byte mediaKey nor the plaintext hash pair (fileSha256 equal
 * to fileEncSha256, the HB-724 unencrypted case) can never be
 * decrypted by any peer. A slot that is not a readable record is
 * left for the encoder's own structural verdicts, exactly like
 * the other value-level failures.
 */
const assertMediaSlotSendable = (slot, kind) => {
    if (slot === null || typeof slot !== 'object') {
        return;
    }
    // HB-1004 addendum 152: the slot reads are guarded and the
    // byte gates read the intrinsic length — a Proxy-wrapped
    // 1-byte mediaKey claiming 32 passed this HB-973 gate, so
    // keyless media recorded the false success the gate exists
    // to refuse, and a throwing mediaKey getter escaped raw
    // from the send path. An unreadable field counts as
    // absent, so the gate refuses below.
    const record = slot;
    const read = (key) => {
        try {
            return record[key];
        }
        catch {
            return undefined;
        }
    };
    const mediaKey = read('mediaKey');
    if (mediaKey instanceof Uint8Array && (0, safe_render_js_1.intrinsicByteLength)(mediaKey) === 32) {
        return;
    }
    const plain = read('fileSha256');
    const enc = read('fileEncSha256');
    if (plain instanceof Uint8Array && enc instanceof Uint8Array && (0, safe_render_js_1.intrinsicByteLength)(plain) === 32 && (0, safe_render_js_1.intrinsicByteLength)(enc) === 32) {
        let equal = true;
        for (let index = 0; index < 32; index += 1) {
            if (plain[index] !== enc[index]) {
                equal = false;
                break;
            }
        }
        if (equal) {
            return;
        }
    }
    throw new errors_js_1.KernelError('messages/invalid-input', 'send refuses media content with no 32-byte mediaKey and no plaintext hash pair: no peer could ever decrypt it', {
        kind
    });
};
/**
 * HB-973: a generated media content whose slot carries neither a
 * 32-byte mediaKey nor the plaintext hash pair (fileSha256 equal to
 * fileEncSha256, the HB-724 unencrypted case) can never be decrypted
 * by any peer — the key exists nowhere — yet it used to encode,
 * send and record as a success. The check lives here, on the
 * generate path only: relay keeps its fidelity by design.
 * Addendum 1: the refusal also reaches the media nested inside a
 * composite kind (NESTED_MEDIA_SLOTS) — a keyless non-plaintext
 * sticker or audio half of a sound sticker, or a product's image,
 * encodes and sends exactly like a top-level slot, so it recorded
 * the same false success.
 */
const assertSendableMediaAtDepth = (content, depth) => {
    // The encoder caps content nesting at 32 levels and refuses
    // beyond it with its own structured verdict; mirroring the cap
    // here keeps a cyclic forward chain from recursing forever in
    // this gate before the encoder ever runs.
    if (depth > 32) {
        return;
    }
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    const record = content;
    // HB-1004 addendum 152: the walk's record reads are guarded
    // — a throwing slot getter escaped raw from the send path
    // before the gate could judge. An unreadable slot is left
    // for the encoder's own structural verdicts, exactly like
    // a slot that is not a readable record.
    const read = (holder, key) => {
        try {
            return holder[key];
        }
        catch {
            return undefined;
        }
    };
    if (SEND_MEDIA_KINDS.has(kind)) {
        assertMediaSlotSendable(read(record, kind), kind);
        return;
    }
    // HB-973 addendum 4: a forward encodes its inner content
    // recursively, so keyless non-plaintext media inside it (even
    // nested through further forwards or a composite kind) records
    // the same false success as a top-level slot.
    if (kind === 'forward') {
        const forward = read(record, 'forward');
        if (forward !== null && typeof forward === 'object' && !Array.isArray(forward)) {
            const inner = read(forward, 'content');
            if (inner !== null && typeof inner === 'object') {
                assertSendableMediaAtDepth(inner, depth + 1);
            }
        }
        return;
    }
    // HB-973 addendum 2: a custom-image chat wallpaper carries its
    // own media descriptor (directPath plus the optional mediaKey /
    // hash pair) outside the media core, so the same keyless
    // non-plaintext verdict applies to the wallpaper slot itself.
    if (kind === 'chatTheme') {
        const theme = read(record, 'chatTheme');
        if (theme !== null && typeof theme === 'object' && !Array.isArray(theme)) {
            const wallpaper = read(theme, 'wallpaper');
            if (wallpaper !== null &&
                typeof wallpaper === 'object' &&
                !Array.isArray(wallpaper) &&
                read(wallpaper, 'kind') === 'customImage') {
                assertMediaSlotSendable(wallpaper, 'chatTheme');
            }
        }
        return;
    }
    const nested = NESTED_MEDIA_SLOTS[kind];
    if (nested === undefined) {
        return;
    }
    const composite = read(record, kind);
    if (composite === null || typeof composite !== 'object') {
        return;
    }
    const compositeRecord = composite;
    for (const [slotName, slotKind] of nested) {
        assertMediaSlotSendable(read(compositeRecord, slotName), slotKind);
    }
};
/**
 * The HB-973 gate, shared with the other generate surfaces that
 * encode content without passing through send() (HB-973 addendum
 * 3: channel status posting). Exported for those in-tree callers;
 * relay paths deliberately never call it.
 */
const assertSendableMedia = (content) => {
    assertSendableMediaAtDepth(content, 0);
};
exports.assertSendableMedia = assertSendableMedia;
/**
 * The bare peer name for a JID: its user part, device-stripped.
 * This is the cross-form bookkeeping identity (dedup keys, lock
 * forms, queue keys, retry budgets): every spelling of one peer
 * account — bare, device form, linked alternate — names the same
 * account there, and splitting those keys per device would break
 * the cross-form guarantees of HB-556 addendum 4, HB-627
 * addendum 6 and HB-1042. Session addressing does NOT use this
 * form; see sessionPeerIdFromJid (HB-1045).
 */
const peerIdFromJid = (jid) => {
    const at = jid.lastIndexOf('@');
    const userPart = at > 0 ? jid.slice(0, at) : jid;
    const colon = userPart.lastIndexOf(':');
    return colon > 0 ? userPart.slice(0, colon) : userPart;
};
exports.peerIdFromJid = peerIdFromJid;
/**
 * The device index a JID carries (HB-1045): the decimal suffix
 * after the user part's colon, normalised through Number so
 * ':05' and ':5' name one device. The bare form is the primary
 * device, index 0 — the same device an explicit ':0' names, so
 * the two spellings share one session slot. A suffix the signal
 * layer cannot key (non-decimal, or past its 0..255 device
 * range) answers undefined: no real device address carries one,
 * and the session derivation below then keeps the legacy bare
 * name instead of minting an address the provider must refuse.
 */
const deviceIndexOf = (jid) => {
    const at = jid.lastIndexOf('@');
    const userPart = at > 0 ? jid.slice(0, at) : jid;
    const colon = userPart.lastIndexOf(':');
    if (colon <= 0) {
        return 0;
    }
    const deviceText = userPart.slice(colon + 1);
    if (!/^\d+$/.test(deviceText)) {
        return undefined;
    }
    const device = Number(deviceText);
    return Number.isSafeInteger(device) && device <= 255 ? device : undefined;
};
/** One session peer id from a bare peer name and a device index (HB-1045); an unkeyable device keeps the legacy bare name. */
const sessionPeerIdOfName = (name, device) => device === undefined ? name : `${name}.${device}`;
/**
 * The signal session peer id for a JID (HB-1045): `name.device`,
 * preserving the device the bare peer name strips. Every device
 * of a peer holds its own identity and session, and the provider
 * keys sessions and identity pins per `name.device` — deriving
 * the bare name here collapsed a companion device's pre-key
 * message into the primary device's slot, where the trust check
 * refused it, the failure counter escalated, and the recovery
 * reset deleted the healthy primary session; the companion then
 * pinned and the primary was refused in turn, so no session
 * survived while both devices were active. The bare JID form is
 * the primary device (`name.0`).
 */
const sessionPeerIdFromJid = (jid) => sessionPeerIdOfName((0, exports.peerIdFromJid)(jid), deviceIndexOf(jid));
exports.sessionPeerIdFromJid = sessionPeerIdFromJid;
/**
 * The pre-HB-1045 session slot for a peer name: the bare name
 * itself, which the provider reads as device 1. Sessions and
 * sender-key state established before the per-device derivation
 * sit in this slot, so the session lookups consult it as a
 * last-resort candidate when the per-device slot holds no state
 * — an in-flight chain keeps decrypting instead of being orphaned
 * by the re-keying.
 */
const legacySessionPeerIdOfName = (name) => name;
/** A JID re-spelled with another JID's device (HB-1045): the retry re-send targets the device that asked, under the stored chat's name and server. */
const withDeviceOfJid = (jid, deviceSource) => {
    const device = deviceIndexOf(deviceSource);
    if (device === undefined || device === deviceIndexOf(jid)) {
        return jid;
    }
    const at = jid.lastIndexOf('@');
    if (at <= 0) {
        return jid;
    }
    return device === 0 ? `${(0, exports.peerIdFromJid)(jid)}@${jid.slice(at + 1)}` : `${(0, exports.peerIdFromJid)(jid)}:${device}@${jid.slice(at + 1)}`;
};
/**
 * The device-stripped (bare) form of a JID, or undefined when the
 * JID carries no device part (HB-556 addendum 4): the identity map
 * stores its keys device-stripped, so the bare form names the SAME
 * peer account as its device form for lock, dedup and store
 * bookkeeping — a lock set that omits it lets a send to the device
 * form run concurrently with a send to the bare form. Session
 * addressing is per device since HB-1045; the bare form's role
 * here is the cross-form bookkeeping equivalence, not a session
 * slot.
 */
const deviceStrippedJid = (jid) => {
    const at = jid.lastIndexOf('@');
    if (at <= 0) {
        return undefined;
    }
    const bare = `${(0, exports.peerIdFromJid)(jid)}@${jid.slice(at + 1)}`;
    return bare !== jid ? bare : undefined;
};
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
/**
 * Attach settlement handlers to a host thenable and isolate
 * whatever its then() returns (HB-676 addendum 40): a foreign
 * then() may return a rejected promise, which Promise.resolve
 * assimilation alone discards as an unhandled rejection.
 * HB-676 addendum 80: the local one-level isolation settled
 * only the first returned thenable — a two-level thenable
 * (its then() returning a thenable whose own then() returns a
 * rejected promise) still orphaned the innermost rejection on
 * the onContent and receipt handoff paths. Adoption through
 * the kernel helper settles the return chain recursively;
 * the trailing swallow keeps a throwing settlement callback
 * from orphaning, exactly as the one-level shape did.
 */
const settleThenable = (result, onFulfilled, onRejected) => {
    void (0, thenable_js_1.adoptThenable)(result).then(onFulfilled, onRejected).then(undefined, () => { });
};
/**
 * Read a host result's `then` exactly once and pin it
 * (HB-676 addendum 114): the receipt handoff sites used to
 * pre-check `typeof result.then === 'function'` and then let
 * adoption read `then` a second time — a flipping getter
 * answered a function first and a non-function second, so
 * adoption resolved the plain value, the handoff was
 * confirmed, and the receipt/hist_sync dedup marks locked
 * in for a send that never settled. The pinned wrapper
 * carries the single read into adoption (the kernel's own
 * single-read discipline, HB-676 addendum 81) while the
 * delegate keeps the original receiver. A throwing getter
 * still throws here, inside the caller's own try.
 */
const pinnedThenableOf = (result) => {
    if (result === null || (typeof result !== 'object' && typeof result !== 'function')) {
        return undefined;
    }
    const then = result.then;
    if (typeof then !== 'function') {
        return undefined;
    }
    const pinned = then;
    const wrapper = {
        then: (onFulfilled, onRejected) => pinned.call(result, onFulfilled, onRejected)
    };
    return wrapper;
};
/**
 * Settle one host bus emit result (HB-676 addendum 80): emit
 * is typed void, so an async host bus is type-legal — its
 * rejected promise used to orphan at every busEmit site.
 * Adoption settles the result and its return chain; plain
 * (non-thenable) results settle trivially, and a throwing
 * `then` getter rejects the adopted promise into the swallow
 * instead of escaping the emit site raw.
 */
const settleEmitResult = (result) => {
    void (0, thenable_js_1.adoptThenable)(result).then(undefined, () => { });
};
/**
 * Wrap one bound signal method so its result is adopted
 * (HB-676 addenda 53/59/60/66/67/73): every signal call this
 * service awaits used to assimilate a foreign thenable natively,
 * discarding whatever its then() returned — a then() handing
 * back a rejected promise orphaned that rejection even when the
 * signal operation itself succeeded.
 */
const adoptSignalMethod = (fn) => (...args) => (0, thenable_js_1.adoptThenable)(fn(...args));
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
    // Bound snapshots of the host-supplied port/bus/store/signal
    // methods, captured once at construction (HB-1004 addenda
    // 23/40): validating one getter read and calling a later one
    // let a getter-backed host object swap a checked method for a
    // non-function after construction, surfacing as a raw TypeError
    // out of start() or the first stanza.
    portOnNode;
    portCredsFn;
    portSendNode;
    portSendNodeTracked;
    /** The port's iq query, snapshotted when offered (HB-1056): peer bundle fetches ride it. Absent on a port without query — session establishment then stays caller/receipt driven, exactly as before. */
    portQuery;
    /** Host device roster (HB-1057), snapshotted at construction like every other host callback. */
    deviceRosterFn;
    /** Device rosters noted through noteDevices (HB-1057), keyed by canonical peer name; bounded oldest-first. */
    deviceRosters = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_DEVICE_ROSTERS });
    /** Peer slots whose last bundle fetch failed, with the failure time (HB-1056): the fetch is not retried inside the TTL. */
    bundleFetchFailures = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_BUNDLE_FETCH_FAILURES });
    /** HB-1035 addendum 14: optional core app-state ports (key-share intake + history-commit resync trigger), snapshotted like every other port slot. */
    portNoteAppStateSyncKeyShare;
    portNoteHistorySyncCommitted;
    /** HB-1035 addendum 26: the core's app-state key-request subscription, snapshotted like the other app-state ports. */
    portOnAppStateKeyRequest;
    portIdentity;
    busOn;
    busEmit;
    // The same bound emit viewed with the service event map
    // (HB-1004 addendum 154): service-map sites used to read a
    // fresh `emit` off the bus per call, so a getter-backed
    // host bus threw past a landed commit and swallowed the
    // reaction announce and the content hook behind it.
    serviceBusEmit;
    storeUpsertFn;
    storeGetFn;
    storeGetInboundFn;
    signal;
    /**
     * Whether the host provider really implements peerSessionInfo
     * (HB-1039 addendum 1): the adopted stand-in answers undefined
     * either way, and the alternate-form fallback gate must tell
     * "the provider cannot introspect" from "no session stored" —
     * only the second is evidence about a fallback slot.
     */
    peerSessionInfoAvailable;
    sleep;
    lockTimeoutMs;
    lockAbandonMs;
    now;
    /**
     * Second retention tier for the bounded bookkeeping maps below
     * (HB-825, HB-826, HB-609 addendum 9, HB-614 addendum 10): a
     * capacity eviction from a primary map lands here instead of
     * vanishing, and every read consults both tiers, so a flood of
     * newer entries can no longer reset a retry cap, a bundle
     * budget, an escalation strike count, a parse-failure record or
     * a dedup key merely by outnumbering it. Each tier keeps its own
     * cap, so the total bound per collection is twice its documented
     * cap (invariant A) — eviction still happens, one tier later.
     */
    dedupEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    dedup = new bounded_map_js_1.BoundedMap({
        maxEntries: DEDUP_LIMIT,
        onEvict: (key) => {
            this.dedupEvicted.set(key, true);
        }
    });
    deadLetterList = [];
    /**
     * HB-1043 addendum 5: second retention tiers for the three
     * ack tables below, the HB-825 mirror pattern — a capacity
     * eviction lands here instead of vanishing, and every read
     * consults both tiers. Eviction from these tables is not
     * benign (a parked rejection lost mid-commit reads as a
     * false send success, a lost surfaced mark dead-letters
     * twice, a lost distribution tracking leaves a member
     * recorded as supplied), so a flood must outnumber both
     * tiers before any of those verdicts can be forgotten.
     */
    pendingAckRejectionsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_ACK_REJECTIONS });
    /** Error acks parked before their outbound commit landed (HB-1043): the ack handler parks first, then looks the record up, so a commit racing the ack either finds the parked rejection or leaves a record the lookup finds. Keyed by structured chat+id, one entry per address form. Addendum 5: only ids whose commit is in flight park (see ackCommitInFlight), so acks naming ids this service never sent cannot flood the table. */
    pendingAckRejections = new bounded_map_js_1.BoundedMap({
        maxEntries: MAX_ACK_REJECTIONS,
        onEvict: (key, value) => {
            this.pendingAckRejectionsEvicted.set(key, value);
        }
    });
    surfacedAckRejectionsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_ACK_REJECTIONS });
    /** Rejections already surfaced as event + dead letter (HB-1043), so a repeated ack for the same message never records twice. */
    surfacedAckRejections = new bounded_map_js_1.BoundedMap({
        maxEntries: MAX_ACK_REJECTIONS,
        onEvict: (key, value) => {
            this.surfacedAckRejectionsEvicted.set(key, value);
        }
    });
    /**
     * HB-1043 addendum 5: chat+id keys whose outbound commit
     * is in flight (frame flush through the commit point's
     * parked-rejection consumption), held as per-send tokens
     * so a stale generation's settle can never unregister a
     * fresh send under the same key. An error ack parks only
     * for these ids — the only window where no committed
     * record exists yet for the ack handler's lookup to
     * find. Entries delete as their commits settle, so the
     * map is bounded by concurrent sends, never by ack
     * traffic.
     */
    ackCommitInFlight = new Map();
    ackFlushCountsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_ACK_REJECTIONS });
    /**
     * Outbound flush counts per chat+id (HB-1043 addendum 4):
     * each flushed frame raises its key's count, and an ack
     * rejection is stamped with the count current when it
     * arrived — the frame index that keeps a parked rejection
     * from being charged to a later same-id frame. Addendum
     * 5: the count carries the same mirror tier as the
     * surfaced marks it stamps — an evicted count restamped
     * a repeated ack with frame 0, which no surviving
     * surfaced mark could retire.
     */
    ackFlushCounts = new bounded_map_js_1.BoundedMap({
        maxEntries: MAX_ACK_REJECTIONS,
        onEvict: (key, value) => {
            this.ackFlushCountsEvicted.set(key, value);
        }
    });
    /**
     * Per-group holder-persist chains (HB-1044 addendum 6):
     * saves for one group run in snapshot order, so a slow
     * older save can never land after a newer one and
     * resurrect a holder the newer snapshot removed. Each
     * entry deletes itself when its chain drains.
     */
    holdersPersistChains = new Map();
    distributionAckTrackingEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_ACK_REJECTIONS });
    /** Distribution frames in flight, keyed by structured member+id (HB-1043 addendum 2): a distribution frame commits no record, so without this table its error ack found nothing to surface against and the member stayed recorded as supplied. Addendum 5: a clean ack retires its entry, so the table holds only distributions still awaiting a verdict. */
    distributionAckTracking = new bounded_map_js_1.BoundedMap({
        maxEntries: MAX_ACK_REJECTIONS,
        onEvict: (key, value) => {
            this.distributionAckTrackingEvicted.set(key, value);
        }
    });
    /** Content keys of commits whose bare-form mirror failed (HB-737 addendum 7), keyed by structured bare chat+id, so the duplicate-id guard stays able to judge a bare-form re-send the store cannot answer for. */
    mirrorFallbacks = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_MIRROR_FALLBACKS });
    /**
     * Per-stanza pinned attributes (HB-1004 addendum 63): the
     * enqueue gate and the handler each read attrs.from, so a
     * getter flipping between the two reads still split the
     * decision. Each attribute of one stanza object is read
     * exactly once for the whole pipeline; the WeakMap entry
     * dies with the stanza.
     */
    pinnedNodeAttrs = new WeakMap();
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
     * stable identity (the distribution bytes encode the chain's
     * running iteration since HB-1044, so the key id — not the
     * bytes — is what stays stable across sends). A group send
     * consults this before distributing: members already recorded are
     * skipped, members that failed are retried on the next send, and a
     * rotated chain (a new key id) invalidates the record so everyone
     * is re-supplied. The record doubles as the membership memory
     * for shrink detection (HB-1044): a recorded holder absent from
     * a send's member list triggers a sender-key rotation before
     * that send distributes.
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
    /**
     * Groups whose persisted holder snapshot (HB-1044 addendum
     * 1) this service instance has already consulted: the
     * snapshot hydrates the delivery record above on first
     * group use after a restart, so departure detection
     * compares against the holders recorded before the restart
     * instead of a fresh baseline. Bounded like the record map.
     */
    holdersHydrated = new Set();
    /**
     * Sender-key distributions currently in flight, counted per
     * group (HB-981, per-group since addendum 2): the
     * lock-abandon watchdog in send() consults this before
     * releasing a chat lock — a group send whose distribution
     * phase is still actively running must not lose its lock,
     * because the distribution's worst case (members × attempts ×
     * the provider's own operation bound) can legitimately exceed
     * the abandon horizon, and releasing the lock mid-distribution
     * lets the next send to the group interleave its frames ahead
     * of this one, breaking per-chat serialisation (invariant C).
     * The count is keyed by group: a service-global counter let
     * one group's distribution hold the abandon of an unrelated
     * stuck chat. Entries are deleted when their count reaches
     * zero, so the map is bounded by the distributions actually
     * running.
     */
    groupDistributionInFlight = new Map();
    noteGroupDistributionStart(groupId) {
        this.groupDistributionInFlight.set(groupId, (this.groupDistributionInFlight.get(groupId) ?? 0) + 1);
    }
    noteGroupDistributionEnd(groupId) {
        const remaining = (this.groupDistributionInFlight.get(groupId) ?? 0) - 1;
        if (remaining <= 0) {
            this.groupDistributionInFlight.delete(groupId);
        }
        else {
            this.groupDistributionInFlight.set(groupId, remaining);
        }
    }
    /** Whether a sender-key distribution for any of these address forms is in flight. */
    groupDistributionInFlightFor(forms) {
        for (const form of forms) {
            if ((this.groupDistributionInFlight.get(form) ?? 0) > 0) {
                return true;
            }
        }
        return false;
    }
    /**
     * Per-message retry-receipt stamp counts (HB-609 addendum
     * 69), keyed peer slot + message id: the `<retry count>`
     * stamp rises by one per receipt issued for the same
     * message, capped at MAX_MESSAGE_RETRY_RESENDS. The stamp
     * used to be the peer's failure count (3, 6, 9...; the
     * load-phase family pinned at 1), so it never carried the
     * value 2 the answering peer's base-key guard snapshots on.
     * Bookkeeping only, bounded like its siblings.
     */
    retryReceiptStamps = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    /** Re-send counts for 1:1 retry receipts, keyed `${peerChat}:${messageId}`. */
    retryCountsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    retryCounts = new bounded_map_js_1.BoundedMap({
        maxEntries: RETRY_COUNT_LIMIT,
        onEvict: (key, value) => {
            this.retryCountsEvicted.set(key, value);
        }
    });
    /**
     * Per-peer retry-receipt BUNDLE injection counts (HB-614
     * addendum 6), keyed by canonical peer id: injecting a bundle
     * rebuilds a session (X3DH + signature verify + store write),
     * so it carries its own budget, separate from the re-send cap
     * — a receipt the cap or the group gate will reject must not
     * be able to force unbounded session rebuilds.
     */
    retryBundleInjectionsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    retryBundleInjections = new bounded_map_js_1.BoundedMap({
        maxEntries: RETRY_COUNT_LIMIT,
        onEvict: (key, value) => {
            this.retryBundleInjectionsEvicted.set(key, value);
        }
    });
    /** Peers whose bundle-budget exhaustion was already announced (HB-614 addendum 7): one event per episode. */
    bundleBudgetExhaustedNotified = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    /**
     * Serial chains for retry-receipt handling, ONE PER PEER
     * (HB-614 addendum 5 + HB-885 addendum 1): the cap is charged
     * synchronously in the handler but refunded when the re-send
     * settles, so concurrent receipts for one peer raced charge
     * against refund and a blind snapshot restore left the counter
     * at N-1 after a burst of pre-send failures. Handling one
     * peer's receipts one at a time — with the 1:1 re-send awaited
     * inside the handler — makes every charge and its refund
     * atomic with respect to that peer's next receipt. The chain
     * used to be a single global one (HB-885 addendum 1): a flood
     * of retry receipts from one peer then parked every other
     * peer's legitimate receipt behind the whole backlog — at the
     * re-send cap's worst-case cost per receipt, a delay of
     * minutes for traffic that had nothing to do with the flood.
     * Entries are deleted as soon as they drain; see
     * MAX_RETRY_RECEIPT_CHAINS for the overflow rule.
     */
    retryReceiptChains = new Map();
    /** Shared chain for peers arriving while the chain map is at budget (HB-885 addendum 1). */
    overflowRetryChain;
    /**
     * Base-key snapshots for the retry-receipt collision guard
     * (HB-905), keyed `${peerChat}:${messageId}` like the retry
     * counter: the stored session's base key captured at
     * BASE_KEY_CHECK_RETRY, compared again at every higher count.
     * Bounded and short-lived — see the constants.
     */
    retryBaseKeySnapshots = new bounded_map_js_1.BoundedMap({
        maxEntries: BASE_KEY_SNAPSHOT_LIMIT,
        ttlMs: BASE_KEY_SNAPSHOT_TTL_MS
    });
    /**
     * Dedup keys whose receipt actually left (HB-561): a committed
     * message whose receipt send failed is NOT in here, so a
     * redelivery of that message re-sends the receipt instead of being
     * swallowed by the dedup early-return. Same bound as the dedup map.
     */
    receipted = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    /**
     * HB-1035 addendum 14 (facet 1): dedup keys whose hist_sync
     * receipt actually left — the HB-561 pattern for the second
     * receipt a committed history-sync message draws. A failed
     * hist_sync send leaves its keys unmarked, so a redelivery
     * re-sends it instead of the phone waiting forever on sync
     * progress this client already consumed.
     */
    histSyncReceipted = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    /**
     * HB-1035 addendum 14: dedup keys of history-sync messages
     * this process committed. The pre-decrypt dedup branch
     * cannot see the (encrypted) content kind, so this map is
     * how a redelivery there knows a hist_sync receipt may
     * still be owed. Bounded like the dedup map; an evicted
     * entry degrades to the durable-record branch.
     */
    historyCommittedKeys = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    /**
     * Bot payloads still pending per (chat, canonical sender,
     * id) (HB-1038 addendum 1). The durable flag rides the
     * store record, whose slot is keyed chat+id alone — in a
     * group, a participant reusing another's id overwrites
     * that record, so the flag alone cannot say WHOSE payload
     * pends: one participant's redelivery consumed and
     * cleared another's flag and the victim's payload was
     * receipted away unannounced. This sender-namespaced map
     * is the in-process authority; the durable flag still
     * covers a restart, but only behind the sender-match
     * gate in retryPendingBotMsmsg. Bounded oldest-first
     * (invariant A): an evicted entry degrades to the
     * sender-gated durable flag.
     */
    botPendingSenders = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    /**
     * Dedup keys whose announce already left (HB-698
     * addendum 33): the post-commit sites mark a key here
     * as its upsert (or bot announce) goes out, so an owed
     * entry is only ever recorded for a message the host
     * was never told about. Same bound as the dedup map.
     */
    announcedKeys = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    /**
     * Announces still owed after a dispose-before-restart
     * commit (HB-698 addendum 33), one entry per dedup key
     * form, discharged by the redelivery dedup catches.
     * Bounded like the dedup map: an evicted entry degrades
     * to the old receipt-only redelivery for that message.
     */
    announceOwed = new bounded_map_js_1.BoundedMap({ maxEntries: DEDUP_LIMIT });
    /**
     * Consecutive decrypt-failure counts per (chat, canonical peer)
     * pair (O-1470-A; keying per channel since HB-630 — a sender's
     * 1:1 ratchet session and its group sender-key chain are
     * independent sessions, so failures on one must neither arm nor
     * consume the other's recovery); reset by the next successful
     * decrypt on the same (chat, peer) pair.
     */
    decryptFailuresEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    decryptFailures = new bounded_map_js_1.BoundedMap({
        maxEntries: RETRY_COUNT_LIMIT,
        onEvict: (key, value) => {
            this.decryptFailuresEvicted.set(key, value);
        }
    });
    /**
     * Consecutive MAC-failure counts per (chat, canonical
     * peer) channel (HB-609 addendum 79): the persistence
     * accounting for the validation-class MAC failures the
     * strike counter above never sees. Keyed and tiered
     * exactly like the strike counts, and reset by the same
     * successful decrypt.
     */
    macFailuresEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: RETRY_COUNT_LIMIT });
    macFailures = new bounded_map_js_1.BoundedMap({
        maxEntries: RETRY_COUNT_LIMIT,
        onEvict: (key, value) => {
            this.macFailuresEvicted.set(key, value);
        }
    });
    /**
     * Ids of messages that DECRYPTED but failed to parse (HB-609
     * addendum 4), keyed chat + canonical sender + id. A parse
     * failure is never committed and draws no receipt, so the
     * server redelivers the stanza; by then the ratchet key is
     * consumed and the redelivery fails DECRYPTION — without this
     * record that failure counted towards escalation and the third
     * redelivery reset a healthy 1:1 session over content this
     * layer simply cannot read. Bounded with oldest-first eviction
     * (invariant A): an evicted id's redelivery counts again, which
     * is safe — eviction needs a thousand newer parse failures.
     * The eviction itself lands in the second retention tier
     * (HB-609 addendum 9), so the thousand-entry flood that used to
     * reopen this hole now has to fill both tiers first.
     */
    parseFailedIdsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: UNCOMMITTED_MESSAGE_ID_LIMIT });
    parseFailedIds = new bounded_map_js_1.BoundedMap({
        maxEntries: UNCOMMITTED_MESSAGE_ID_LIMIT,
        onEvict: (key) => {
            this.parseFailedIdsEvicted.set(key, true);
        }
    });
    /**
     * Ids of messages that DECRYPTED and parsed but whose store
     * commit threw (HB-700), keyed chat + canonical sender + id.
     * The chain is the parse failure's (HB-609 addendum 4): the
     * message is never committed and draws no receipt, so the
     * server redelivers it; by then the ratchet key is consumed
     * and the redelivery fails DECRYPTION — without this record
     * that failure counted towards escalation and the third
     * redelivery reset a healthy 1:1 session over a store
     * problem, after which even healthy text failed. Bounded
     * with oldest-first eviction (invariant A), like its
     * parse-failure sibling. The eviction itself lands in the
     * second retention tier (HB-609 addendum 10): this map was
     * the one sibling addendum 9 left single-tier, so a flood of
     * a thousand newer commit failures evicted the record and a
     * redelivery of the evicted id counted towards escalation
     * again — the HB-700 hole reopening under cap pressure.
     */
    commitFailedIdsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: UNCOMMITTED_MESSAGE_ID_LIMIT });
    commitFailedIds = new bounded_map_js_1.BoundedMap({
        maxEntries: UNCOMMITTED_MESSAGE_ID_LIMIT,
        onEvict: (key) => {
            this.commitFailedIdsEvicted.set(key, true);
        }
    });
    /**
     * Ids of messages whose decrypt TIMED OUT (HB-609 addendum 5
     * facet 2), keyed like the parse/commit siblings. A timeout
     * does not cancel the operation: the background decrypt keeps
     * running and, when it wins, consumes the ratchet key and
     * stores the session — so the server's byte-identical
     * redelivery of the never-committed message then fails
     * DECRYPTION over material the background run already spent.
     * Recording the id when the timeout surfaces lets the decrypt
     * site recognise that redelivery as this same uncommitted
     * message (the parse-failure pattern, addendum 4) instead of
     * counting it as a fresh strike: one slow-store hiccup used
     * to arm the escalation counter twice. Bounded with the same
     * two-tier retention as its siblings (addenda 9/10).
     */
    timedOutIdsEvicted = new bounded_map_js_1.BoundedMap({ maxEntries: UNCOMMITTED_MESSAGE_ID_LIMIT });
    timedOutIds = new bounded_map_js_1.BoundedMap({
        maxEntries: UNCOMMITTED_MESSAGE_ID_LIMIT,
        onEvict: (key) => {
            this.timedOutIdsEvicted.set(key, true);
        }
    });
    /** Cached 'readreceipts' privacy value; undefined until the host or a settings event supplies one. */
    readReceiptsPrivacy;
    /** Host-supplied bot message secret resolver (D-1457-A); see MessagesServiceOptions. */
    botMessageSecret;
    /** Opt-in view-once resend (D-1505-A); see MessagesServiceOptions. */
    viewOnceResend;
    /** Optional history-sync processor (Batch J); see MessagesServiceOptions. */
    historySyncProcessor;
    historyHandleNotification;
    notificationUnsubscribe;
    unsubscribe;
    receiptUnsubscribe;
    ackUnsubscribe;
    settingsUnsubscribe;
    /** HB-1035 addendum 26: the app-state key-request subscription's unsubscribe. */
    appStateKeyRequestUnsubscribe;
    disposed = false;
    started = false;
    /**
     * Generation counter (HB-698 addendum 4): bumped by every
     * dispose(). Lock and receive-queue entries are stamped with
     * the generation that created them; an entry from an older
     * generation was detached by dispose() and must never be used
     * after a restart — a waiter that wakes on one re-queues on a
     * current entry instead of holding a detached lock beside a
     * new one. start() never resets this: the entries predate the
     * dispose that detached them, whatever the disposed latch says.
     */
    generation = 0;
    /**
     * Every long-lived timer this service arms (HB-698): the lock
     * abandon watchdog, the receive-queue watchdogs and both
     * acquireLock timers (wait and hold, addendum 2) register here
     * and dispose() clears them all, so a disposed service holds no
     * timer and can never emit on the shared bus after disposal
     * (resource-budget Bagian 2/4: dispose returns zero timers).
     */
    serviceTimers = new Set();
    /**
     * Reject functions of lock waits currently parked in acquireLock
     * (HB-698 addendum 6): dispose() settles every one with
     * 'messages/disposed' instead of merely clearing their wait
     * timers (addendum 2) — a cleared timer never fires, so
     * without this a waiter hung until its holder settled,
     * unbounded past the lock bound, with no watchdog. Entries
     * are removed when the wait settles either way.
     */
    lockWaitRejects = new Set();
    /**
     * One mention reconciler per service (FIX303-EXT item 23),
     * built from the port's identity map. No group-participant
     * refresh callback: this service holds no cached group
     * metadata, and the only group source in the tree (the groups
     * service) is not reachable from here cheaply — an incomplete
     * mapping therefore keeps the caller's form instead of
     * re-reading the group. The reconciler lives for the service
     * instance's lifetime, not per run: disposing it on service
     * dispose would refuse every later reconcile after a restart,
     * and its throttle table is bounded.
     */
    mentionReconciler;
    /**
     * The injected clock's value, sanitised at the point of use
     * (HB-676 addendum 3): a host clock returning NaN or Infinity
     * passes the constructor's typeof check, and the raw value used
     * to reach the wire (`t='NaN'` on read receipts, a NaN
     * privacy_mode_ts) and the store (timestamp: NaN). A
     * non-finite reading falls back to the wall clock, the pattern
     * content.ts already uses for its injected clock. A clock that
     * THROWS when called degrades the same way (HB-676 addendum
     * 9): safeNow sits under timer watchdog callbacks and the
     * receive queue, where a raw throw would escape uncaught or
     * wedge the queue behind a sync exception.
     */
    safeNow() {
        let value;
        try {
            value = this.now();
        }
        catch {
            return Date.now();
        }
        // HB-974 addendum 14: finite is not a timestamp — a
        // negative or astronomical reading reached the wire
        // as t="-5" / t="100000000000000000" and the store
        // as a poisoned timestamp. The epoch domain is
        // 0..MAX_WIRE_TIMESTAMP_SECONDS (in milliseconds);
        // anything outside it degrades to the wall clock,
        // like a non-finite reading.
        return Number.isFinite(value) && value >= 0 && value <= MAX_WIRE_TIMESTAMP_SECONDS * 1000 ? value : Date.now();
    }
    /**
     * The stanza's own `t` as a commit timestamp (HB-1019
     * addendum 4), sanitised exactly like the newsletter
     * path: a finite in-range epoch-seconds value scales to
     * milliseconds; anything else degrades to receive time.
     * The signal-path commit used receive time always, so an
     * offline backlog message was stamped with its delivery
     * moment and sorted after history it preceded.
     */
    stanzaTimestampMs(node) {
        const tRaw = this.pinnedAttr(node, 't');
        const tAttr = tRaw !== undefined ? Number(tRaw) : Number.NaN;
        return Number.isFinite(tAttr) && tAttr > 0 && tAttr <= MAX_WIRE_TIMESTAMP_SECONDS ? Math.trunc(tAttr) * 1000 : this.safeNow();
    }
    /** Arm a service-owned timer; it unregisters itself when it fires and is cleared by dispose(). */
    setServiceTimer(callback, ms) {
        const timer = setTimeout(() => {
            this.serviceTimers.delete(timer);
            callback();
        }, ms);
        this.serviceTimers.add(timer);
        return timer;
    }
    /** Disarm a service-owned timer (a no-op once it fired or dispose() cleared it). */
    clearServiceTimer(timer) {
        clearTimeout(timer);
        this.serviceTimers.delete(timer);
    }
    constructor(port, bus, options = {}) {
        // Host-supplied constructor arguments are shape-guarded
        // (HB-778 / HB-779): a null port or a null options object
        // used to dereference into a raw TypeError from the public
        // constructor; both are refused with the structured
        // invalid-input error instead. (The `= {}` default covers
        // only an omitted/undefined options argument, never null.)
        // HB-975 addenda 22/28/33: an array is not a port, an
        // options record, or a bus.
        if (port === null || port === undefined || typeof port !== 'object' || isArrayValue(port)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService requires a session port object');
        }
        if (options === null || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService options must be an object when supplied');
        }
        // Snapshot every host-supplied value exactly once, then
        // validate and use only the snapshot (HB-1004 addenda
        // 23/40): re-reading a getter-backed options/port/bus object
        // let the validated read and the stored read differ —
        // lockTimeoutMs 5000 became NaN, readReceiptsPrivacy 'none'
        // became 'all', an injected clock/sleep silently turned into
        // a string, and port.onNode/bus.on threw a raw TypeError out
        // of start().
        const busOn = hostRead(() => bus?.on);
        // HB-1004 addendum 88: bus.emit joins the boundary — it
        // was never validated or pinned, so a bus without emit
        // passed construction and threw a raw TypeError out of
        // the commit-failure path after the frame had left.
        const busEmit = hostRead(() => bus?.emit);
        if (bus === null ||
            bus === undefined ||
            typeof bus !== 'object' ||
            isArrayValue(bus) ||
            !isLiveFunction(busOn) ||
            !isLiveFunction(busEmit)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService requires an event bus with on() and emit() methods');
        }
        const portOnNode = hostRead(() => port.onNode);
        const portCreds = hostRead(() => port.creds);
        const portSendNode = hostRead(() => port.sendNode);
        const portSendNodeTracked = hostRead(() => port.sendNodeTracked);
        const portQuery = hostRead(() => port.query);
        const portNoteAppStateSyncKeyShare = hostRead(() => port.noteAppStateSyncKeyShare);
        const portNoteHistorySyncCommitted = hostRead(() => port.noteHistorySyncCommitted);
        const portOnAppStateKeyRequest = hostRead(() => port.onAppStateKeyRequest);
        const portIdentity = hostRead(() => port.identity);
        // HB-1004 addendum 88: the identity methods join the
        // same snapshot — pnFor/lidFor/linkAltClaim were read
        // live off the port object at every use, so a getter
        // answering a function at construction and 42 later
        // threw a raw TypeError out of the send path, and
        // linkAltClaim was never validated at all.
        const identityMethods = {
            pnFor: hostRead(() => portIdentity?.pnFor),
            lidFor: hostRead(() => portIdentity?.lidFor),
            linkAltClaim: hostRead(() => portIdentity?.linkAltClaim)
        };
        if (portIdentity === null ||
            portIdentity === undefined ||
            typeof portIdentity !== 'object' ||
            isArrayValue(portIdentity) ||
            !isLiveFunction(identityMethods.pnFor) ||
            !isLiveFunction(identityMethods.lidFor) ||
            !isLiveFunction(identityMethods.linkAltClaim)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService requires a session port whose identity map implements pnFor(), lidFor() and linkAltClaim()');
        }
        // The port's mandatory methods are validated at construction
        // too (HB-789 / HB-790): a port object without onNode used to
        // pass construction and throw a raw TypeError out of start()
        // when it subscribed, and a port without creds let every
        // inbound stanza die silently in handleIncoming — the creds()
        // call sits outside its try blocks and the rejection is
        // swallowed by the receive catch-all without an event. Both
        // are the same host programming error as a null port, refused
        // at the same boundary. sendNode joins the same check
        // (HB-789 addendum 1): it is just as mandatory on the port —
        // the sendStanza fallback, every receipt and the tracked-send
        // degradation all dereference it — and a port without it used
        // to pass construction, then throw a raw TypeError out of the
        // first send() and dead-letter as messages/unknown-error.
        if (!isLiveFunction(portOnNode) || !isLiveFunction(portCreds) || !isLiveFunction(portSendNode)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService requires a session port with onNode(), creds() and sendNode() methods');
        }
        // HB-975 addendum 22: a present-but-non-function tracked
        // send silently degraded to the untracked path.
        if (portSendNodeTracked !== undefined && !isLiveFunction(portSendNodeTracked)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService port sendNodeTracked must be a function when supplied');
        }
        // HB-1056: the iq query joins the same optional boundary
        // — absent means bundle fetches stay unavailable (the
        // pre-existing caller/receipt-driven establishment),
        // present-but-not-a-function is a host mistake.
        if (portQuery !== undefined && !isLiveFunction(portQuery)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService port query must be a function when supplied');
        }
        // HB-1035 addendum 14: the optional app-state ports take
        // the same present-but-non-function refusal.
        if (portNoteAppStateSyncKeyShare !== undefined && !isLiveFunction(portNoteAppStateSyncKeyShare)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService port noteAppStateSyncKeyShare must be a function when supplied');
        }
        if (portNoteHistorySyncCommitted !== undefined && !isLiveFunction(portNoteHistorySyncCommitted)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService port noteHistorySyncCommitted must be a function when supplied');
        }
        if (portOnAppStateKeyRequest !== undefined && !isLiveFunction(portOnAppStateKeyRequest)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService port onAppStateKeyRequest must be a function when supplied');
        }
        // The port's signal provider joins the same check
        // (HB-789 addendum 2, receive side addendum 3): SessionPort
        // declares it required, but it was never validated, so a port
        // without it — or with a provider missing methods — passed
        // construction and died on a raw TypeError. The receive
        // methods matter as much as the send ones: a provider
        // without decryptFromPeer turned every inbound stanza into
        // a 'messages/unknown-error' strike until escalation reset
        // a healthy session over a host programming error.
        const signal = hostRead(() => port.signal);
        const signalMethods = hostRead(() => ({
            encryptForPeer: signal?.encryptForPeer,
            encryptForGroup: signal?.encryptForGroup,
            createGroupSession: signal?.createGroupSession,
            rotateGroupSession: signal?.rotateGroupSession,
            processPeerBundle: signal?.processPeerBundle,
            decryptFromPeer: signal?.decryptFromPeer,
            decryptFromGroup: signal?.decryptFromGroup,
            processGroupDistribution: signal?.processGroupDistribution,
            resetPeer: signal?.resetPeer,
            ownPreKeyBundle: signal?.ownPreKeyBundle,
            identityKeyPair: signal?.identityKeyPair,
            registrationId: signal?.registrationId,
            peerSessionInfo: signal?.peerSessionInfo,
            loadGroupSenderKeyHolders: signal?.loadGroupSenderKeyHolders,
            saveGroupSenderKeyHolders: signal?.saveGroupSenderKeyHolders
        }));
        if (signal === null ||
            signal === undefined ||
            typeof signal !== 'object' ||
            isArrayValue(signal) ||
            !isLiveFunction(signalMethods.encryptForPeer) ||
            !isLiveFunction(signalMethods.encryptForGroup) ||
            !isLiveFunction(signalMethods.createGroupSession) ||
            !isLiveFunction(signalMethods.processPeerBundle) ||
            !isLiveFunction(signalMethods.decryptFromPeer) ||
            !isLiveFunction(signalMethods.decryptFromGroup) ||
            !isLiveFunction(signalMethods.processGroupDistribution) ||
            !isLiveFunction(signalMethods.resetPeer) ||
            !isLiveFunction(signalMethods.ownPreKeyBundle) ||
            !isLiveFunction(signalMethods.identityKeyPair) ||
            !isLiveFunction(signalMethods.registrationId)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService requires a session port whose signal provider implements the send and receive methods (encryptForPeer(), encryptForGroup(), createGroupSession(), processPeerBundle(), decryptFromPeer(), decryptFromGroup(), processGroupDistribution(), resetPeer(), ownPreKeyBundle(), identityKeyPair(), registrationId())');
        }
        // HB-975 addendum 22: peerSessionInfo is optional, but a
        // present non-function silently became "no session info".
        if (signalMethods.peerSessionInfo !== undefined && !isLiveFunction(signalMethods.peerSessionInfo)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService signal peerSessionInfo must be a function when supplied');
        }
        // HB-1044: rotateGroupSession joins the same optional
        // boundary — a host provider predating the rotation
        // surface still constructs, but a present non-function
        // is a host mistake, not a silent "cannot rotate". The
        // bound fallback below fails closed when a membership
        // shrink actually demands a rotation the provider
        // cannot perform.
        if (signalMethods.rotateGroupSession !== undefined && !isLiveFunction(signalMethods.rotateGroupSession)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService signal rotateGroupSession must be a function when supplied');
        }
        // HB-1044 addendum 1: the holder-snapshot surface joins
        // the same optional boundary — absent means departure
        // detection stays in service memory, present-but-not-a-
        // function is a host mistake.
        if (signalMethods.loadGroupSenderKeyHolders !== undefined && !isLiveFunction(signalMethods.loadGroupSenderKeyHolders)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService signal loadGroupSenderKeyHolders must be a function when supplied');
        }
        if (signalMethods.saveGroupSenderKeyHolders !== undefined && !isLiveFunction(signalMethods.saveGroupSenderKeyHolders)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService signal saveGroupSenderKeyHolders must be a function when supplied');
        }
        this.peerSessionInfoAvailable = isLiveFunction(signalMethods.peerSessionInfo);
        const optNow = hostRead(() => options.now);
        const optSleep = hostRead(() => options.sleep);
        const optStore = hostRead(() => options.store);
        const optLockTimeoutMs = hostRead(() => options.lockTimeoutMs);
        const optReadReceiptsPrivacy = hostRead(() => options.readReceiptsPrivacy);
        const optBotMessageSecret = hostRead(() => options.botMessageSecret);
        const optViewOnceResend = hostRead(() => options.viewOnceResend);
        const optHistorySyncProcessor = hostRead(() => options.historySyncProcessor);
        const optDeviceRoster = hostRead(() => options.deviceRoster);
        // The injected clock/wait are validated like lockTimeoutMs
        // below (HB-676 addendum 2): a non-function now/sleep used
        // to pass construction and then throw a raw TypeError out
        // of public methods — and, on the receive path, wedge a
        // sender's queue behind its watchdog with the stanza lost.
        if (optNow !== undefined && !isLiveFunction(optNow)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option now must be a function when supplied', {
                nowType: typeof optNow
            });
        }
        if (optSleep !== undefined && !isLiveFunction(optSleep)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option sleep must be a function when supplied', {
                sleepType: typeof optSleep
            });
        }
        // The remaining options join the same boundary (HB-778
        // addendum 1): a store without upsert/get, a non-function
        // botMessageSecret and a historySyncProcessor without
        // handleNotification used to pass construction and fail
        // per-stanza with misleading codes — or silently disable
        // the feature they configure.
        // HB-975 addenda 22/33: only an omitted store defaults —
        // a present null/array store is a host mistake, and a
        // present non-function getInbound silently disabled the
        // inbound lookup.
        const storeCandidate = (optStore === undefined ? new MemoryMessageStore() : optStore);
        const storeUpsert = hostRead(() => storeCandidate?.upsert);
        const storeGet = hostRead(() => storeCandidate?.get);
        const storeGetInbound = hostRead(() => storeCandidate?.getInbound);
        if (storeCandidate === null ||
            typeof storeCandidate !== 'object' ||
            isArrayValue(storeCandidate) ||
            !isLiveFunction(storeUpsert) ||
            !isLiveFunction(storeGet)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option store must be an object with upsert() and get() methods', {
                storeType: typeof optStore
            });
        }
        if (storeGetInbound !== undefined && !isLiveFunction(storeGetInbound)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option store getInbound must be a function when supplied', {
                getInboundType: typeof storeGetInbound
            });
        }
        if (optBotMessageSecret !== undefined && !isLiveFunction(optBotMessageSecret)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option botMessageSecret must be a function when supplied', {
                botMessageSecretType: typeof optBotMessageSecret
            });
        }
        const historyHandleNotification = hostRead(() => optHistorySyncProcessor !== null && typeof optHistorySyncProcessor === 'object'
            ? optHistorySyncProcessor.handleNotification
            : undefined);
        if (optHistorySyncProcessor !== undefined &&
            (optHistorySyncProcessor === null ||
                typeof optHistorySyncProcessor !== 'object' ||
                isArrayValue(optHistorySyncProcessor) ||
                !isLiveFunction(historyHandleNotification))) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option historySyncProcessor must be an object with a handleNotification() method', { historySyncProcessorType: typeof optHistorySyncProcessor });
        }
        // HB-975 addendum 22: present-but-invalid scalar options
        // silently became defaults/absent — a string lock timeout
        // became 30 s, a numeric privacy became 'read', and a
        // string view-once resend flag disabled resends.
        if (optLockTimeoutMs !== undefined &&
            (typeof optLockTimeoutMs !== 'number' || !Number.isFinite(optLockTimeoutMs) || optLockTimeoutMs <= 0)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option lockTimeoutMs must be a finite positive number when supplied', {
                lockTimeoutMsType: typeof optLockTimeoutMs
            });
        }
        if (optReadReceiptsPrivacy !== undefined && (typeof optReadReceiptsPrivacy !== 'string' || optReadReceiptsPrivacy.length === 0)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option readReceiptsPrivacy must be a non-empty string when supplied', {
                readReceiptsPrivacyType: typeof optReadReceiptsPrivacy
            });
        }
        if (optDeviceRoster !== undefined && !isLiveFunction(optDeviceRoster)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option deviceRoster must be a function when supplied', {
                deviceRosterType: typeof optDeviceRoster
            });
        }
        if (optViewOnceResend !== undefined && typeof optViewOnceResend !== 'boolean') {
            throw new errors_js_1.KernelError('messages/invalid-input', 'MessagesService option viewOnceResend must be a boolean when supplied', {
                viewOnceResendType: typeof optViewOnceResend
            });
        }
        this.port = port;
        this.bus = bus;
        this.portOnNode = portOnNode.bind(port);
        this.portCredsFn = portCreds.bind(port);
        this.portSendNode = portSendNode.bind(port);
        this.portSendNodeTracked =
            isLiveFunction(portSendNodeTracked)
                ? (node) => (0, thenable_js_1.adoptThenable)(portSendNodeTracked.call(port, node))
                : undefined;
        this.portQuery =
            isLiveFunction(portQuery)
                ? (node, timeoutMs) => (0, thenable_js_1.adoptThenable)(portQuery.call(port, node, timeoutMs))
                : undefined;
        this.portNoteAppStateSyncKeyShare =
            isLiveFunction(portNoteAppStateSyncKeyShare)
                ? (keys) => (0, thenable_js_1.adoptThenable)(portNoteAppStateSyncKeyShare.call(port, keys))
                : undefined;
        this.portNoteHistorySyncCommitted =
            isLiveFunction(portNoteHistorySyncCommitted)
                ? () => portNoteHistorySyncCommitted.call(port)
                : undefined;
        this.portOnAppStateKeyRequest =
            isLiveFunction(portOnAppStateKeyRequest)
                ? (handler) => portOnAppStateKeyRequest.call(port, handler)
                : undefined;
        this.portIdentity = {
            pnFor: identityMethods.pnFor.bind(portIdentity),
            lidFor: identityMethods.lidFor.bind(portIdentity),
            linkAltClaim: identityMethods.linkAltClaim.bind(portIdentity)
        };
        this.busOn = busOn.bind(bus);
        const boundBusEmit = busEmit.bind(bus);
        // HB-676 addendum 80: every emit through the bound
        // snapshot settles whatever the host bus returns, so
        // an async host emit cannot orphan its rejection.
        // HB-676 addendum 92: a host emit that throws
        // synchronously is isolated the same way — the
        // event is lost, but the pipeline behind the emit
        // (the decrypt-failure counter, the content hook)
        // must still run.
        this.busEmit = ((event, payload) => {
            try {
                settleEmitResult(boundBusEmit(event, payload));
            }
            catch {
                // A throwing host bus loses this event only.
            }
        });
        this.serviceBusEmit = boundBusEmit;
        this.signal = {
            encryptForPeer: adoptSignalMethod(signalMethods.encryptForPeer.bind(signal)),
            encryptForGroup: adoptSignalMethod(signalMethods.encryptForGroup.bind(signal)),
            createGroupSession: adoptSignalMethod(signalMethods.createGroupSession.bind(signal)),
            // HB-1044: a provider without the rotation surface
            // gets a fail-closed stand-in — encrypting under a
            // chain a departed member still holds would leak
            // the group silently, so the shrink-triggered
            // rotation refuses the send instead.
            rotateGroupSession: isLiveFunction(signalMethods.rotateGroupSession)
                ? adoptSignalMethod(signalMethods.rotateGroupSession.bind(signal))
                : async () => {
                    throw new errors_js_1.KernelError('messages/sender-key-rotation-unsupported', 'the signal provider cannot rotate the group sender key, so the group send is refused rather than encrypted under a chain a departed member still holds');
                },
            processPeerBundle: adoptSignalMethod(signalMethods.processPeerBundle.bind(signal)),
            decryptFromPeer: adoptSignalMethod(signalMethods.decryptFromPeer.bind(signal)),
            decryptFromGroup: adoptSignalMethod(signalMethods.decryptFromGroup.bind(signal)),
            processGroupDistribution: adoptSignalMethod(signalMethods.processGroupDistribution.bind(signal)),
            resetPeer: adoptSignalMethod(signalMethods.resetPeer.bind(signal)),
            ownPreKeyBundle: adoptSignalMethod(signalMethods.ownPreKeyBundle.bind(signal)),
            identityKeyPair: adoptSignalMethod(signalMethods.identityKeyPair.bind(signal)),
            registrationId: adoptSignalMethod(signalMethods.registrationId.bind(signal)),
            peerSessionInfo: isLiveFunction(signalMethods.peerSessionInfo)
                ? adoptSignalMethod(signalMethods.peerSessionInfo.bind(signal))
                : async () => undefined,
            // HB-1044 addendum 1: a provider without the holder
            // surface gets no-op stand-ins — departure detection
            // then lives in this service's memory only, exactly
            // the pre-addendum behaviour.
            loadGroupSenderKeyHolders: isLiveFunction(signalMethods.loadGroupSenderKeyHolders)
                ? adoptSignalMethod(signalMethods.loadGroupSenderKeyHolders.bind(signal))
                : async () => undefined,
            saveGroupSenderKeyHolders: isLiveFunction(signalMethods.saveGroupSenderKeyHolders)
                ? adoptSignalMethod(signalMethods.saveGroupSenderKeyHolders.bind(signal))
                : async () => undefined
        };
        this.mentionReconciler = new content_js_1.MentionReconciler({ identity: this.portIdentity });
        this.store = storeCandidate;
        this.storeUpsertFn = storeUpsert.bind(storeCandidate);
        this.storeGetFn = storeGet.bind(storeCandidate);
        this.storeGetInboundFn =
            isLiveFunction(storeGetInbound) ? storeGetInbound.bind(storeCandidate) : undefined;
        this.sleep = optSleep ?? defaultSleep;
        this.lockTimeoutMs =
            typeof optLockTimeoutMs === 'number' && Number.isFinite(optLockTimeoutMs) && optLockTimeoutMs > 0
                ? // Clamped to the 32-bit timer range (HB-547) and
                    // floored at 1ms (HB-547 addendum 2): a fractional
                    // value under 0.5 used to round to 0, firing the
                    // receive-queue watchdog immediately and breaking
                    // per-sender serialisation.
                    Math.max(1, Math.min(Math.round(optLockTimeoutMs), MAX_TIMER_MS))
                : LOCK_DEFAULT_TIMEOUT_MS;
        this.lockAbandonMs = Math.min(this.lockTimeoutMs * LOCK_ABANDON_MULTIPLE, MAX_TIMER_MS);
        this.now = optNow ?? Date.now;
        this.readReceiptsPrivacy =
            typeof optReadReceiptsPrivacy === 'string' && optReadReceiptsPrivacy.length > 0 ? optReadReceiptsPrivacy : undefined;
        this.botMessageSecret = optBotMessageSecret;
        this.viewOnceResend = optViewOnceResend === true;
        this.historySyncProcessor = optHistorySyncProcessor;
        this.deviceRosterFn =
            isLiveFunction(optDeviceRoster)
                ? (jid) => (0, thenable_js_1.adoptThenable)(optDeviceRoster.call(options, jid))
                : undefined;
        this.historyHandleNotification =
            isLiveFunction(historyHandleNotification)
                ? historyHandleNotification.bind(optHistorySyncProcessor)
                : undefined;
    }
    get messageStore() {
        return this.store;
    }
    /**
     * Read the port's credentials without letting a throwing host
     * accessor escape (HB-790 addendum 1). The constructor check
     * (HB-790) proves creds() EXISTS; it cannot prove the call
     * itself succeeds — a host creds() can throw when called (a
     * credential-store read failure inside the host), and every
     * bare deref in this service sat outside a try, so the throw
     * escaped into whichever catch-all was nearest: on the receive
     * path that meant every inbound stanza died with no event at
     * all. A throw therefore degrades to the "no credentials
     * known" result every call site already handles for an
     * undefined return — the same degradation the bot-msmsg path
     * always applied around its own creds() read.
     */
    portCreds() {
        try {
            return this.portCredsFn();
        }
        catch {
            return undefined;
        }
    }
    /**
     * Our own JID as the host credentials claim it, or undefined
     * when the claim is unusable (HB-790 addendum 5): the
     * constructor proves creds() exists and portCreds() absorbs a
     * throw, but neither proves me.id is a string — a malformed
     * return (42, ' ', '') used to pass the group-distribution
     * no-credentials gate (which only refused undefined), defeat
     * the self-filter, and land verbatim in a committed record's
     * `from`. Only a non-empty, whitespace-free string is a JID
     * claim this service may act on; anything else is the same
     * "no credentials known" result an unreadable creds() gives.
     */
    pinnedAttr(node, name) {
        let pinned = this.pinnedNodeAttrs.get(node);
        if (pinned === undefined) {
            pinned = new Map();
            this.pinnedNodeAttrs.set(node, pinned);
        }
        if (!pinned.has(name)) {
            pinned.set(name, attrString(node, name));
        }
        return pinned.get(name);
    }
    pinnedCleanAttr(node, name) {
        const value = this.pinnedAttr(node, name);
        // HB-982 addendum 32: same length cap as cleanAttrString.
        return value !== undefined && value.length <= MAX_CLEAN_ATTR_LENGTH && value.trim().length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) ? value : undefined;
    }
    selfJidOf() {
        try {
            const creds = this.portCreds();
            const me = creds !== null && typeof creds === 'object' && !Array.isArray(creds) ? creds.me : undefined;
            const id = me !== null && typeof me === 'object' && !Array.isArray(me) ? me.id : undefined;
            return typeof id === 'string' && id.length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(id) ? id : undefined;
        }
        catch {
            return undefined;
        }
    }
    /**
     * One address form as the host identity map claims it, or
     * undefined when the claim is unusable (HB-1027): the
     * constructor proves pnFor/lidFor exist, but their RETURNS
     * were trusted verbatim — 42 threw a raw TypeError out of the
     * receive/retry handlers (stanza and receipt lost silently),
     * and ' '/'' decrypted and committed under a ghost peer,
     * collapsing fromSelf onto real peers. Only a non-empty,
     * whitespace-free string widens or canonicalises anything;
     * callers fall back to the JID they already hold.
     */
    identityFormOf(value) {
        // HB-1027 addendum 1: an identity form is a USER
        // address in one of its two recorded forms — a
        // pnFor/lidFor answer naming a group, channel or
        // foreign domain passed the shape check and fed
        // decryption and canonicalisation a ghost peer id.
        // Only a digit user-pn/user-lid form widens anything.
        return typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) && isDigitUserAddress(value) ? value : undefined;
    }
    deadLetters() {
        // Copies, not the live entries (HB-1004 addendum 3): a
        // caller mutating a returned entry used to rewrite the
        // record the rollback path matches on.
        return this.deadLetterList.map((entry) => this.copyDeadLetterEntry(entry));
    }
    copyDeadLetterEntry(entry) {
        // HB-1004 addendum 169: copying an entry out never
        // throws — a copy failure inside dropDeadLetter's
        // retraction emit (or recordDeadLetter's landing emit)
        // used to replace the outcome being recorded with a
        // raw throw. Entries hold snapshot content, so the
        // first copy is the ordinary path; the snapshot
        // fallback and the empty-text floor only keep the
        // event stream alive for content no copy can carry.
        try {
            return { ...entry, content: copyStoredValue(entry.content) };
        }
        catch {
            try {
                return { ...entry, content: (0, content_js_1.snapshotPlainValue)(entry.content) };
            }
            catch {
                return { ...entry, content: { text: '' } };
            }
        }
    }
    /**
     * Invoke the content hook with full isolation (HB-676
     * addendum 23): a synchronous throw and an asynchronous
     * rejection are both swallowed — the hook's declared type is
     * void, but an async host hook still returns a promise, and
     * ignoring it orphaned the rejection.
     */
    invokeOnContent(info) {
        const hook = this.onContent;
        if (hook === undefined) {
            return;
        }
        try {
            const result = hook(info);
            // HB-676 addendum 114: one pinned `then` read — the
            // verdict read and the adoption read were two, and
            // a flipping getter settled nothing at all.
            const pinned = pinnedThenableOf(result);
            if (pinned !== undefined) {
                settleThenable(pinned, undefined, () => { });
            }
        }
        catch {
            // Hook failures are isolated from the pipeline by design.
        }
    }
    /** Call one host unsubscribe defensively (HB-899 addendum 3): a non-function or throwing unsubscribe must not stop teardown halfway. */
    callUnsubscribe(unsubscribe) {
        if (typeof unsubscribe !== 'function') {
            return;
        }
        try {
            // HB-676 addendum 46: an async unsubscribe's rejection
            // must not orphan — settle whatever it returns.
            const result = unsubscribe();
            // HB-676 addendum 114: the single pinned read, as
            // at the receipt handoff — a flipping `then`
            // getter left the unsubscribe's rejection
            // unsettled between the verdict and the adoption.
            const pinned = pinnedThenableOf(result);
            if (pinned !== undefined) {
                settleThenable(pinned, undefined, () => { });
            }
        }
        catch {
            // Teardown continues: the remaining subscriptions and the
            // timer/lock cleanup are not hostage to one bad callback.
        }
    }
    start() {
        // A service restarted after dispose (ServiceHost startAll after
        // disposeAll) must send again: the disposed latch is a property
        // of the current run, not of the instance's lifetime.
        this.disposed = false;
        if (this.started) {
            return;
        }
        // Atomic subscription (HB-889 addendum 1): the guard used to
        // check only the `message` subscription, so a throw from a
        // later onNode/bus.on left the service half-subscribed and a
        // retry returned at the guard without ever subscribing the
        // rest. Collect all five first; roll back on any throw so a
        // retry starts clean.
        const installed = [];
        // HB-899 addendum 6: a subscription whose unsubscribe is
        // not a function can never be torn down — dispose() would
        // swallow it (addendum 3) and a restart would register a
        // second handler beside the leaked one. Refuse it here so
        // the atomic rollback below unwinds the subscriptions
        // that did install.
        const install = (unsubscribe) => {
            if (typeof unsubscribe !== 'function') {
                throw new errors_js_1.KernelError('messages/invalid-input', 'a subscription must return an unsubscribe function', {
                    unsubscribeType: unsubscribe === null ? 'null' : typeof unsubscribe
                });
            }
            installed.push(unsubscribe);
        };
        try {
            install(
            // HB-1035 addendum 8: return the processing promise so
            // the core ack waits for decrypt/commit (bounded by
            // the ack settle bound) instead of acking at enqueue;
            // drops resolve ACK_DECLINED so the server redelivers.
            this.portOnNode('message', (node) => this.enqueueReceive(node)));
            install(this.portOnNode('notification', (node) => {
                try {
                    this.handleViewOnceUnavailableNotice(node);
                }
                catch {
                    // HB-1035 addendum 17: a failed notice declines
                    // the ack so the server redelivers, instead of
                    // the failure vanishing behind a clean ack.
                    return client_js_1.ACK_DECLINED;
                }
                return undefined;
            }));
            install(this.portOnNode('receipt', (node) => {
                // Only retry receipts serialise on the chain (HB-614
                // addendum 5): the cap's charge and refund must never
                // interleave across RETRY receipts. Plain and mediaretry
                // receipts are pure bus emits that touch no shared
                // bookkeeping, so chaining them behind a slow retry
                // re-send delayed every delivery/read/mediaretry update
                // behind one stall and let the backlog grow without
                // bound (HB-885) — they are handled as they arrive. The
                // handler's own disposed check (HB-698 addendum 8)
                // still applies to them.
                // HB-1035 addendum 10: return the processing
                // promise so the core ack waits for the receipt
                // to be handled (bounded by the ack settle
                // bound); drops resolve ACK_DECLINED so the
                // server redelivers the receipt.
                if (this.pinnedAttr(node, 'type') !== 'retry') {
                    return this.handleRetryReceipt(node)
                        .then(() => (this.disposed ? client_js_1.ACK_DECLINED : undefined))
                        // HB-1035 addendum 17: a failed receipt declines
                        // the ack (server redelivers) instead of the
                        // failure being acked away unobserved.
                        .catch(() => client_js_1.ACK_DECLINED);
                }
                return this.enqueueRetryReceipt(node);
            }));
            install(this.portOnNode('ack', (node) => {
                // HB-1043: a server ack is not ackable itself, so
                // this subscription never joins the ack-after-
                // commit settlement — it only surfaces error
                // acks for committed outbound messages.
                // HB-1035 addendum 17: return the promise so a
                // failure reaches the core handler-failure report
                // instead of being swallowed here.
                return this.handleServerAck(node);
            }));
            // The host shares one bus across services: PrivacyService emits
            // 'settings.update' on that same bus, but the event is typed in
            // ServiceEventMap, not in this service's MessagesEventMap — hence
            // the typed view over the same bound subscription method.
            const sharedBusOn = this.busOn;
            install(sharedBusOn('settings.update', (payload) => {
                if (payload.category === 'readreceipts' && typeof payload.value === 'string') {
                    this.readReceiptsPrivacy = payload.value;
                }
            }));
            // HB-1035 addendum 26: the core reports app-state
            // keys its syncd fetch named but does not hold;
            // the request to the primary is an ordinary
            // encrypted protocol message, so it leaves through
            // this service's send path. Absent on ports without
            // the subscription — the core then simply never
            // asks, exactly as before.
            if (this.portOnAppStateKeyRequest !== undefined) {
                install(this.portOnAppStateKeyRequest((keyIds) => {
                    void this.sendAppStateKeyRequest(keyIds).catch(() => {
                        // Best-effort sync duty: a failed request
                        // send is re-reported by the next resync
                        // fetch only for ids not yet requested;
                        // the session itself never breaks on it.
                    });
                }));
            }
        }
        catch (err) {
            for (const unsubscribe of installed) {
                this.callUnsubscribe(unsubscribe);
            }
            throw err;
        }
        this.started = true;
        this.unsubscribe = installed[0];
        this.notificationUnsubscribe = installed[1];
        this.receiptUnsubscribe = installed[2];
        this.ackUnsubscribe = installed[3];
        this.settingsUnsubscribe = installed[4];
        this.appStateKeyRequestUnsubscribe = installed[5];
    }
    dispose() {
        this.disposed = true;
        this.started = false;
        this.generation += 1;
        // Settle every parked lock waiter (HB-698 addendum 6):
        // clearing the wait timers below never fires them, so a
        // waiter would otherwise hang until its holder settled —
        // unbounded past the lock bound, with no watchdog. Each
        // waiter fails with the structured disposed error, exactly
        // as if it had woken after disposal on its own.
        const waiting = [...this.lockWaitRejects];
        this.lockWaitRejects.clear();
        for (const rejectWait of waiting) {
            rejectWait(new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed while waiting for a chat lock'));
        }
        // Clear the fields before calling (HB-899 addendum 3): a
        // throwing or non-function unsubscribe used to abort dispose
        // before the other subscriptions and the cleanup below, and
        // left `unsubscribe` set so start() returned at its guard
        // with the old handlers still installed.
        const unsubscribes = [this.unsubscribe, this.notificationUnsubscribe, this.receiptUnsubscribe, this.ackUnsubscribe, this.settingsUnsubscribe, this.appStateKeyRequestUnsubscribe];
        this.unsubscribe = undefined;
        this.notificationUnsubscribe = undefined;
        this.receiptUnsubscribe = undefined;
        this.ackUnsubscribe = undefined;
        this.settingsUnsubscribe = undefined;
        this.appStateKeyRequestUnsubscribe = undefined;
        try {
            for (const unsubscribe of unsubscribes) {
                this.callUnsubscribe(unsubscribe);
            }
        }
        finally {
            for (const timer of this.serviceTimers) {
                clearTimeout(timer);
            }
            this.serviceTimers.clear();
            this.locks.clear();
            this.receiveQueues.clear();
            this.overflowReceive = undefined;
            // HB-698 addendum 27: the retry-receipt chains are
            // detached with everything else — a restart starts
            // from empty chains, and the generation stamps on
            // the detached entries drop their queued receipts.
            this.retryReceiptChains.clear();
            this.overflowRetryChain = undefined;
        }
    }
    // ---- send ---------------------------------------------------------------
    /**
     * HB-1035 addendum 26: ask the primary for the app-state
     * keys the core's syncd fetch named. The request is a
     * protocol message to the account's own primary JID
     * (the companion's me id without its device part); the
     * primary answers with a key share, which the receive
     * path hands to the core. Fire-and-forget sync duty: a
     * send failure is contained by the caller.
     */
    async sendAppStateKeyRequest(keyIds) {
        if (this.disposed || keyIds.length === 0) {
            return;
        }
        const meId = this.portCreds()?.me?.id;
        if (typeof meId !== 'string' || meId.length === 0) {
            return;
        }
        const at = meId.indexOf('@');
        if (at <= 0) {
            return;
        }
        const user = meId.slice(0, at).split(':')[0];
        if (user === undefined || user.length === 0) {
            return;
        }
        await this.send(`${user}@s.whatsapp.net`, {
            appStateSyncKeyRequest: { keyIds: keyIds.slice(0, 16).map((keyId) => new Uint8Array(keyId)) }
        });
    }
    async send(chatJid, content, opts = {}) {
        // The generation this send belongs to (HB-698 addendum 18):
        // snapshotted at the head, before any await, because the
        // lock generations taken later cannot tell a send that
        // started before a dispose+restart from one that started
        // after it — its locks are minted in the new generation.
        // Every continuation below that can commit, emit,
        // dead-letter or encrypt re-checks it.
        const sendGeneration = this.generation;
        // A null options object is refused structurally (HB-780):
        // the `= {}` default covers only an omitted/undefined
        // argument, and dereferencing null here used to throw a raw
        // TypeError before any lock or dead-letter existed.
        if (opts === null || typeof opts !== 'object' || isArrayValue(opts)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send options must be an object when supplied');
        }
        // HB-1018 addendum 1: whitespace anywhere in the target
        // is no address — the length-only guard framed, encrypted
        // for and committed a ghost peer (' @s.whatsapp.net', ' '),
        // the send-side mirror of the receive-path rejection.
        // HB-982 addendum 28: the target string is capped too — an
        // unbounded JID framed and committed verbatim.
        // HB-1018 addendum 77: a lone-surrogate target takes
        // the invalid-target verdict below (its echo is
        // sanitised at the error boundary), not this
        // length/whitespace verdict — the digit-shape guard
        // refuses it as no address at all.
        if (typeof chatJid !== 'string' || chatJid.length === 0 || chatJid.length > MAX_CALLER_STRING_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/.test(chatJid)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send requires a non-empty chat JID within the length cap');
        }
        // HB-746 addendum 3: a target outside the known chat
        // domains — or inside one with a non-digit user part —
        // used to fall into the 1:1 encrypt branch and frame,
        // encrypt for and commit a ghost chat. The domain and
        // digit shape are refused here, before any lock or
        // dead-letter, like the broadcast/self refusals below.
        if (!isDigitChatAddress(chatJid)) {
            throw new errors_js_1.KernelError('messages/invalid-target', 'send target must be a user, group, broadcast or newsletter address with a digit user part', {
                chatId: chatJid
            });
        }
        // Snapshot the caller's opts and content exactly once, at
        // the head (HB-1004 addenda 4/11/13): validation used to
        // read getter-backed fields, the pinnedOpts spread read
        // them again, and the live content object was encoded,
        // retried, committed and dead-lettered — so a mutation
        // during any await (or a getter answering differently per
        // read) made the wire, the record and the dead letter
        // name different messages under one pinned id, and a
        // groupMembers mutation during distribution supplied an
        // outsider who was never validated. Everything below —
        // validation, resolution, lock, retry, commit — reads
        // only these snapshots.
        const rawOpts = opts;
        const snapshotOpts = {};
        // HB-1004 addendum 126: the snapshot reads are guarded — a
        // throwing opts getter escaped raw from send() instead of
        // the structured invalid-input verdict.
        try {
            for (const field of [
                'messageId',
                'retryResend',
                'alternateAddress',
                'allowLidWhenPnUnknown',
                'viewOnce',
                'aiLabel',
                'ephemeral',
                'legacyInteractive',
                'mentionFormat',
                'secureMetaServiceLabel'
            ]) {
                const value = rawOpts[field];
                if (value !== undefined) {
                    ;
                    snapshotOpts[field] = value;
                }
            }
            const suppliedSecret = rawOpts['messageSecret'];
            if (suppliedSecret !== undefined) {
                snapshotOpts.messageSecret =
                    suppliedSecret instanceof Uint8Array ? new Uint8Array(suppliedSecret) : suppliedSecret;
            }
            const peerBundle = rawOpts['peerBundle'];
            if (peerBundle !== undefined) {
                // HB-975 addendum 34: an array is not a bundle record.
                if (peerBundle === null || typeof peerBundle !== 'object' || isArrayValue(peerBundle)) {
                    throw new errors_js_1.KernelError('messages/invalid-input', 'send option peerBundle must be a bundle object when supplied');
                }
                snapshotOpts.peerBundle = (0, content_js_1.snapshotPlainValue)(peerBundle);
            }
            const groupMembers = rawOpts['groupMembers'];
            if (groupMembers !== undefined) {
                // HB-970 addendum 1: bounded snapshot (cap+1) — the full
                // spread materialised a 100,000-element list before the
                // cap check in assertValidGroupMembers could refuse it.
                // HB-982 addendum 60: the bound counts unique entries —
                // truncating the raw list at cap+1 cut a distinct tail
                // member behind cap-many copies of one member before the
                // deduplicated cap check could see it. A separate
                // examined budget refuses a lying iterator.
                if (isArrayValue(groupMembers)) {
                    const bounded = [];
                    const seenSnapshotMembers = new Set();
                    let examinedSnapshotMembers = 0;
                    for (const member of groupMembers) {
                        examinedSnapshotMembers++;
                        if (examinedSnapshotMembers > MAX_GROUP_MEMBERS * 64) {
                            throw new errors_js_1.KernelError('messages/invalid-input', `send option groupMembers must contain at most ${MAX_GROUP_MEMBERS} members`, {
                                memberCount: examinedSnapshotMembers
                            });
                        }
                        if (typeof member === 'string') {
                            if (seenSnapshotMembers.has(member)) {
                                continue;
                            }
                            seenSnapshotMembers.add(member);
                        }
                        bounded.push(member);
                        if (bounded.length > MAX_GROUP_MEMBERS) {
                            break;
                        }
                    }
                    snapshotOpts.groupMembers = bounded;
                }
                else {
                    snapshotOpts.groupMembers = groupMembers;
                }
            }
            const groupPeerBundles = rawOpts['groupPeerBundles'];
            if (groupPeerBundles !== undefined) {
                // HB-975 addendum 34: neither the map nor a bundle
                // value in it may be an array posing as a record.
                if (groupPeerBundles === null || typeof groupPeerBundles !== 'object' || isArrayValue(groupPeerBundles)) {
                    throw new errors_js_1.KernelError('messages/invalid-input', 'send option groupPeerBundles must be a bundle map object when supplied');
                }
                const snappedBundles = (0, content_js_1.snapshotPlainValue)(groupPeerBundles);
                for (const bundleValue of Object.values(snappedBundles)) {
                    if (bundleValue === null || typeof bundleValue !== 'object' || isArrayValue(bundleValue)) {
                        throw new errors_js_1.KernelError('messages/invalid-input', 'send option groupPeerBundles values must be bundle objects');
                    }
                }
                snapshotOpts.groupPeerBundles = snappedBundles;
            }
            // HB-1057: the fan-out lists take the same bounded
            // snapshot as groupMembers — validation and dedupe
            // run during the walk, the cap counts unique string
            // entries, and a separate examined budget refuses a
            // lying iterator. A non-array value rides through to
            // the up-front shape refusal below, exactly like
            // groupMembers.
            for (const [field, cap] of [
                ['peerDevices', MAX_FANOUT_DEVICES],
                ['ownDevices', MAX_FANOUT_DEVICES],
                ['statusAudience', MAX_STATUS_AUDIENCE]
            ]) {
                const list = rawOpts[field];
                if (list === undefined) {
                    continue;
                }
                if (isArrayValue(list)) {
                    const bounded = [];
                    const seenEntries = new Set();
                    let examinedEntries = 0;
                    for (const entry of list) {
                        examinedEntries++;
                        if (examinedEntries > cap * 64) {
                            throw new errors_js_1.KernelError('messages/invalid-input', `send option ${field} must contain at most ${cap} entries`, {
                                entryCount: examinedEntries
                            });
                        }
                        if (typeof entry === 'string') {
                            if (seenEntries.has(entry)) {
                                continue;
                            }
                            seenEntries.add(entry);
                        }
                        bounded.push(entry);
                        if (bounded.length > cap) {
                            break;
                        }
                    }
                    snapshotOpts[field] = bounded;
                }
                else {
                    snapshotOpts[field] = list;
                }
            }
        }
        catch (err) {
            // HB-1004 addendum 245: the instanceof question
            // itself throws on a revoked thrown value,
            // replacing this structured verdict with a raw
            // TypeError from inside the catch.
            if (isKernelErrorValue(err))
                throw err;
            throw new errors_js_1.KernelError('messages/invalid-input', 'send options could not be read');
        }
        opts = snapshotOpts;
        try {
            content = (0, content_js_1.snapshotPlainValue)(content);
        }
        catch (err) {
            // HB-960 addendum 1: oversize content is the builder's
            // deterministic refusal ('session/bad-protobuf-value',
            // the writer's per-field byte cap) — permanent, no
            // retry, no dead letter. The snapshot byte bound
            // (HB-982 addendum 14) now trips first on this path, so
            // its byte-bound refusal is re-labelled with the
            // builder's code here to keep the public contract; the
            // snapshot cap itself, its node-bound verdict, and
            // every other caller's 'content/invalid-shape' stand.
            if (isKernelErrorValue(err) &&
                (0, safe_render_js_1.safeErrorCode)(err) === 'content/invalid-shape' &&
                (0, safe_render_js_1.safeErrorContext)(err)['snapshotBound'] === 'bytes') {
                throw new errors_js_1.SessionError('bad-protobuf-value', safeErrorMessage(err), { snapshotBound: 'bytes' });
            }
            throw err;
        }
        // The content shape is validated up front (HB-809): a
        // malformed content value (not an object, no known shape
        // key, or several shape keys) used to sail through send()
        // — both contentKindOf calls here sat inside error-swallowing
        // try/catch blocks — and was only refused inside sendOnce,
        // where sendWithRetry recorded it as a dead letter: a caller
        // input error filed as a delivery failure, polluting the
        // dead-letter list and its event. Refusing it here, before
        // the lock, mirrors the messageId / groupMembers checks: the
        // caller gets the same structured 'content/invalid-content'
        // and nothing is recorded. Value-level content failures (an
        // empty text, say) still surface from the builder inside
        // sendOnce exactly as before.
        (0, message_proto_js_1.contentKindOf)(content);
        // HB-973: keyless non-plaintext media is refused up front,
        // before the lock and any dead-letter, for the same reason
        // as the HB-809 family — it is a caller input error, not a
        // delivery failure.
        (0, exports.assertSendableMedia)(content);
        // A non-string alternateAddress is refused up front
        // (HB-809 addendum 1): send()'s own address resolution
        // swallows the 'identity/invalid-outbound-input' refusal
        // (a failed resolution is reproduced inside sendOnce by
        // design), so the mistyped value used to reach sendOnce,
        // throw there, and dead-letter — the same caller-input
        // pollution as HB-809, under a code prefix the content
        // check cannot see. The refusal here carries the identity
        // layer's own code and message.
        if (opts.alternateAddress !== undefined && typeof opts.alternateAddress !== 'string') {
            throw new errors_js_1.KernelError('identity/invalid-outbound-input', 'outbound address input must be an object with a non-empty string address and a string contentKind');
        }
        // The group member list is type-validated up front (HB-762):
        // a non-array list, or a non-string / empty member, used to
        // reach the distribution path and throw a raw TypeError,
        // which the retry path then dead-lettered under
        // 'messages/unknown-error' — hiding a caller input error.
        // Refusing it here, before the lock, mirrors the messageId
        // validation below; the distribution path re-checks it as a
        // second line for its other callers.
        if (opts.groupMembers !== undefined) {
            assertValidGroupMembers(opts.groupMembers);
        }
        // HB-1057: the fan-out lists are shape-validated up
        // front on the same terms — a non-array list or a
        // non-string entry is a caller input error, refused
        // before the lock with no dead letter. The account
        // binding (peerDevices naming the target account,
        // ownDevices naming ours) is judged in sendOnce,
        // where the resolved target and self JID are known.
        for (const [field, cap] of [
            ['peerDevices', MAX_FANOUT_DEVICES],
            ['ownDevices', MAX_FANOUT_DEVICES],
            ['statusAudience', MAX_STATUS_AUDIENCE]
        ]) {
            const list = opts[field];
            if (list === undefined) {
                continue;
            }
            if (!isArrayValue(list) || list.length > cap || list.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
                throw new errors_js_1.KernelError('messages/invalid-input', `send option ${field} must be an array of at most ${cap} non-empty string JIDs`, {
                    chatId: chatJid
                });
            }
        }
        // A newsletter channel is not a 1:1 peer (HB-746), but it is
        // no longer refused here (D-1768-A): channels never build a
        // Signal session with a follower (the receive path's HB-691
        // premise), so a channel target must never fall into the 1:1
        // encrypt branch — that manufactured a permanent
        // 'messages/no-session' plus a dead letter. sendOnce now has
        // a dedicated third branch for channel targets that sends
        // the proto as a <plaintext> child with no encryption, so
        // the send proceeds through the normal lock/store path keyed
        // on the channel JID.
        // A caller-supplied message id must be a non-empty string
        // (HB-658 + addendum 1): an empty id was committed verbatim
        // (frame id="", colliding store records), and a non-string id
        // was dropped by the stanza encoder entirely — the frame left
        // with NO id while the record sat under a numeric store key
        // no string lookup could ever find. Both are false successes;
        // refuse them here, mirroring the chatJid check above.
        // HB-1018 addendum 1: a whitespace-bearing id is refused
        // the same way — it framed and committed verbatim under a
        // store key no receipt could ever name.
        // HB-982 addendum 28: a caller id is capped too — a
        // 200.000-character id framed verbatim under one store key.
        if (opts.messageId !== undefined && (typeof opts.messageId !== 'string' || opts.messageId.length === 0 || opts.messageId.length > MAX_CALLER_STRING_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(opts.messageId))) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send option messageId must be a non-empty string within the length cap when supplied', {
                messageIdType: typeof opts.messageId
            });
        }
        // The lock is keyed on the RESOLVED address (HB-556): two
        // callers naming the same peer in different address forms
        // resolve to one target, and serialisation must follow the
        // target, not the caller's spelling. A resolution failure is
        // not thrown here — sendOnce reproduces it inside the
        // retry/dead-letter path, exactly as before.
        //
        // The resolution is also PINNED for the whole call (HB-556
        // addendum 1): the identity map mutates at runtime — an
        // inbound stanza can teach a LID<->PN link between this
        // resolution and a retry attempt — and re-resolving per
        // attempt let a second send to the same peer take the OTHER
        // form's lock and complete while this one was still in
        // flight. Lock and target come from this one decision.
        let lockKey = chatJid;
        let resolvedTarget;
        try {
            resolvedTarget = (0, content_js_1.assertAddressable)((0, message_proto_js_1.contentKindOf)(content), chatJid, {
                ...(opts.alternateAddress !== undefined ? { alternateAddress: opts.alternateAddress } : {}),
                ...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
                identity: this.portIdentity
            }).address;
            lockKey = resolvedTarget;
        }
        catch {
            lockKey = chatJid;
            resolvedTarget = undefined;
        }
        // A key-bearing content names the message it acts on
        // (HB-914 addendum 3): its key.chat used to be validated
        // only as a string, never bound to the chat this send
        // targets, so a reaction/delete/pin/vote/edit aimed at
        // one chat's message could depart to another chat and
        // commit under the target while its key named a third
        // party's message. Refuse an unbound key chat here,
        // before the lock and with no dead letter — a caller
        // input error, like the group-members refusal below.
        this.assertTargetBoundKeys(content, resolvedTarget ?? chatJid, chatJid, opts.groupMembers);
        // HB-1057: the fan-out lists' account binding is also
        // judged here, before the lock — sendOnce re-checks it
        // as the second line, but a caller naming another
        // account's device (or a ghost audience entry) is a
        // caller input error, and dead-lettering it as a
        // delivery failure would misname the condition
        // (the HB-746 pattern).
        if (opts.peerDevices !== undefined && opts.peerDevices.length > 0) {
            const boundTarget = resolvedTarget ?? chatJid;
            if (this.validatedDeviceEntries(opts.peerDevices, boundTarget) === undefined) {
                throw new errors_js_1.KernelError('messages/invalid-input', 'send option peerDevices must name devices of the target account', {
                    chatId: chatJid
                });
            }
        }
        if (opts.ownDevices !== undefined && opts.ownDevices.length > 0) {
            const selfJid = this.selfJidOf();
            if (selfJid !== undefined && this.validatedDeviceEntries(opts.ownDevices, selfJid) === undefined) {
                throw new errors_js_1.KernelError('messages/invalid-input', 'send option ownDevices must name devices of our own account', {
                    chatId: chatJid
                });
            }
        }
        if (opts.statusAudience !== undefined && opts.statusAudience.some((entry) => !isDigitUserAddress(entry))) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send option statusAudience must name user addresses', {
                chatId: chatJid
            });
        }
        // HB-1057 addendum 2: an audience entry naming our own
        // address is refused here, before the lock — the status
        // branch used to encrypt for our own slot, fail
        // no-session, and dead-letter the post as a delivery
        // failure for what is a caller input error (the
        // HB-746 pattern). The comparison is over address
        // form sets, so a linked alternate spelling of
        // ourselves is refused identically; sendOnce repeats
        // the refusal for credentials that recover mid-send.
        if (opts.statusAudience !== undefined && opts.statusAudience.some((entry) => this.isSelfAddress(entry))) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'send option statusAudience must not name our own address', {
                chatId: chatJid
            });
        }
        // A group send without members is refused up front
        // (HB-809 addendum 2): the distribution path inside
        // sendOnce throws 'messages/group-members-required' before
        // any frame is built, and sendWithRetry dead-lettered that
        // caller error as a delivery failure. Refusing it here —
        // on the resolved target's class, falling back to the
        // caller's spelling when resolution failed — gives the
        // caller the same structured error with no dead letter,
        // mirroring the HB-762 shape check above. sendOnce keeps
        // its own check as the second line for its other callers.
        if ((0, identity_js_1.classifyAddress)(resolvedTarget ?? chatJid) === 'group' &&
            (opts.groupMembers === undefined || opts.groupMembers.length === 0)) {
            throw new errors_js_1.KernelError('messages/group-members-required', 'a group send requires groupMembers: the sender-key distribution is encrypted per recipient and is never broadcast in the clear', { chatId: chatJid });
        }
        // A broadcast target is refused up front (HB-746 addendum
        // 1): there is no broadcast branch in sendOnce — no
        // per-recipient encryption plus participants node exists
        // for it — so the target used to fall into the 1:1 encrypt
        // branch, manufacture a ghost peer out of the broadcast
        // address itself, and fail permanently as
        // 'messages/no-session' plus a dead letter: a misleading
        // diagnosis for an unsupported address class. Refusing it
        // here, before the lock and with no dead letter, mirrors
        // the group-members refusal above.
        if ((0, identity_js_1.classifyAddress)(resolvedTarget ?? chatJid) === 'broadcast') {
            // HB-1057: the status surface is the one broadcast
            // address this path now builds — a status post fans
            // out per audience device through the participants
            // path in sendOnce. It still needs its audience:
            // without one there is nobody to encrypt for, and
            // every other broadcast list keeps the refusal
            // (the BroadcastRelay surface owns list delivery).
            const isStatusPost = (resolvedTarget ?? chatJid) === 'status@broadcast';
            if (!isStatusPost || opts.statusAudience === undefined || opts.statusAudience.length === 0) {
                throw new errors_js_1.KernelError('messages/broadcast-unsupported', isStatusPost
                    ? 'a status post needs a statusAudience: the status stanza is encrypted per audience device and an empty audience has no recipient'
                    : 'sending to a broadcast address is not supported: broadcast delivery needs per-recipient encryption that this send path does not build', { chatId: chatJid });
            }
        }
        // A send to OUR OWN address is refused up front too
        // (HB-746 addendum 2): self is a user-class address, so it
        // used to fall into the 1:1 encrypt branch and fail
        // permanently as 'messages/no-session' plus a dead letter —
        // the same misleading diagnosis as the broadcast class,
        // because no in-tree path can ever build a session with
        // ourselves (bundle processing is caller/receipt driven,
        // and receipts from ourselves are dropped). Refusing it
        // here, before the lock and with no dead letter, names the
        // real condition. The check runs on the resolved target
        // (falling back to the caller's spelling) and compares
        // address FORM SETS via isSelfAddress, so a self-send under
        // a linked alternate form is refused identically.
        const selfTarget = resolvedTarget ?? chatJid;
        if ((0, identity_js_1.classifyAddress)(selfTarget) === 'user-pn' || (0, identity_js_1.classifyAddress)(selfTarget) === 'user-lid') {
            // HB-790 addendum 6: the self-exclusion below needs
            // a readable self JID. With unreadable credentials
            // isSelfAddress answers false for every target, so
            // a self-send used to fall into the 1:1 encrypt
            // branch and fail as a permanent no-session dead
            // letter — a misleading diagnosis for a condition
            // that is not a delivery failure. The send is not
            // refused here, though: a peer send under the same
            // unreadable credentials is a recorded degradation
            // that still delivers (addenda 1 + 5), and only a
            // target that cannot be proven not-self may be
            // refused. A successful encryption is that proof —
            // no session with ourselves can exist — so the
            // refusal lands where the proof fails: sendWithRetry
            // converts a no-session verdict under unreadable
            // credentials into the credentials verdict, with
            // no dead letter.
            // HB-1035 addendum 26: the one self-addressed send
            // this path must carry is the app-state key
            // request to the primary device. The primary is a
            // distinct signal address from this companion, and
            // the bundle fetch (HB-1056) establishes its
            // session, so the no-session premise above does
            // not hold for it. Every other self-send keeps the
            // refusal.
            const isKeyRequest = 'appStateSyncKeyRequest' in content && content.appStateSyncKeyRequest !== undefined;
            if (!isKeyRequest && this.isSelfAddress(selfTarget)) {
                throw new errors_js_1.KernelError('messages/self-send-unsupported', 'sending to our own address is not supported: no signal session with ourselves can ever be established on this send path', { chatId: chatJid });
            }
        }
        // The viewOnce option is validated up front (HB-960): it
        // used to pass verbatim into the proto builder, where a
        // value outside 'v1' | 'v2' | 'v2ext' missed the field
        // table and threw the protobuf writer's deterministic
        // 'session/bad-protobuf-value' — which the retry path then
        // burned the whole budget on and dead-lettered. Refusing
        // it here, before the lock, mirrors the messageSecret /
        // mentionFormat refusals in the content layer.
        if (opts.viewOnce !== undefined &&
            opts.viewOnce !== 'v1' &&
            opts.viewOnce !== 'v2' &&
            opts.viewOnce !== 'v2ext') {
            throw new errors_js_1.KernelError('messages/invalid-input', "send option viewOnce must be one of 'v1', 'v2' or 'v2ext' when supplied", {
                viewOnceType: typeof opts.viewOnce
            });
        }
        // The remaining send options are validated the same way
        // (HB-960 addendum 2): an unrecognised mentionFormat used
        // to reach the mention reconciler, whose structured
        // refusal is swallowed fail-open there, and a truthy
        // non-boolean ephemeral / aiLabel /
        // secureMetaServiceLabel (and, HB-960 addendum 3,
        // legacyInteractive / allowLidWhenPnUnknown, whose truthy
        // non-booleans were silently ignored or misdiagnosed as
        // address-held) missed every strict `=== true`
        // consumer downstream — the frame left WITHOUT the
        // envelope the caller asked for while the committed
        // record stored the value verbatim, so a retry-receipt
        // re-send repeated the silent omission. Refuse them here,
        // before the lock, like viewOnce above.
        if (opts.mentionFormat !== undefined &&
            opts.mentionFormat !== 'pn' &&
            opts.mentionFormat !== 'lid' &&
            opts.mentionFormat !== 'keep') {
            throw new errors_js_1.KernelError('messages/invalid-input', "send option mentionFormat must be one of 'pn', 'lid' or 'keep' when supplied", {
                mentionFormatType: typeof opts.mentionFormat
            });
        }
        for (const optionName of ['ephemeral', 'aiLabel', 'secureMetaServiceLabel', 'legacyInteractive', 'allowLidWhenPnUnknown', 'retryResend']) {
            const optionValue = opts[optionName];
            if (optionValue !== undefined && typeof optionValue !== 'boolean') {
                throw new errors_js_1.KernelError('messages/invalid-input', `send option ${optionName} must be a boolean when supplied`, {
                    option: optionName,
                    optionType: typeof optionValue
                });
            }
        }
        // A caller-supplied id that is already committed as an
        // OUTBOUND message with DIFFERENT content is refused
        // (HB-737): the second frame would leave under the same id,
        // the peer's dedup would hide it, and the store commit would
        // silently overwrite the first record. The same id with
        // IDENTICAL content is the legitimate re-send shape
        // (HB-533 — a retry receipt answers exactly that way) and
        // stays allowed. This first check runs before the lock: it
        // reads only committed records, which the per-chat lock
        // already serialised for every earlier send. It is NOT
        // sufficient on its own (HB-737 addendum 2): two CONCURRENT
        // sends with the same id both pass it before either commits,
        // so sendOnce repeats the identical check inside the lock,
        // before its frame is built or sent.
        if (opts.messageId !== undefined) {
            await this.assertNoConflictingCommittedId(this.duplicateGuardCandidates([chatJid, ...(resolvedTarget !== undefined ? [resolvedTarget] : [])]), opts.messageId, content, opts.retryResend);
            // HB-698 addendum 18: disposal (with or without a
            // restart) during the pre-lock duplicate check must
            // not let this stale send take fresh locks and run
            // to completion in the new generation.
            if (this.disposed || this.generation !== sendGeneration) {
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                    chatId: chatJid
                });
            }
        }
        // One message id is pinned for the whole call (HB-557): a
        // retry re-sends the SAME message, so every attempt must carry
        // the id the first attempt used — regenerating per attempt
        // would deliver duplicates under different ids and defeat the
        // receiver's dedup. A caller-supplied id is honoured as-is.
        // Whether the id came from the caller is recorded BEFORE
        // pinning: sendOnce's post-encrypt revalidation (HB-556
        // addendum 5) applies only to caller-supplied ids, and the
        // pin below would erase the distinction.
        const callerSuppliedMessageId = opts.messageId !== undefined;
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
            // The pinning condition is the generate condition itself
            // (kindStampsMessageSecret, HB-634 addendum 1): a
            // hand-copied subset here missed richTagCard when that
            // kind landed, and its retries re-stamped a fresh secret
            // per attempt under the pinned id.
            if (kind !== undefined && (0, content_js_1.kindStampsMessageSecret)(kind, pinnedOpts.secureMetaServiceLabel)) {
                pinnedOpts.messageSecret = new Uint8Array((0, node_crypto_1.randomBytes)(32));
            }
        }
        // The lock is taken on EVERY address form of the peer known
        // at this moment (HB-556 addendum 1): the caller's spelling,
        // the resolved target, and the identity map's linked forms of
        // both. A send that started before a LID<->PN link was
        // learned holds only the form it knew; a later send — which
        // resolves through the now-known link to the OTHER form —
        // would otherwise take that form's free lock and complete
        // while the first send is still in flight, two concurrent
        // sends to one peer under two locks. Locking every known
        // form makes the later send wait on the form the earlier
        // send holds. Forms are acquired in sorted order so two
        // multi-form sends can never deadlock each other, and the
        // set is almost always a single form (unlinked peers, groups
        // and every non-user address have no second form).
        const lockForms = new Set([lockKey, chatJid]);
        try {
            for (const base of [chatJid, lockKey]) {
                const pn = this.identityFormOf(this.portIdentity.pnFor(base));
                if (pn !== undefined) {
                    lockForms.add(pn);
                }
                const lid = this.identityFormOf(this.portIdentity.lidFor(base));
                if (lid !== undefined) {
                    lockForms.add(lid);
                }
            }
        }
        catch {
            // A malformed identity form never widens or blocks the
            // lock set already collected.
        }
        // The device-stripped (bare) form of every form above joins
        // the set (HB-556 addendum 4): the identity map keys peers
        // device-stripped, so a device form and its bare form are
        // ONE peer account for locking — yet the enumeration above
        // never produced the bare form of a device-spelled
        // address, so a send to '628…:5@…' and a send to '628…@…'
        // took different locks and encrypted concurrently for the
        // same peer. The equivalence is computable locally from
        // the string itself: no link needs to be learned and no
        // window needs to pass. HB-1045 keeps the lock cross-form
        // deliberately: sessions are per device now, but sends to
        // two devices of one peer still serialise — they share
        // the store mirror, the dedup namespace and the retry
        // budgets, and per-device locks would race those.
        for (const form of [...lockForms]) {
            const bare = deviceStrippedJid(form);
            if (bare !== undefined) {
                lockForms.add(bare);
            }
        }
        const lockHandles = [];
        // ONE deadline governs the whole multi-form acquisition
        // (HB-556 addendum 2): each form's wait gets only the time
        // left of the single bound, so the total wait is at most
        // lockTimeoutMs however many forms the peer has — per-form
        // timers used to let the total reach N× the bound while the
        // FIRST form's hold timer (armed at its own acquisition)
        // ate the send's hold budget from the other side.
        const lockWaitStartedAt = this.safeNow();
        try {
            for (const form of [...lockForms].sort()) {
                const remainingWaitMs = this.lockTimeoutMs - (this.safeNow() - lockWaitStartedAt);
                if (remainingWaitMs <= 0) {
                    throw new errors_js_1.KernelError('messages/lock-timeout', `per-chat lock for ${chatJid} was not acquired within ${this.lockTimeoutMs}ms across all address forms`, { chatId: chatJid, timeoutMs: this.lockTimeoutMs });
                }
                const handle = await this.acquireLock(form, remainingWaitMs);
                // HB-927: observe the handle's `expired` from the
                // moment it exists. The observation race further
                // down is only built once EVERY form is held — when
                // a later form's acquisition fails at the deadline,
                // this handle is released in the catch below, but
                // its hold timer (armed at acquisition, with the
                // same deadline) may already have rejected
                // `expired`, and a release cannot retract a rejection
                // that already happened: without an observer it
                // surfaced as an unhandledRejection
                // 'messages/lock-timeout' and crashed the host.
                void handle.expired.catch(() => { });
                lockHandles.push(handle);
            }
        }
        catch (err) {
            for (const handle of lockHandles) {
                handle.release();
            }
            throw err;
        }
        // The hold bound starts NOW, with every form held (HB-556
        // addendum 2): re-arming each handle's hold watchdog gives
        // the send a full hold bound from this moment instead of
        // whatever was left of the first form's timer.
        for (const handle of lockHandles) {
            handle.rearmHold?.();
        }
        // After the lock wait, EVERY send re-resolves and re-checks
        // its target's forms against the locked set (HB-556
        // addendum 3, extended by addendum 5): a LID<->PN link
        // learned DURING that wait (an inbound stanza is exactly
        // what teaches it) can rewrite the target to a form this
        // send never locked. Addendum 3 ran this gate only when the
        // ENTRY resolution had failed — but a send whose entry
        // resolution SUCCEEDED under the pre-link form was just as
        // exposed: two pre-link sends addressed under the two
        // different forms of one peer each resolved successfully,
        // took different locks, and ran concurrently once the link
        // landed mid-flight, defeating the HB-737 duplicate-id
        // guard (the same id left twice with different content).
        // If the re-resolved target's CURRENT forms are not all in
        // the locked set, the send refuses with a structured error
        // and the host retries through send() with a correct lock
        // set. A failed re-resolution changes nothing: a send that
        // entered unresolved stays unresolved (sendOnce reproduces
        // the failure inside the retry/dead-letter path), and a
        // send that entered resolved keeps its pinned target.
        {
            let reresolved;
            try {
                reresolved = (0, content_js_1.assertAddressable)((0, message_proto_js_1.contentKindOf)(content), chatJid, {
                    ...(opts.alternateAddress !== undefined ? { alternateAddress: opts.alternateAddress } : {}),
                    ...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
                    identity: this.portIdentity
                }).address;
            }
            catch {
                reresolved = undefined;
            }
            if (reresolved !== undefined) {
                const reresolvedForms = this.addressFormsOf(reresolved);
                if ([...reresolvedForms].some((form) => !lockForms.has(form))) {
                    for (const handle of lockHandles) {
                        handle.release();
                    }
                    throw new errors_js_1.KernelError('messages/address-changed', `the resolved target for ${chatJid} changed to ${reresolved} while waiting for the chat lock; retry the send so it locks the new address form`, { chatId: chatJid, resolvedTarget: reresolved });
                }
                if (resolvedTarget === undefined) {
                    resolvedTarget = reresolved;
                }
            }
        }
        const lock = {
            release: () => {
                for (const handle of lockHandles) {
                    handle.release();
                }
            },
            expired: Promise.race(lockHandles.map((handle) => handle.expired))
        };
        const lockAcquiredAt = this.safeNow();
        // The generations the locks were taken in (HB-698 addendum 4):
        // sendOnce refuses to send under an entry from an older
        // generation — a dispose+restart between acquisition and
        // the frame leaving must not revive the send under a
        // detached lock.
        const lockGenerations = lockHandles.map((handle) => handle.generation ?? this.generation);
        const operation = this.sendWithRetry(chatJid, content, pinnedOpts, resolvedTarget, lockGenerations, lockForms, callerSuppliedMessageId, sendGeneration);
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
                // HB-981: the abandon horizon is re-armed while a
                // sender-key distribution is in flight. A group
                // distribution's worst case (pending members ×
                // distribution attempts × the provider's operation
                // bound, per send attempt) can legitimately exceed
                // the horizon; releasing the lock mid-distribution
                // let the next send to the same group acquire it
                // and put its frame on the wire BEFORE this send's
                // frame — per-chat serialisation broken, and the
                // in-lock duplicate-id guard with it. Distribution
                // work is bounded by the provider's own operation
                // timeouts and the retry budgets, so the send still
                // settles; the watchdog keeps watching and fires
                // on the first horizon after the distribution ends.
                // HB-981 addendum 2: only THIS lock's own group
                // distribution re-arms the horizon. The counter
                // used to be service-global, so any group's
                // distribution held the abandon of an unrelated
                // stuck chat — a 1:1 send whose transport died
                // stayed locked while group traffic kept the
                // global count above zero at every horizon. The
                // locked forms name every spelling of this chat,
                // so a distribution keyed under any of them is
                // this chat's own.
                let abandonTimer;
                const armAbandon = () => {
                    abandonTimer = this.setServiceTimer(() => {
                        if (this.disposed) {
                            return;
                        }
                        if (this.groupDistributionInFlightFor(lockForms)) {
                            armAbandon();
                            return;
                        }
                        this.busEmit('messages.lock-abandoned', { chatId: lockKey, heldMs: this.safeNow() - lockAcquiredAt });
                        lock.release();
                    }, this.lockAbandonMs);
                };
                armAbandon();
                void tracked.catch(() => undefined).then(() => {
                    if (abandonTimer !== undefined) {
                        this.clearServiceTimer(abandonTimer);
                    }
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
    /**
     * HB-1044 addendum 8: one send-path signal call, wrapped
     * like the send port (addendum 7). The signal provider
     * is a host seam: a plain Error from a host store hiccup
     * used to escape send() uncoded, read as non-transient,
     * and dead-letter on the first attempt — while the same
     * failure as a structured SignalError retries and
     * recovers. A foreign throw becomes the canonical
     * transient SignalError for the operation (the in-tree
     * engine's own codes, message preserved so the
     * no-session classification keeps its evidence);
     * structured errors keep their own code.
     */
    async signalCall(code, what, call) {
        try {
            return await call();
        }
        catch (err) {
            // HB-1004 addendum 224: a provider throwing a
            // revoked proxy made the instanceof question
            // throw afresh, so the wrap below never ran
            // and send() rejected raw instead of with the
            // operation's structured code.
            if (isKernelErrorValue(err)) {
                throw err;
            }
            throw new errors_js_1.SignalError(code, `${what}: ${safeErrorMessage(err)}`, { cause: safeErrorMessage(err) });
        }
    }
    async sendStanza(node) {
        try {
            await this.sendStanzaPort(node);
        }
        catch (err) {
            // HB-1044 addendum 7: the send port is a host seam,
            // and a host port that rejects with a plain Error
            // used to escape send() uncoded, skip every retry
            // budget (isTransient only knew the structured
            // families) and dead-letter on the first attempt.
            // A foreign rejection is the canonical transient
            // transport failure: wrap it coded so the budgets
            // run; structured errors keep their own code.
            if (isKernelErrorValue(err)) {
                throw err;
            }
            throw new errors_js_1.TransportError('send-failed', `the send port rejected the stanza: ${safeErrorMessage(err)}`, {
                cause: safeErrorMessage(err)
            });
        }
    }
    async sendStanzaPort(node) {
        if (this.portSendNodeTracked !== undefined) {
            await this.portSendNodeTracked(node);
        }
        else {
            // HB-676 addendum 29: sendNode is typed void, so an
            // async host implementation is type-legal — discarding
            // its promise resolved and committed the send before
            // the frame left, and its rejection orphaned with no
            // dead letter. Await whatever it returns, thenable or
            // not, so a failure enters retry/dead-letter exactly
            // like a synchronous throw.
            await (0, thenable_js_1.adoptThenable)(this.portSendNode(node));
        }
    }
    /**
     * Fire-and-forget receipt handoff (HB-676 addendum 29): a
     * synchronous throw and an async rejection both surface on
     * 'messages.receipt-failed'; onConfirmed runs only once the
     * handoff is known good (immediately for a synchronous port,
     * on resolution for a thenable one), so dedup marking never
     * claims a receipt the port failed to take.
     */
    sendReceiptNode(node, chatId, id, onConfirmed) {
        let result;
        try {
            result = this.portSendNode(node);
            // HB-1004 addendum 51: the thenable check reads the
            // port return's `then` — a throwing getter there used
            // to escape raw past the port-call try and swallow the
            // pipeline's emit after a landed commit.
            // HB-676 addendum 114: that read is the ONLY read —
            // the pinned wrapper carries it into adoption, so a
            // flipping getter can no longer confirm a handoff
            // whose thenable was never actually invoked.
            const pinned = pinnedThenableOf(result);
            if (pinned !== undefined) {
                settleThenable(pinned, () => onConfirmed?.(), (err) => {
                    // HB-698 addendum 19: the port promise can
                    // reject after dispose() — a dead service
                    // announces nothing on the shared bus.
                    if (!this.disposed) {
                        this.busEmit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) });
                    }
                });
                return;
            }
        }
        catch (err) {
            if (!this.disposed) {
                this.busEmit('messages.receipt-failed', { chatId, id, code: errorCodeOf(err) });
            }
            return;
        }
        onConfirmed?.();
    }
    /**
     * The retry backoff wait, guarded (HB-676 addendum 5): an
     * injected sleep that throws when called used to escape the
     * backoff sites raw — the constructor's typeof check cannot
     * see a call-time throw — bypassing the dead-letter record in
     * sendWithRetry and reaching the caller as an un-coded error.
     * A throwing sleep degrades to the structured backoff failure
     * here; callers route it through their normal failure path.
     */
    async sleepOrStructured(ms) {
        try {
            // HB-676 addendum 47: adopt the sleep result through
            // the isolating pattern — bare await assimilation
            // discards a rejected promise a foreign then()
            // returns, orphaning it.
            await (0, thenable_js_1.adoptThenable)(this.sleep(ms));
        }
        catch (err) {
            // HB-1004 addendum 224: a sleep that throws a
            // revoked proxy made the instanceof question
            // itself throw, replacing the backoff-failed
            // verdict below with a raw TypeError.
            if (isKernelErrorValue(err)) {
                throw err;
            }
            throw new errors_js_1.KernelError('messages/backoff-failed', 'the injected retry backoff sleep failed', {
                cause: safeErrorMessage(err)
            });
        }
    }
    /**
     * The candidate chat set for the duplicate-id guard: the forms
     * a send is addressed under PLUS each form's linked alternate
     * (HB-737 addendum 3). A record committed under the PN form
     * before the LID<->PN link was learned is invisible to a
     * LID-addressed send that only consults the forms it uses —
     * both frames then leave under one id and the store ends up
     * holding two records for it. The retry-receipt lookup already
     * widens its keys this way (alternateFormsOf); the guard now
     * consults the same space.
     */
    duplicateGuardCandidates(forms) {
        const candidates = new Set();
        for (const form of forms) {
            candidates.add(form);
            // The device-stripped (bare) form of every form joins
            // the set (HB-737 addendum 5): the lock set has keyed
            // the bare form since HB-556 addendum 4 — a device form
            // and its bare form are ONE peer — but the guard never
            // consulted it, so a record committed under the bare
            // form was invisible to a send addressed to the device
            // form (and vice versa): the same caller id left twice
            // under two spellings of one peer, with different
            // content, and the store ended up holding both.
            const bare = deviceStrippedJid(form);
            if (bare !== undefined) {
                candidates.add(bare);
            }
            for (const alternate of this.alternateFormsOf(form)) {
                candidates.add(alternate);
                const alternateBare = deviceStrippedJid(alternate);
                if (alternateBare !== undefined) {
                    candidates.add(alternateBare);
                }
            }
        }
        return candidates;
    }
    /**
     * The HB-737 duplicate-id guard, shared by send() (before the
     * lock) and sendOnce (inside the lock, HB-737 addendum 2): a
     * caller-supplied id already committed as an OUTBOUND message
     * with DIFFERENT content is refused as
     * 'messages/duplicate-message-id'; the same id with IDENTICAL
     * content is the HB-533 legitimate re-send and passes. An id
     * already committed as an INBOUND message is refused too
     * (HB-737 addendum 4), under its own code. The inbound record
     * is read explicitly (HB-910 addendum 1): the store's get()
     * prefers the outbound record, so when both records coexist
     * under one id the peer's record would otherwise be shadowed
     * there and a re-send with content identical to our outbound
     * record would sail through — its frame leaving under an id
     * the peer already used for their own message. A store read
     * that fails degrades to "no record" — the guard must never
     * fabricate a refusal from a broken store.
     *
     * A retry-receipt re-send (isRetryResend) is exempt from the
     * inbound-collision branch only: it replays OUR OWN stored
     * outbound message at the peer's explicit request, it does not
     * mint a new send under the id, and the receipt by construction
     * names our message (HB-694). The outbound different-content
     * branch still applies to it.
     */
    async assertNoConflictingCommittedId(candidates, messageId, content, isRetryResend = false) {
        for (const candidate of candidates) {
            let existing;
            let inbound;
            try {
                existing = await this.storeGet(candidate, messageId);
                // A host store without getInbound falls back to
                // get() here — the old, shadow-blind behaviour for
                // colliding ids only; the inbound-only case still
                // refuses through the !fromMe check below.
                inbound = this.storeGetInboundFn !== undefined ? await this.storeGetInbound(candidate, messageId) : existing;
            }
            catch {
                existing = undefined;
                inbound = undefined;
            }
            if (inbound !== undefined && !inbound.fromMe && !isRetryResend) {
                throw new errors_js_1.KernelError('messages/inbound-id-collision', `message id ${messageId} is already committed for ${candidate} as an inbound message`, { chatId: candidate, messageId });
            }
            if (existing !== undefined && existing.fromMe) {
                const existingKey = canonicalContentKey(existing.content);
                const newKey = canonicalContentKey(content);
                if (existingKey === undefined || newKey === undefined || existingKey !== newKey) {
                    throw new errors_js_1.KernelError('messages/duplicate-message-id', `message id ${messageId} is already committed for ${candidate} with different content`, {
                        chatId: candidate,
                        messageId
                    });
                }
            }
            // HB-737 addendum 7: when the store cannot answer
            // for this candidate because the bare-form mirror
            // commit failed, the remembered content key judges
            // the re-send instead — identical content stays the
            // legitimate HB-533 re-send, anything else (or an
            // unkeyable side) is refused exactly as a stored
            // record would refuse it.
            if (existing === undefined) {
                const fallback = this.mirrorFallbacks.get(this.ackRejectionKey(candidate, messageId));
                if (fallback !== undefined) {
                    const newKey = canonicalContentKey(content);
                    if (fallback.contentKey === undefined || newKey === undefined || fallback.contentKey !== newKey) {
                        throw new errors_js_1.KernelError('messages/duplicate-message-id', `message id ${messageId} is already committed for ${candidate} with different content`, {
                            chatId: candidate,
                            messageId
                        });
                    }
                }
            }
        }
    }
    async sendWithRetry(chatJid, content, opts, resolvedTarget, lockGenerations = [], lockForms, callerSuppliedMessageId, sendGeneration = this.generation) {
        let attempts = 0;
        for (;;) {
            // A send already in flight when the service is disposed
            // stops at the next attempt boundary (HB-698 addendum 1):
            // no further attempts run and no dead-letter is emitted on
            // the shared bus after disposal — the caller simply gets
            // the structured disposed error.
            // The generation joins the check (HB-698 addendum 18):
            // after a dispose+RESTART `disposed` is false again, so
            // only the snapshot tells this stale send from a fresh
            // one — without it the next attempt encrypted in the
            // new generation before the post-encrypt check refused.
            if ((this.disposed || this.generation !== sendGeneration) && attempts > 0) {
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send retry backoff', {
                    chatId: chatJid
                });
            }
            attempts += 1;
            try {
                return await this.sendOnce(chatJid, content, opts, attempts, resolvedTarget, lockGenerations, lockForms, callerSuppliedMessageId);
            }
            catch (err) {
                // HB-790 addendum 6: a no-session verdict on a
                // user-class send while the host credentials
                // cannot be read does not prove the target is a
                // peer — a self-send lands here identically,
                // because no session with ourselves can exist
                // and the unreadable credentials disabled the
                // self-exclusion gate. Name the actionable
                // condition instead: the credentials verdict,
                // which the dead-letter exclusion below already
                // keeps out of the dead-letter list, so the
                // host retries once credentials recover and
                // only then learns whether a session is truly
                // missing. A send whose encryption succeeded
                // never reaches this catch — that success is
                // the proof the target is not ourselves.
                if (errorCodeOf(err) === 'messages/no-session' &&
                    ((0, identity_js_1.classifyAddress)(chatJid) === 'user-pn' || (0, identity_js_1.classifyAddress)(chatJid) === 'user-lid') &&
                    this.selfJidOf() === undefined) {
                    err = new errors_js_1.KernelError('messages/no-credentials', 'the send cannot exclude our own address because the host credentials could not be read', { chatId: chatJid });
                }
                const retryable = !isPermanent(err) && isTransient(err) && attempts < MAX_SEND_ATTEMPTS;
                if (retryable) {
                    try {
                        await this.sleepOrStructured(Math.min(SEND_BACKOFF_BASE_MS * 2 ** (attempts - 1), SEND_BACKOFF_CAP_MS));
                    }
                    catch (backoffErr) {
                        // A backoff failure ends the send like any
                        // other exhausted failure (HB-676 addendum 5):
                        // the dead letter is recorded and the caller
                        // gets the structured error, never the raw
                        // sleep throw.
                        // HB-698 addendum 18: a stale-generation
                        // send records no dead letter in the new
                        // generation either.
                        if (!this.disposed && this.generation === sendGeneration) {
                            this.recordDeadLetter(chatJid, content, backoffErr, attempts);
                        }
                        throw backoffErr;
                    }
                    continue;
                }
                // No dead letter for a disposed send, with or without
                // a restart since (HB-698 addendum 4): the caller
                // holds the structured error and may retry, so a
                // record here would double-report a send whose frame
                // never left. The same holds for the in-lock
                // duplicate-id refusals (HB-737 addendum 2, and the
                // inbound-collision refusal of addendum 4): the
                // pre-lock check throws them without a dead letter,
                // so the in-lock re-check stays observationally
                // identical — a refused duplicate is a caller error,
                // not a delivery failure. The address-changed
                // refusal (HB-556 addenda 3 + 5) joins the same
                // class: the post-wait gate throws it before
                // sendWithRetry runs at all, so the pre-frame
                // revalidation in sendOnce must not dead-letter
                // either — the host retries with a correct lock set.
                // The no-credentials refusal (HB-790 addendum 3)
                // joins the same class: the group send is refused
                // before any frame leaves because the host
                // credentials could not be read — the caller
                // already holds the structured error and retries
                // once the credentials recover.
                if (!this.disposed &&
                    this.generation === sendGeneration &&
                    errorCodeOf(err) !== 'messages/disposed' &&
                    errorCodeOf(err) !== 'messages/duplicate-message-id' &&
                    errorCodeOf(err) !== 'messages/inbound-id-collision' &&
                    errorCodeOf(err) !== 'messages/address-changed' &&
                    errorCodeOf(err) !== 'messages/no-credentials' &&
                    // Caller-input errors raised before any frame
                    // exists (HB-809 + addenda 1–4, HB-932): the
                    // refusal is the caller's to fix, not a delivery
                    // failure to file — recording one polluted the
                    // dead-letter list and its event with sends that
                    // never reached the wire.
                    !isCallerInputPreFrameError(err)) {
                    this.recordDeadLetter(chatJid, content, err, attempts);
                }
                throw err;
            }
        }
    }
    async sendOnce(chatJid, content, opts, _attempt, resolvedTarget, lockGenerations = [], lockForms, callerSuppliedMessageId) {
        // HB-698 addendum 38: a send that reaches its first
        // attempt already disposed (or in a stale generation)
        // refuses before anything is built, resolved or
        // encrypted — sendWithRetry's attempt-boundary check
        // only covers attempts after the first, so the first
        // attempt used to run roster and encrypt work for a
        // dead generation and refuse only at the frame.
        if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                chatId: chatJid
            });
        }
        const kind = (0, message_proto_js_1.contentKindOf)(content);
        // The target is the address send() resolved and locked on
        // (HB-556 addendum 1), when that resolution succeeded; only a
        // send() whose own resolution failed re-resolves here, where
        // the failure reproduces inside the retry/dead-letter path.
        const target = resolvedTarget ??
            (0, content_js_1.assertAddressable)(kind, chatJid, {
                ...(opts.alternateAddress !== undefined ? { alternateAddress: opts.alternateAddress } : {}),
                ...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
                identity: this.portIdentity
            }).address;
        // HB-737 addendum 2: sendOnce runs INSIDE the per-chat lock
        // send() acquired, so repeating the duplicate-id check here —
        // before anything is built, encrypted or sent — closes the
        // race the pre-lock check cannot: a concurrent send with the
        // same id and different content that passed the pre-lock
        // check while this send was still in flight now meets the
        // committed record and is refused before its frame exists.
        // Identical content still passes (HB-533), and this send's
        // own retry attempts re-check against records that either do
        // not exist yet (no attempt committed) or carry this send's
        // own identical content.
        if (opts.messageId !== undefined) {
            await this.assertNoConflictingCommittedId(this.duplicateGuardCandidates([chatJid, target]), opts.messageId, content, opts.retryResend);
            // HB-698 add. 23: disposal (or a dispose+restart)
            // landing during the duplicate check must stop the
            // send before anything is built or encrypted for a
            // dead or stale generation — the post-encrypt check
            // refused the frame, but the stale encrypt had
            // already executed against the new generation's
            // session state (the add. 20 group site, 1:1 form).
            if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                    chatId: chatJid
                });
            }
        }
        // Send-path shims (FIX303-EXT items 23/24): a legacy buttons/list
        // shape converts to the native interactive card, and mentions
        // reconcile PN<->LID — unless the caller asked to keep the
        // legacy shape. Fail-open: a shim fault must never fail a send
        // that used to succeed, so a throwing shimmed build falls
        // back to the plain build, exactly as sendOnce did before the
        // hook; a fault in the plain build still throws as before.
        // The one exception is a structured content/* refusal —
        // see HB-960 addendum 5 in the catch below.
        const plainOptions = {
            ...(opts.messageSecret !== undefined ? { messageSecret: opts.messageSecret } : {}),
            ...(opts.viewOnce !== undefined ? { viewOnce: opts.viewOnce } : {}),
            ...(opts.aiLabel !== undefined ? { aiLabel: opts.aiLabel } : {}),
            ...(opts.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: opts.secureMetaServiceLabel } : {}),
            ...(opts.ephemeral !== undefined ? { ephemeral: opts.ephemeral } : {})
        };
        let built;
        try {
            built = (0, content_js_1.buildOutgoing)(content, {
                ...plainOptions,
                legacyInteractive: opts.legacyInteractive === true,
                mentionReconciler: this.mentionReconciler,
                chatJid: target,
                ...(opts.mentionFormat !== undefined ? { mentionFormat: opts.mentionFormat } : {})
            });
        }
        catch (error) {
            // HB-960 addendum 5: a structured content/* refusal is
            // a deterministic caller-input verdict (the legacy
            // conversion rejecting a malformed legacy shape, say),
            // not a shim fault — the plain fallback build is more
            // lenient for legacy shapes and used to ship the very
            // shape the conversion refused, on a send whose caller
            // never asked for the legacy form. The refusal
            // propagates; only non-structured host faults fall
            // back to the plain build.
            if (errorCodeOf(error).startsWith('content/')) {
                throw error;
            }
            built = (0, content_js_1.buildOutgoing)(content, plainOptions);
        }
        const id = opts.messageId ?? (0, exports.generateMessageId)();
        const isGroup = (0, identity_js_1.classifyAddress)(target) === 'group';
        const isNewsletter = (0, identity_js_1.classifyAddress)(target) === 'newsletter';
        let stanzaContent = [];
        let encType = '';
        let ciphertext = new Uint8Array(0);
        if (isNewsletter) {
            // Channel send (D-1768-A): a channel never builds a Signal
            // session, so there is NO encryption branch for it — the
            // proto bytes from the shared buildOutgoing go out as a
            // <plaintext> child, the shape the receive path already
            // decodes for channel stanzas (D-1703-A) and the channel
            // status publish already emits (D-1704-C addendum 1). The
            // <biz> sibling decision is recorded in D-1768-A: attach
            // the same companion node when the build requires it —
            // the messageSecret it protects travels inside the proto,
            // so it works over plaintext exactly as over ciphertext.
            stanzaContent = [{ tag: 'plaintext', attrs: {}, content: built.protoBytes }];
            if (built.requiresBiz) {
                // HB-743 addendum 1: the companion describes the
                // EFFECTIVE content the proto was built from — a
                // legacy buttons/list value converted inside
                // buildOutgoing ships an interactive proto, and a
                // biz read off the pre-conversion shape left that
                // card accepted-but-unrendered (or stamped it with
                // the legacy list child).
                stanzaContent.push((0, exports.buildBizCompanionNode)(built.effectiveContent, `${Math.floor(this.safeNow() / 1000)}`));
            }
        }
        else if (isGroup) {
            // The distribution must be delivered before the first
            // group ciphertext that needs it — and, on a retry, before
            // a re-encrypted one: ensureGroupDistribution consults the
            // delivery record, so members already supplied are skipped
            // and members that failed are retried instead of assumed.
            await this.ensureGroupDistribution(target, opts, lockGenerations);
            // HB-698 addendum 20: disposal (or a dispose+restart)
            // landing during the distribution must stop the send
            // BEFORE the group encryption runs for a dead or stale
            // generation — the post-encrypt check below refused
            // the frame, but the stale encryptForGroup had already
            // executed against the new generation's session state.
            if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                    chatId: chatJid
                });
            }
            ciphertext = validatedGroupCiphertext(await this.signalCall('group-encrypt-failed', 'failed to encrypt for group', () => this.signal.encryptForGroup(target, built.protoBytes)));
            encType = 'skmsg';
        }
        else if (target === 'status@broadcast') {
            // Status post (HB-1057): the stanza fans out per
            // audience device through the same participants
            // path as a 1:1 send — one `<to>` entry per
            // device, each encrypted under that device's own
            // session (established from a fetched bundle when
            // none exists, HB-1056). An audience account with
            // a known roster expands to its devices; without
            // one it is addressed as the single device named.
            // Per-device failures are isolated and announced;
            // only a post no device could take fails the send.
            const audience = opts.statusAudience ?? [];
            if (audience.length === 0) {
                throw new errors_js_1.KernelError('messages/broadcast-unsupported', 'a status post needs a statusAudience: the status stanza is encrypted per audience device and an empty audience has no recipient', { chatId: chatJid });
            }
            const entries = [];
            let firstFailure;
            const seenSlots = new Set();
            for (const member of audience) {
                if (!isDigitUserAddress(member)) {
                    throw new errors_js_1.KernelError('messages/invalid-input', 'send option statusAudience must name user addresses', {
                        chatId: chatJid
                    });
                }
                // HB-1057 addendum 2, second line: an audience
                // entry naming ourselves is a caller input
                // error, refused here exactly as at send()'s
                // head — encrypting for our own slot can only
                // fail no-session and dead-letter a post whose
                // real condition is the caller's audience.
                // The head check cannot see it when the
                // credentials were unreadable there.
                if (this.isSelfAddress(member)) {
                    throw new errors_js_1.KernelError('messages/invalid-input', 'send option statusAudience must not name our own address', {
                        chatId: chatJid
                    });
                }
                const memberDevices = await this.resolvePeerDevices(member, undefined);
                // HB-698 addendum 38: disposal during the roster
                // await stops the fan-out before any encrypt.
                if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
                    throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                        chatId: chatJid
                    });
                }
                for (const device of memberDevices) {
                    const slot = (0, exports.sessionPeerIdFromJid)(device);
                    if (seenSlots.has(slot)) {
                        continue;
                    }
                    seenSlots.add(slot);
                    try {
                        const encrypted = await this.encryptForPeerDevice(device, built.protoBytes, undefined, lockGenerations, chatJid);
                        entries.push({
                            tag: 'to',
                            attrs: { jid: device },
                            content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
                        });
                    }
                    catch (err) {
                        if (errorCodeOf(err) === 'messages/disposed') {
                            throw err;
                        }
                        firstFailure ??= err;
                        this.busEmit('messages.fanout-failed', { chatId: target, device, code: errorCodeOf(err) });
                    }
                }
            }
            if (entries.length === 0) {
                throw firstFailure ?? new errors_js_1.KernelError('messages/no-session', 'no status audience device could be encrypted for', { chatId: target });
            }
            stanzaContent = [{ tag: 'participants', attrs: {}, content: entries }];
            if (built.requiresBiz) {
                stanzaContent.push((0, exports.buildBizCompanionNode)(built.effectiveContent, `${Math.floor(this.safeNow() / 1000)}`));
            }
        }
        else {
            // 1:1 send with per-device fan-out (HB-1057) and
            // send-time session establishment (HB-1056): every
            // device of the peer account gets its own
            // ciphertext under its own session slot (HB-1045),
            // established from a supplied or fetched bundle
            // when none exists. The addressed device leads and
            // its failure is the send's failure when no device
            // could take the message; companion failures are
            // isolated and announced, never silently dropped
            // and never fatal to the devices that succeeded.
            // Our own other devices receive a deviceSentMessage
            // copy in the same participants list. With exactly
            // one entry overall the stanza keeps the recorded
            // single-<enc> shape.
            const devices = await this.resolvePeerDevices(target, opts.peerDevices);
            // HB-809 addendum 5: the own-device binding is
            // judged BEFORE the peer encrypt loop — it used to
            // resolve after the loop, so an ownDevices list
            // naming another account (reachable when the
            // credentials were unreadable at send()'s head
            // check and recovered mid-send) threw its
            // caller-input refusal only after the peer
            // ratchet had already advanced for a send that
            // never framed. Resolving here keeps the refusal
            // pre-encrypt; the copies themselves still encrypt
            // after the peer entries below.
            const ownDevices = await this.resolveOwnDevices(opts.ownDevices);
            // HB-698 addendum 38: disposal during either roster
            // await stops the fan-out before any encrypt.
            if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                    chatId: chatJid
                });
            }
            const entries = [];
            let primaryFailure;
            for (const [index, device] of devices.entries()) {
                try {
                    const encrypted = await this.encryptForPeerDevice(device, built.protoBytes, index === 0 ? opts.peerBundle : undefined, lockGenerations, chatJid);
                    entries.push({
                        tag: 'to',
                        attrs: { jid: device },
                        content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
                    });
                    if (index === 0) {
                        encType = encrypted.kind;
                        ciphertext = encrypted.body;
                    }
                }
                catch (err) {
                    if (errorCodeOf(err) === 'messages/disposed') {
                        throw err;
                    }
                    if (index === 0) {
                        primaryFailure = err;
                    }
                    this.busEmit('messages.fanout-failed', { chatId: target, device, code: errorCodeOf(err) });
                }
            }
            if (entries.length === 0) {
                throw primaryFailure ?? new errors_js_1.KernelError('messages/no-session', `no signal session exists for ${target}`, { chatId: target });
            }
            // Own-device copies (HB-1057): the same message,
            // wrapped as a deviceSentMessage naming this chat,
            // encrypted under each own device's session. A
            // copy that cannot be built or encrypted is
            // announced and skipped — the peer copy already
            // stands on its own. The device list was resolved
            // before the peer loop (HB-809 addendum 5).
            for (const ownDevice of ownDevices) {
                try {
                    const copyBytes = (0, message_proto_js_1.wrapDeviceSentMessageBytes)(built.protoBytes, target);
                    const encrypted = await this.encryptForPeerDevice(ownDevice, copyBytes, undefined, lockGenerations, chatJid);
                    entries.push({
                        tag: 'to',
                        attrs: { jid: ownDevice },
                        content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
                    });
                }
                catch (err) {
                    if (errorCodeOf(err) === 'messages/disposed') {
                        throw err;
                    }
                    this.busEmit('messages.fanout-failed', { chatId: target, device: ownDevice, code: errorCodeOf(err) });
                }
            }
            if (entries.length === 1 && primaryFailure === undefined) {
                // Single-device send: the recorded bare <enc>
                // shape, exactly as before fan-out existed.
                stanzaContent = [{ tag: 'enc', attrs: { v: '2', type: encType }, content: ciphertext }];
            }
            else {
                stanzaContent = [{ tag: 'participants', attrs: {}, content: entries }];
            }
            if (built.requiresBiz) {
                stanzaContent.push((0, exports.buildBizCompanionNode)(built.effectiveContent, `${Math.floor(this.safeNow() / 1000)}`));
            }
        }
        // The group branch assembles its single <enc> here; the
        // 1:1 and status branches already built their stanza
        // content (bare <enc> or <participants>, HB-1057), and
        // the newsletter branch built its <plaintext>.
        if (isGroup) {
            stanzaContent = [{ tag: 'enc', attrs: { v: '2', type: encType }, content: ciphertext }];
            if (built.requiresBiz) {
                // The <biz> companion node (catalog 4.3): without it the server
                // accepts an interactive stanza but the recipient never renders it.
                // HB-743 addendum 1: built from the effective (post-conversion)
                // content, exactly as on the newsletter branch — one shape
                // source for proto and companion (invariant D).
                stanzaContent.push((0, exports.buildBizCompanionNode)(built.effectiveContent, `${Math.floor(this.safeNow() / 1000)}`));
            }
        }
        const stanza = {
            tag: 'message',
            attrs: { to: target, id, type: stanzaTypeFor(kind) },
            content: stanzaContent
        };
        // Disposal may have landed while the encryption was in flight
        // (HB-698 addendum 5): the frame must not leave from a dead
        // service — the same post-encrypt check the group
        // distribution site already has (addendum 3). A restart
        // after disposal does not revive the send either (HB-698
        // addendum 4): a lock entry from an older generation was
        // detached by dispose(), so a send holding one must not use
        // it after the restart — the caller gets the structured
        // disposed error and may retry under a fresh lock.
        if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                chatId: chatJid
            });
        }
        // The target's address forms are re-validated against the
        // locked set one last time, after encryption, immediately
        // before the frame leaves (HB-556 addendum 5): the post-wait
        // gate in send() runs before encryption, but a LID<->PN link
        // can land DURING a long encrypt — two pre-link sends to one
        // peer, addressed under its two forms and holding two
        // different locks, both passed every earlier check, and the
        // link's arrival is exactly what makes them the same peer.
        // Letting both frames leave defeats the HB-737 duplicate-id
        // guard (same id, different content, committed under both
        // forms); refusing here with 'messages/address-changed'
        // keeps the invariant — the frame never left, the caller
        // retries through send() and locks every form now known.
        // The check runs ONLY for a caller-supplied message id (the
        // flag is threaded from send(), where the id is pinned —
        // the pin would erase the distinction): an auto-generated
        // id is unique per call by construction, so it can never
        // collide across forms, and a pre-link send holding a
        // single-form lock is grandfathered to complete
        // (HB-556 addendum 2 pins exactly that: the multi-form
        // lock WAIT/HOLD fixtures are pre-link single-form sends
        // that must finish). A caller-supplied id is a caller-
        // asserted identity that may be retried and re-sent, so
        // only it carries the cross-form collision hazard this
        // revalidation exists to close.
        if (lockForms !== undefined && !isGroup && !isNewsletter && callerSuppliedMessageId === true) {
            const currentForms = this.addressFormsOf(target);
            if ([...currentForms].some((form) => !lockForms.has(form))) {
                throw new errors_js_1.KernelError('messages/address-changed', `the resolved target for ${chatJid} gained a new address form while the send was in flight; retry the send so it locks every form`, { chatId: chatJid, resolvedTarget: target });
            }
        }
        // HB-1043 addendum 5: register the commit as in
        // flight before the frame leaves — an error ack can
        // arrive during the flush handoff itself, and only
        // a registered id may park its rejection for the
        // commit point below.
        const commitForms = new Set([...this.addressFormsOf(target), ...this.addressFormsOf(chatJid)]);
        const commitToken = this.markAckCommitInFlight(commitForms, id);
        // Bagian 6.5: the commit below happens only once the send itself
        // has succeeded. With a tracked send that is the moment the frame
        // is flushed; a rejection is a structured transient failure, so it
        // flows into sendWithRetry (and, once attempts are exhausted, the
        // dead-letter list) instead of being committed as sent. Ports
        // without a tracked send keep the synchronous handoff.
        try {
            await this.sendStanza(stanza);
        }
        catch (err) {
            this.unmarkAckCommitInFlight(commitToken);
            throw err;
        }
        // HB-1043 addendum 4: the flush raises this chat+id's
        // frame index. A parked rejection stamped with an
        // earlier index names an earlier frame and is surfaced
        // as that frame's rejection at the commit below, never
        // charged to this frame; only a rejection stamped with
        // this index names this send. The wall clock cannot
        // make that distinction inside one millisecond.
        const flushForms = commitForms;
        let flushedFrame = 0;
        for (const form of flushForms) {
            flushedFrame = Math.max(flushedFrame, this.ackFlushCountGet(this.ackRejectionKey(form, id)));
        }
        flushedFrame += 1;
        for (const form of flushForms) {
            this.ackFlushCountSet(this.ackRejectionKey(form, id), flushedFrame);
        }
        // HB-1043 addendum 1: a fresh frame under this chat+id
        // retires the surfaced mark of any earlier frame — an
        // identical re-send is legitimate (HB-533), and its own
        // error ack must surface like the first frame's did
        // instead of dying against the stale mark before it can
        // even park. A repeated ack for THIS frame still finds
        // the mark its own surfacing sets.
        for (const form of commitForms) {
            this.surfacedAckRejectionDelete(this.ackRejectionKey(form, id));
        }
        // Disposal may have landed while the tracked send was in
        // flight (HB-698 addendum 18): the frame already left, but
        // a dead (or restarted) service must not commit the record
        // or resolve as if it still owned the send — the same
        // disposed/generation refusal the post-encrypt check
        // raises, with the same no-dead-letter treatment.
        // HB-614 addendum 18: this refusal is marked flushed —
        // the frame DID leave, so a retry-receipt re-send failing
        // here must keep its cap charge instead of taking the
        // pre-send rollback the same code earns before a flush.
        if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
            this.unmarkAckCommitInFlight(commitToken);
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', {
                chatId: chatJid,
                flushed: true
            });
        }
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
            from: this.selfJidOf() ?? '',
            fromMe: true,
            // A copy, not the send's working object (HB-1004 addendum 4).
            content: (0, content_js_1.snapshotPlainValue)(content),
            timestamp: this.safeNow(),
            ...(built.messageSecret !== undefined ? { messageSecret: new Uint8Array(built.messageSecret) } : {}),
            ...(opts.viewOnce !== undefined ? { viewOnce: opts.viewOnce } : {}),
            ...(opts.aiLabel !== undefined ? { aiLabel: opts.aiLabel } : {}),
            ...(opts.ephemeral !== undefined ? { ephemeral: opts.ephemeral } : {}),
            ...(opts.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: opts.secureMetaServiceLabel } : {}),
            // HB-533 addendum 2: the addressing/shape/mention
            // decisions ride the same envelope — the re-send
            // replays them instead of rebuilding a different
            // message from the content alone.
            ...(opts.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: opts.allowLidWhenPnUnknown } : {}),
            ...(opts.legacyInteractive !== undefined ? { legacyInteractive: opts.legacyInteractive } : {}),
            ...(opts.mentionFormat !== undefined ? { mentionFormat: opts.mentionFormat } : {}),
            // HB-1057: the fan-out decisions ride the envelope
            // so a retry-receipt re-send reaches the same
            // devices and status audience.
            ...(opts.peerDevices !== undefined ? { peerDevices: [...opts.peerDevices] } : {}),
            ...(opts.ownDevices !== undefined ? { ownDevices: [...opts.ownDevices] } : {}),
            ...(opts.statusAudience !== undefined ? { statusAudience: [...opts.statusAudience] } : {})
        };
        try {
            await this.storeUpsert(target, stored);
        }
        catch (err) {
            // The frame already left (HB-700 addendum 1): the message
            // WAS delivered, so recording it as a failed dead letter
            // would be a false record and a caller retry would
            // duplicate it at the peer. The commit gap is reported on
            // its own event and the sent record is returned — the
            // store simply cannot answer a later retry receipt for it.
            // HB-698 addendum 18: no emit from a dead or stale
            // service when disposal landed during the commit
            // await itself.
            if (!this.disposed && lockGenerations.every((generation) => generation === this.generation)) {
                this.busEmit('messages.commit-failed-after-send', {
                    chatId: target,
                    id,
                    // HB-1004 addendum 226: instanceof on a revoked
                    // thrown value throws afresh inside this catch
                    // and replaced the HB-700 verdict (resolve +
                    // commit-failed event) with a raw TypeError and
                    // a false dead letter over a delivered frame.
                    code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                });
            }
        }
        // HB-1043: a server error ack may have arrived while
        // the commit above was in flight, when no record
        // existed for the ack handler to find — it parked the
        // rejection, and the commit point consumes it here.
        // The send still resolves with the committed record
        // (the commit waits for the flush, never the ack);
        // the rejection surfaces as event + dead letter. An
        // ack arriving after this point finds the record and
        // surfaces through the handler instead.
        if (!this.disposed && lockGenerations.every((generation) => generation === this.generation)) {
            for (const parkedRejection of this.takePendingAckRejection(target, chatJid, id, flushedFrame)) {
                this.surfaceAckRejection(target, id, stored.content, parkedRejection);
            }
        }
        // The commit point has passed: a later ack finds the
        // committed record, so the id leaves the in-flight
        // registry (HB-1043 addendum 5).
        this.unmarkAckCommitInFlight(commitToken);
        // Mirror the commit under the target's device-stripped
        // form (HB-737 addendum 5): the duplicate-id guard can
        // only consult address forms it can COMPUTE — from a bare
        // address the device suffix is unknowable, so a record
        // committed only under a device form stayed invisible to
        // a bare-addressed send (and the same id left twice with
        // different content). Committing the same record under
        // the bare form — the one spelling every addressing of
        // this peer can compute, the same form the lock set has
        // keyed since HB-556 addendum 4 — makes the record
        // findable from both spellings. The record itself is
        // shared, not copied, and its chatId keeps the addressed
        // form. Best-effort: the primary commit above stands
        // either way.
        const bareTarget = deviceStrippedJid(target);
        // HB-698 addendum 20: the mirror is a commit like the
        // primary — disposal landing during the primary upsert
        // must not let a dead (or restarted) service write the
        // bare-form record afterwards. The frame already left
        // and the primary record stands, so the send still
        // resolves; only the mirror write is skipped.
        if (bareTarget !== undefined && !this.disposed && lockGenerations.every((generation) => generation === this.generation)) {
            try {
                // HB-1015 addendum 18: the store binds a record
                // to the chat it is filed under, so the mirror
                // carries the bare form as its chatId.
                // HB-1004 addendum 262: the mirror carries its
                // own content/secret/list copies — a shallow
                // spread aliased the primary record's content
                // across both store keys, so one mutation
                // rewrote the record under both spellings.
                await this.storeUpsert(bareTarget, {
                    ...stored,
                    chatId: bareTarget,
                    content: (0, content_js_1.snapshotPlainValue)(stored.content),
                    ...(stored.messageSecret !== undefined ? { messageSecret: new Uint8Array(stored.messageSecret) } : {}),
                    ...(stored.peerDevices !== undefined ? { peerDevices: [...stored.peerDevices] } : {}),
                    ...(stored.ownDevices !== undefined ? { ownDevices: [...stored.ownDevices] } : {}),
                    ...(stored.statusAudience !== undefined ? { statusAudience: [...stored.statusAudience] } : {})
                });
                // The mirror stands, so any fallback an earlier
                // failed mirror left for this chat+id retires.
                this.mirrorFallbacks.delete(this.ackRejectionKey(bareTarget, id));
            }
            catch (err) {
                // HB-737 addendum 7: the mirror is the only
                // bridge making this record visible to the
                // duplicate-id guard from the bare form, so its
                // failure is neither silent nor unguarded — it
                // surfaces on the commit-failed event like a
                // primary failure, and the guard falls back to
                // the remembered content key until a mirror
                // lands. The primary commit stands either way.
                const contentKey = canonicalContentKey(stored.content);
                this.mirrorFallbacks.set(this.ackRejectionKey(bareTarget, id), {
                    ...(contentKey !== undefined ? { contentKey } : {})
                });
                if (!this.disposed && lockGenerations.every((generation) => generation === this.generation)) {
                    this.busEmit('messages.commit-failed-after-send', {
                        chatId: bareTarget,
                        id,
                        code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                    });
                }
            }
        }
        // HB-1018 addendum 51: the outbound dedup key takes
        // the same structured encoding as dedupKeysFor.
        this.dedupSet(JSON.stringify([target, stored.from, 'out', id]));
        // A successful group send resets the retry-receipt cap
        // for every member it included (HB-555 facet 3, bounded
        // form): the cap rations BURSTS — receipts arriving with
        // no fresh group traffic between them — not a member's
        // lifetime recoveries. A member who loses sender-key
        // state, recovers via a retry receipt, and then keeps
        // receiving group traffic has proven the recovery by
        // staying in the conversation; the next loss starts from
        // a fresh budget instead of spending a lifetime one.
        // With no group send between receipts nothing resets, so
        // a rapid burst still spends the cap exactly as HB-555 /
        // MS-004 pin. The reset is bookkeeping only: a malformed
        // member form never fails a send that already left.
        if (isGroup && opts.groupMembers !== undefined) {
            for (const member of opts.groupMembers) {
                try {
                    // The group retry counter is keyed
                    // JSON.stringify([groupId, requesterId])
                    // (HB-1018 addendum 50 structured keys);
                    // the reset must name the same key or
                    // the cap never resets.
                    this.deleteRetryCount(JSON.stringify([target, this.canonicalPeerId(member)]));
                }
                catch {
                    // The frame already left; the reset is an index.
                }
            }
        }
        // HB-1004 addendum 262: the caller receives a copy,
        // never the object handed to the store — a
        // reference-keeping host store aliased the returned
        // record, so a caller mutating result.content
        // rewrote the committed record and a later retry
        // re-send shipped the mutated text under the
        // original id.
        return {
            ...stored,
            content: (0, content_js_1.snapshotPlainValue)(stored.content),
            ...(stored.messageSecret !== undefined ? { messageSecret: new Uint8Array(stored.messageSecret) } : {}),
            ...(stored.peerDevices !== undefined ? { peerDevices: [...stored.peerDevices] } : {}),
            ...(stored.ownDevices !== undefined ? { ownDevices: [...stored.ownDevices] } : {}),
            ...(stored.statusAudience !== undefined ? { statusAudience: [...stored.statusAudience] } : {})
        };
    }
    /**
     * Deliver the current sender-key distribution to every member that
     * does not already hold it, one authenticated 1:1 stanza per member.
     * The distribution bytes are secret key material: they are encrypted
     * under each member's 1:1 session and never sent to the group
     * itself, so no router — including the server — ever sees the chain
     * key. Each member has its own bounded retry budget, separate from
     * the message-send budget. A member whose distribution ultimately
     * fails is isolated (HB-518 addendum 1): the failure is announced
     * on 'messages.distribution-failed', the members that did receive
     * the distribution are recorded immediately, and the group
     * ciphertext still goes out to them — the skipped member recovers
     * through the retry-receipt path on a later send. Only when NO
     * member holds the sender key does the failure fail the send: a
     * ciphertext with no possible recipient must not be sent.
     */
    /**
     * Whether an address names OURSELVES under any form the
     * identity map links (HB-684 addendum 3 / HB-790 addendum 4):
     * the comparison is over peer-id SETS — the canonical form,
     * the raw form, and every linked alternate of both sides —
     * never a single spelling, because our own address arrives
     * under whichever form the caller (or the server) holds.
     */
    /**
     * Reset a peer whose stored session is corrupt (HB-636
     * addendum 14). A failing reset (a store without the removal
     * surface, say) must not mask the fail-fast refusal the caller
     * is about to raise, so its error is swallowed here — the
     * corrupt record stays wedged, but the send still fails fast
     * and the next inbound-driven recovery can retry the reset.
     */
    /**
     * Record one account's device roster (HB-1057): the
     * notifications surface reports device lists through its
     * onDevicesUpdate callback, and the host feeds them here
     * (or answers the deviceRoster option) so sends can fan
     * out per device. Entries are shape-guarded and bounded
     * like every other collection; a malformed roster is
     * ignored whole, never partially trusted.
     */
    noteDevices(userJid, devices) {
        if (typeof userJid !== 'string' || !isDigitUserAddress(userJid) || !isArrayValue(devices)) {
            return;
        }
        const roster = this.validatedDeviceEntries(devices, userJid);
        if (roster === undefined || roster.length === 0) {
            return;
        }
        this.deviceRosters.set(this.canonicalPeerId(userJid), roster);
    }
    /**
     * Fetch one peer device's pre-key bundle from the server
     * (HB-1056): an iq in the recorded encrypt namespace
     * naming the device JID, answered by the bundle shape the
     * retry-receipt parser already reads (registration +
     * type/identity/skey/key material). The bundle is parsed
     * and shape-guarded, never processed — pair it with the
     * send's peerBundle option, or let the send path fetch
     * and establish on its own when no session exists.
     * Failures are the structured 'messages/bundle-fetch-failed'.
     */
    async fetchPeerBundle(jid) {
        if (typeof jid !== 'string' || !isDigitUserAddress(jid)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'fetchPeerBundle needs a user address with a digit user part', {
                chatId: typeof jid === 'string' ? jid : ''
            });
        }
        if (this.disposed) {
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed before fetchPeerBundle ran', { chatId: jid });
        }
        const bundle = await this.fetchBundleForDevice(jid, jid);
        if (bundle === undefined) {
            throw new errors_js_1.KernelError('messages/bundle-fetch-failed', this.portQuery === undefined
                ? 'the session port offers no iq query, so no peer bundle can be fetched'
                : `no usable pre-key bundle could be fetched for ${jid}`, { chatId: jid });
        }
        return bundle;
    }
    /** Whether two addresses name the same account under any linked form (HB-1057 device binding). */
    sameAccount(a, b) {
        const namesOf = (jid) => {
            const names = new Set([(0, exports.peerIdFromJid)(jid), this.canonicalPeerId(jid)]);
            for (const form of this.alternateFormsOf(jid)) {
                names.add((0, exports.peerIdFromJid)(form));
            }
            return names;
        };
        const aNames = namesOf(a);
        return [...namesOf(b)].some((name) => aNames.has(name));
    }
    /**
     * Validate a device list against its account (HB-1057):
     * every entry a digit user address of THAT account,
     * deduplicated by session slot, capped. Answers undefined
     * for a malformed list; the send path turns an explicit
     * list's malformation into the structured refusal, while
     * roster answers degrade to no roster.
     */
    validatedDeviceEntries(entries, accountJid) {
        const devices = [];
        const seenSlots = new Set();
        let examined = 0;
        for (const entry of entries) {
            examined += 1;
            if (examined > MAX_FANOUT_DEVICES * 64) {
                return undefined;
            }
            if (typeof entry !== 'string' || !isDigitUserAddress(entry) || !this.sameAccount(entry, accountJid)) {
                return undefined;
            }
            const slot = (0, exports.sessionPeerIdFromJid)(entry);
            if (seenSlots.has(slot)) {
                continue;
            }
            seenSlots.add(slot);
            devices.push(entry);
            if (devices.length > MAX_FANOUT_DEVICES) {
                return undefined;
            }
        }
        return devices;
    }
    /**
     * The device JIDs one account's sends fan out to
     * (HB-1057): the send's explicit list when supplied
     * (refused structurally when it names another account),
     * else the noted roster, else the host roster option,
     * else the addressed JID alone — the pre-fan-out shape.
     * The addressed device always leads, so the primary copy
     * is the one the caller addressed.
     */
    async resolvePeerDevices(target, explicit) {
        let devices;
        if (explicit !== undefined) {
            devices = this.validatedDeviceEntries(explicit, target);
            if (devices === undefined) {
                throw new errors_js_1.KernelError('messages/invalid-input', 'send option peerDevices must name devices of the target account', {
                    chatId: target
                });
            }
        }
        else {
            devices = this.deviceRosters.get(this.canonicalPeerId(target));
            if (devices === undefined && this.deviceRosterFn !== undefined) {
                try {
                    const answered = await this.deviceRosterFn(target);
                    if (Array.isArray(answered)) {
                        devices = this.validatedDeviceEntries(answered, target);
                    }
                }
                catch {
                    // A failing roster degrades to the single-device send.
                    devices = undefined;
                }
            }
        }
        const ordered = [target];
        const seenSlots = new Set([(0, exports.sessionPeerIdFromJid)(target)]);
        for (const device of devices ?? []) {
            const slot = (0, exports.sessionPeerIdFromJid)(device);
            if (!seenSlots.has(slot)) {
                seenSlots.add(slot);
                ordered.push(device);
            }
        }
        return ordered;
    }
    /** Our own other devices for deviceSentMessage copies (HB-1057); the sending device itself is always excluded. */
    async resolveOwnDevices(explicit) {
        const selfJid = this.selfJidOf();
        if (selfJid === undefined) {
            return [];
        }
        let devices;
        if (explicit !== undefined) {
            devices = this.validatedDeviceEntries(explicit, selfJid);
            if (devices === undefined) {
                throw new errors_js_1.KernelError('messages/invalid-input', 'send option ownDevices must name devices of our own account', {
                    chatId: selfJid
                });
            }
        }
        else {
            devices = this.deviceRosters.get(this.canonicalPeerId(selfJid));
            if (devices === undefined && this.deviceRosterFn !== undefined) {
                try {
                    const answered = await this.deviceRosterFn(selfJid);
                    if (Array.isArray(answered)) {
                        devices = this.validatedDeviceEntries(answered, selfJid);
                    }
                }
                catch {
                    devices = undefined;
                }
            }
        }
        const selfSlot = (0, exports.sessionPeerIdFromJid)(selfJid);
        return (devices ?? []).filter((device) => (0, exports.sessionPeerIdFromJid)(device) !== selfSlot);
    }
    /**
     * Parse a fetched-bundle iq reply (HB-1056): the reply
     * carries the bundle under a `<list><user>` (or bare
     * `<user>`) entry for the device, in the same key-material
     * shape the retry-receipt bundle parser reads — a
     * `<registration>` sibling plus type/identity/skey/key
     * material, either under a `<keys>` child or as direct
     * siblings (the upload shape). Every field is
     * shape-guarded by the shared parser; anything malformed
     * answers undefined, never a throw on wire data.
     */
    parseFetchedBundle(reply, deviceJid) {
        try {
            const userCandidates = [];
            for (const listNode of nodeChildrenByTag(reply, new Set(['list']), 64, MAX_BUNDLE_CHILDREN_EXAMINED)) {
                userCandidates.push(...nodeChildrenByTag(listNode, new Set(['user']), 64, MAX_BUNDLE_CHILDREN_EXAMINED));
            }
            userCandidates.push(...nodeChildrenByTag(reply, new Set(['user']), 64, MAX_BUNDLE_CHILDREN_EXAMINED));
            // HB-1056 addendum 1: the jid binding LIMITS the
            // candidates, it does not merely order them — the
            // full candidate list used to ride behind the
            // bound matches, so a reply naming only another
            // account (or a bound match whose key material did
            // not parse) fell through to a foreign bundle and
            // the session stood on a stranger's identity key.
            // Only bound candidates may answer for the slot;
            // the bare reply shape applies when the reply
            // carries no `<user>` entry at all.
            const ordered = userCandidates.length > 0
                ? userCandidates.filter((candidate) => {
                    const jid = cleanAttrString(candidate, 'jid');
                    return jid !== undefined && this.sameAccount(jid, deviceJid) && deviceIndexOf(jid) === deviceIndexOf(deviceJid);
                })
                : [reply];
            for (const candidate of ordered) {
                const bundle = this.parseBundleCandidate(candidate);
                if (bundle !== undefined) {
                    return bundle;
                }
            }
            return undefined;
        }
        catch {
            return undefined;
        }
    }
    /** One bundle candidate node (HB-1056): registration plus key material, parsed by the retry-receipt bundle machinery. */
    parseBundleCandidate(node) {
        const children = nodeChildrenByTag(node, new Set(['registration', 'keys']), 64, MAX_BUNDLE_CHILDREN_EXAMINED);
        let registrationId;
        for (const registrationNode of children.filter((child) => child.tag === 'registration')) {
            const candidate = uintFromBytesBE(registrationNode.content);
            if (candidate !== undefined && candidate >= 1 && candidate <= 16383) {
                registrationId = candidate;
                break;
            }
        }
        if (registrationId === undefined) {
            return undefined;
        }
        for (const keysNode of children.filter((child) => child.tag === 'keys')) {
            const bundle = this.parseRetryReceiptKeys(keysNode, registrationId);
            if (bundle !== undefined) {
                return bundle;
            }
        }
        // The direct-sibling shape (the recorded upload layout):
        // the candidate itself carries the key material.
        return this.parseRetryReceiptKeys(node, registrationId);
    }
    /**
     * Fetch one device's bundle over the port query
     * (HB-1056). Answers undefined on every failure —
     * no query surface, a refused iq, an unparseable reply —
     * recording the failure against the peer slot so the
     * send retry loop does not hammer the iq inside the TTL,
     * and announcing it on 'messages.bundle-fetch-failed'.
     */
    async fetchBundleForDevice(deviceJid, chatId) {
        // HB-698 addendum 38: a disposed service issues no
        // bundle query — the caller checks generation after
        // the fetch, but the iq itself is work a dead
        // generation must not start.
        if (this.portQuery === undefined || this.disposed) {
            return undefined;
        }
        const peerId = this.canonicalSessionPeerId(deviceJid);
        const failedAt = this.bundleFetchFailures.get(peerId);
        if (failedAt !== undefined && this.safeNow() - failedAt < BUNDLE_FETCH_FAILURE_TTL_MS) {
            return undefined;
        }
        const failFetch = (code) => {
            this.bundleFetchFailures.set(peerId, this.safeNow());
            if (!this.disposed) {
                this.busEmit('messages.bundle-fetch-failed', { chatId, peerId, code });
            }
            return undefined;
        };
        let reply;
        try {
            reply = await this.portQuery({
                tag: 'iq',
                attrs: { to: iq_js_1.SERVER_JID, type: 'get', xmlns: 'encrypt' },
                content: [{ tag: 'key', attrs: { jid: deviceJid } }]
            }, BUNDLE_FETCH_TIMEOUT_MS);
            (0, iq_js_1.requireIqResult)(reply, 'peer-bundle-fetch');
        }
        catch (err) {
            return failFetch(errorCodeOf(err));
        }
        const bundle = this.parseFetchedBundle(reply, deviceJid);
        if (bundle === undefined) {
            return failFetch('messages/bundle-fetch-failed');
        }
        this.bundleFetchFailures.delete(peerId);
        return bundle;
    }
    /**
     * Establish a session from a fetched bundle (HB-1056):
     * fetch, process, report. 'unavailable' when the port
     * offers no query (establishment stays caller/receipt
     * driven, as before); 'failed' when a fetch ran and did
     * not establish. Disposal mid-flight refuses as disposed,
     * exactly like the supplied-bundle path.
     */
    async establishFromFetchedBundle(deviceJid, peerId, generations, chatId) {
        if (this.portQuery === undefined) {
            return 'unavailable';
        }
        const bundle = await this.fetchBundleForDevice(deviceJid, chatId);
        if (this.disposed || generations.some((generation) => generation !== this.generation)) {
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', { chatId });
        }
        if (bundle === undefined) {
            return 'failed';
        }
        try {
            await this.signalCall('session-init-failed', 'failed to process the fetched peer bundle', () => this.signal.processPeerBundle(peerId, bundle));
        }
        catch {
            return 'failed';
        }
        if (this.disposed || generations.some((generation) => generation !== this.generation)) {
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', { chatId });
        }
        return 'established';
    }
    /**
     * Encrypt for one peer device, establishing the session
     * when none exists (HB-1056): the canonical slot, the
     * alternate/legacy slots, a caller-supplied bundle, then
     * a fetched bundle — in that order — before the permanent
     * 'messages/no-session' verdict. A corrupt stored session
     * resets and re-establishes from a fetched bundle when
     * one can be had. Every other failure keeps the HB-704
     * classification: only a genuine no-session becomes the
     * permanent verdict.
     */
    async encryptForPeerDevice(deviceJid, protoBytes, suppliedBundle, generations, chatId) {
        let peerId = this.canonicalSessionPeerId(deviceJid);
        const encryptOnce = async (slot) => validatedCiphertext(await this.signalCall('encrypt-failed', 'failed to encrypt for peer', () => this.signal.encryptForPeer(slot, protoBytes)), ['pkmsg', 'msg']);
        const disposedCheck = () => {
            if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during send', { chatId });
            }
        };
        // HB-698 addendum 38: disposal landing during the
        // roster await that precedes this call must stop the
        // fan-out BEFORE the first encrypt — the candidate
        // loop and the bundle paths checked, but the first
        // encrypt ran for a dead (or restarted) generation
        // and only the post-encrypt refusal kept its frame
        // off the wire, after the ratchet had advanced.
        disposedCheck();
        const tryEncrypt = async () => {
            try {
                return await encryptOnce(peerId);
            }
            catch (firstErr) {
                if (!isNoSessionSignalError(firstErr)) {
                    throw firstErr;
                }
                const targetDevice = deviceIndexOf(deviceJid);
                const candidates = new Set([(0, exports.sessionPeerIdFromJid)(deviceJid)]);
                for (const form of this.alternateFormsOf(deviceJid)) {
                    candidates.add(sessionPeerIdOfName((0, exports.peerIdFromJid)(form), targetDevice));
                }
                // The legacy bare-name slot is read by the
                // provider as device 1: it can hold this
                // device's pre-HB-1045 session only when the
                // device is the primary (whose old sends used
                // the bare name) or device 1 itself. For any
                // other companion it names device 1's session,
                // and encrypting under it would hand this
                // device a ciphertext it cannot open (HB-1057).
                if (targetDevice === undefined || targetDevice <= 1) {
                    candidates.add(legacySessionPeerIdOfName((0, exports.peerIdFromJid)(deviceJid)));
                    for (const form of this.alternateFormsOf(deviceJid)) {
                        candidates.add(legacySessionPeerIdOfName((0, exports.peerIdFromJid)(form)));
                    }
                }
                candidates.delete(peerId);
                for (const candidate of candidates) {
                    disposedCheck();
                    try {
                        const encrypted = await encryptOnce(candidate);
                        peerId = candidate;
                        return encrypted;
                    }
                    catch (candidateErr) {
                        if (!isNoSessionSignalError(candidateErr)) {
                            throw candidateErr;
                        }
                    }
                }
                throw firstErr;
            }
        };
        // HB-636 addendum 36: one supplied-bundle attempt,
        // shared by the no-session and corrupt branches —
        // after a corrupt reset the slot stands in exactly
        // the no-session state the supplied bundle exists
        // to cure, yet the corrupt branch used to skip the
        // caller's bundle and depend on a fetch alone.
        const trySuppliedBundle = async () => {
            if (suppliedBundle === undefined) {
                return undefined;
            }
            await this.signalCall('session-init-failed', 'failed to process the supplied peer bundle', () => this.signal.processPeerBundle(peerId, suppliedBundle));
            disposedCheck();
            try {
                return await encryptOnce(peerId);
            }
            catch (secondErr) {
                if (!isNoSessionSignalError(secondErr)) {
                    throw secondErr;
                }
                return undefined;
            }
        };
        try {
            return await tryEncrypt();
        }
        catch (err) {
            if (isCorruptSessionSignalError(err)) {
                await this.resetCorruptPeer(peerId);
                disposedCheck();
                const supplied = await trySuppliedBundle();
                if (supplied !== undefined) {
                    return supplied;
                }
                const established = await this.establishFromFetchedBundle(deviceJid, peerId, generations, chatId);
                if (established === 'established') {
                    try {
                        return await encryptOnce(peerId);
                    }
                    catch (secondErr) {
                        if (!isNoSessionSignalError(secondErr)) {
                            throw secondErr;
                        }
                    }
                }
                throw new errors_js_1.KernelError('messages/no-session', `the stored signal session for ${deviceJid} is corrupt and was reset; a fresh session must be established before sending`, { chatId: deviceJid, cause: errorCodeOf(err) });
            }
            if (!isNoSessionSignalError(err)) {
                throw err;
            }
            const suppliedTried = suppliedBundle !== undefined;
            const supplied = await trySuppliedBundle();
            if (supplied !== undefined) {
                return supplied;
            }
            const established = await this.establishFromFetchedBundle(deviceJid, peerId, generations, chatId);
            if (established === 'established') {
                try {
                    return await encryptOnce(peerId);
                }
                catch (secondErr) {
                    if (!isNoSessionSignalError(secondErr)) {
                        throw secondErr;
                    }
                }
            }
            throw new errors_js_1.KernelError('messages/no-session', suppliedTried
                ? `no signal session exists for ${deviceJid} even after the supplied peer bundle was processed`
                : established === 'failed'
                    ? `no signal session exists for ${deviceJid} and fetching a peer bundle did not establish one`
                    : `no signal session exists for ${deviceJid} and no peer bundle was supplied`, { chatId: deviceJid, cause: errorCodeOf(err) });
        }
    }
    async resetCorruptPeer(peerId) {
        try {
            await this.signal.resetPeer(peerId);
        }
        catch {
            // See the doc comment: the reset is best-effort recovery,
            // never the failure the caller should see.
        }
    }
    isSelfAddress(jid) {
        const meJid = this.selfJidOf();
        if (meJid === undefined) {
            return false;
        }
        const selfIds = new Set([(0, exports.peerIdFromJid)(meJid), this.canonicalPeerId(meJid)]);
        for (const form of this.alternateFormsOf(meJid)) {
            selfIds.add((0, exports.peerIdFromJid)(form));
        }
        const candidateIds = [(0, exports.peerIdFromJid)(jid), this.canonicalPeerId(jid)];
        for (const form of this.alternateFormsOf(jid)) {
            candidateIds.push((0, exports.peerIdFromJid)(form));
        }
        return candidateIds.some((candidate) => selfIds.has(candidate));
    }
    async ensureGroupDistribution(groupId, opts, lockGenerations = []) {
        // HB-981 addendum 1: the in-flight counter covers the
        // WHOLE distribution phase, including the createGroupSession
        // await at its head. It used to rise only around the
        // per-member loop, so a create that stalled past the lock
        // abandon horizon still lost the per-chat lock mid-phase
        // and the next group send's frame left first.
        this.noteGroupDistributionStart(groupId);
        try {
            await this.ensureGroupDistributionLocked(groupId, opts, lockGenerations);
        }
        finally {
            this.noteGroupDistributionEnd(groupId);
        }
    }
    async ensureGroupDistributionLocked(groupId, opts, lockGenerations = []) {
        // HB-982 addendum 60: no raw slice here — assertValidGroupMembers
        // bounds the walk itself (unique cap + examined budget), and a
        // raw cap+1 slice cut a distinct tail member behind duplicates.
        const members = opts.groupMembers;
        if (members !== undefined) {
            // Second line of the HB-762 validation for callers that
            // reach distribution without passing send()'s gate.
            assertValidGroupMembers(members);
        }
        if (!members || members.length === 0) {
            throw new errors_js_1.KernelError('messages/group-members-required', 'a group send requires groupMembers: the sender-key distribution is encrypted per recipient and is never broadcast in the clear', { chatId: groupId });
        }
        // HB-790 addendum 3: the self-filter below is the only thing
        // keeping our own JID out of the sender-key distribution, and
        // it needs a readable self JID. When the host credentials
        // cannot be read, the service cannot prove self is absent from
        // the member list, so distributing would attempt a 1:1 session
        // with ourselves and fail the whole group send with a
        // misleading messages/no-session dead letter. Fail the send
        // early with a structured creds-unreadable code instead —
        // before any session is created or frame leaves — so the host
        // can retry once the credentials recover. (This supersedes the
        // addendum-1 group case, where a throwing creds() let the send
        // proceed: proceeding is only safe when self can be excluded,
        // which is exactly what an unreadable creds() prevents.)
        const selfJid = this.selfJidOf();
        if (selfJid === undefined) {
            throw new errors_js_1.KernelError('messages/no-credentials', 'the group send cannot exclude our own JID from the sender-key distribution because the host credentials could not be read', { chatId: groupId });
        }
        let { distributionMessage, keyId } = validatedGroupSession(await this.signalCall('group-crypto-failed', 'failed to create the group sender-key session', () => this.signal.createGroupSession(groupId)));
        let record = this.distributionDelivered.get(groupId);
        if (!record) {
            // HB-1044 addendum 1: after a restart the record is
            // empty, but the persisted holder snapshot still
            // names who held the chain before the restart —
            // hydrate it so the shrink comparison below detects
            // a departure that happened during downtime instead
            // of taking the current member list as a fresh
            // baseline.
            record = await this.hydrateHoldersRecord(groupId, lockGenerations);
        }
        if (record && record.keyId !== keyId) {
            // The sender key rotated: the record belongs to a different
            // chain, so every member needs the new distribution.
            this.distributionDelivered.delete(groupId);
            record = undefined;
        }
        if (record) {
            // HB-1044: the delivery record is also the membership
            // memory this path can shrink-detect against. A
            // recorded holder of the CURRENT chain who is absent
            // from this send's member list has departed (or the
            // caller stopped naming them): encrypting under the
            // chain they still hold would keep every future
            // message readable to them, so rotate first and let
            // the fresh record below re-supply exactly the
            // members still named. The comparison consults every
            // address form of each named member (the HB-549
            // addendum 5 form set), so a holder recorded before
            // an address link was learned is not mistaken for a
            // departure. Growth needs no rotation: a new member
            // is handed the distribution at the chain's running
            // iteration and cannot derive earlier message keys.
            // Departure is per ACCOUNT, not per device: a holder
            // device whose account is still named under any
            // spelling belongs to the group (the server fans
            // group ciphertext out to the account's linked
            // devices), so the bare account names are consulted
            // beside the per-device forms.
            const currentForms = new Set();
            const currentNames = new Set();
            for (const member of members) {
                currentForms.add(this.canonicalPeerId(member));
                currentForms.add((0, exports.peerIdFromJid)(member));
                // HB-1045: the record is keyed by session peer
                // id, so the holder comparison consults the
                // member's session forms as well — a holder
                // recorded per device must not read as
                // departed merely because the bare name is
                // the only spelling compared.
                currentForms.add(this.canonicalSessionPeerId(member));
                currentForms.add((0, exports.sessionPeerIdFromJid)(member));
                currentNames.add(this.canonicalPeerId(member));
                currentNames.add((0, exports.peerIdFromJid)(member));
                for (const alternate of this.alternateFormsOf(member)) {
                    currentForms.add((0, exports.peerIdFromJid)(alternate));
                    currentForms.add(sessionPeerIdOfName((0, exports.peerIdFromJid)(alternate), deviceIndexOf(member)));
                    currentNames.add((0, exports.peerIdFromJid)(alternate));
                }
            }
            const isCurrentHolder = (holder) => currentForms.has(holder) || currentNames.has(holder.replace(/\.\d+$/, ''));
            const departedHolder = [...record.members].some((holder) => !isCurrentHolder(holder));
            if (departedHolder) {
                const rotated = validatedGroupSession(await this.signalCall('group-crypto-failed', 'failed to rotate the group sender-key session', () => this.signal.rotateGroupSession(groupId)));
                distributionMessage = rotated.distributionMessage;
                keyId = rotated.keyId;
                this.distributionDelivered.delete(groupId);
                record = undefined;
            }
            else if (record.previousMembers !== undefined) {
                // A previous-chain holder who departed needs no
                // rotation (the current chain already excludes
                // them), but their retry-receipt answerability
                // must close with their departure: left in
                // previousMembers, a receipt from them would be
                // answered with the current chain.
                for (const holder of [...record.previousMembers]) {
                    if (!isCurrentHolder(holder)) {
                        record.previousMembers.delete(holder);
                    }
                }
            }
        }
        const delivered = record?.members ?? new Set();
        // Duplicate members collapse to their first occurrence
        // (HB-955): the caller may name one peer twice — verbatim,
        // or under two spellings (PN and linked LID) that
        // canonicalise to the same session peer id — and each
        // duplicate used to draw a full extra distribution stanza
        // plus 1:1 encryption for a sender key the peer already
        // received in this same loop. Dedup is by canonical
        // session peer id, keeping first-seen order, mirroring
        // the broadcast list validation. HB-1045: the dedup is
        // per device — a bare spelling and a companion spelling
        // of one peer are two devices holding separate sender-key
        // state, and collapsing them left the companion without
        // the chain; the bare spelling still collapses with an
        // explicit ':0' spelling, which names the same device.
        const seenPeerIds = new Set();
        const pending = members.filter((member) => {
            const peerId = this.canonicalSessionPeerId(member);
            if (seenPeerIds.has(peerId)) {
                return false;
            }
            seenPeerIds.add(peerId);
            // The self-filter compares FORM SETS (HB-790 addendum
            // 4), mirroring the group retry gate of HB-549
            // addendum 5: comparing only canonical peer ids
            // recognised self only when both sides canonicalised
            // identically, so a member list naming us under a
            // linked alternate form the canonicalisation did not
            // collapse still drew a distribution attempt to
            // ourselves — and the whole group send failed
            // 'messages/no-session' over a session with ourselves
            // that no legitimate path ever builds.
            return !this.isSelfAddress(member) && (record === undefined || !record.members.has(peerId));
        });
        // HB-518 addendum 2: a member list naming only ourselves
        // leaves pending empty, so the zero-holder guard below
        // (which requires pending.length > 0) never evaluated and
        // the group ciphertext was encrypted, sent and committed
        // with NO sender-key holder at all. When no non-self member
        // is named and no earlier distribution left a holder,
        // refuse before any distribution or group encryption —
        // the same structured verdict as an empty member list.
        if (!members.some((member) => !this.isSelfAddress(member)) && delivered.size === 0) {
            throw new errors_js_1.KernelError('messages/group-members-required', 'a group send requires at least one non-self group member: a member list naming only ourselves leaves no sender-key holder for the group ciphertext', { chatId: groupId });
        }
        // The HB-919 record write, shared by the per-member
        // incremental persist (HB-518 addendum 1) and the final
        // write below: re-read the record first — a group retry
        // receipt running concurrently (it takes no group lock)
        // may have REPLACED the record while this send's
        // distributions were in flight, exactly as
        // handleGroupRetryReceipt's own re-read guards against.
        // Writing the stale snapshot unconditionally recorded
        // members under the retired chain: the fresh record was
        // lost and the next send trusted the stale one. Returns
        // false when a newer chain's record stands and this
        // send's deliveries must not be recorded against it.
        // HB-1044 addendum 1: every record write also schedules
        // the holder-snapshot persist, so the departure baseline
        // a restart hydrates from is the record this send
        // leaves behind. The saves are awaited at the end of
        // this method; a persistence failure fails the send
        // closed rather than silently reopening the restart
        // blind spot.
        const holdersPersistPromises = [];
        let holdersPersistError;
        const scheduleHoldersPersist = () => {
            holdersPersistPromises.push(this.persistHoldersSnapshot(groupId).catch((err) => {
                if (holdersPersistError === undefined) {
                    holdersPersistError = err;
                }
            }));
        };
        const persistDelivered = () => {
            // HB-698 addendum 20: a distribution that finished in
            // a dead or stale generation records nothing — the
            // persisted record made the NEXT generation skip
            // distribution to members this generation never
            // supplied under its own session state.
            if (this.disposed || lockGenerations.some((generation) => generation !== this.generation)) {
                return false;
            }
            const current = this.distributionDelivered.get(groupId);
            if (current !== undefined && current !== record) {
                if (current.keyId === keyId) {
                    // Same chain: fold this send's deliveries into
                    // the fresher record instead of replacing it.
                    for (const member of delivered) {
                        current.members.add(member);
                        // HB-541 addendum 2: a holder promoted to
                        // the current chain leaves the previous
                        // set — the two sets name disjoint
                        // answerability, and a stale previous
                        // entry would keep answering for a
                        // holder the current record already
                        // covers.
                        current.previousMembers?.delete(member);
                    }
                    pruneDistributionMembers(current.members);
                    if (current.previousMembers !== undefined) {
                        pruneDistributionMembers(current.previousMembers);
                    }
                    scheduleHoldersPersist();
                    return true;
                }
                // A different (newer) chain: the current record
                // stands — this send's distributions went out
                // under the old chain.
                return false;
            }
            if (this.distributionDelivered.size >= MAX_DISTRIBUTION_GROUPS && !this.distributionDelivered.has(groupId)) {
                // Oldest-first eviction: the record is only an
                // optimisation, re-distributing is always safe.
                const oldest = this.distributionDelivered.keys().next().value;
                if (oldest !== undefined) {
                    this.distributionDelivered.delete(oldest);
                }
            }
            pruneDistributionMembers(delivered);
            // HB-541 addendum 2: the write carries the previous
            // chain's holders forward — a previous holder whose
            // distribution just failed is in neither set
            // otherwise, so the retry receipt that exists to
            // recover exactly that member is refused as
            // distribution-record-missing. Promoted holders
            // (now in `delivered`) leave the previous set;
            // departed holders were already pruned from it by
            // the departure pass above.
            const previousMembers = new Set();
            for (const holder of record?.previousMembers ?? []) {
                if (!delivered.has(holder)) {
                    previousMembers.add(holder);
                }
            }
            pruneDistributionMembers(previousMembers);
            this.distributionDelivered.set(groupId, {
                keyId,
                members: delivered,
                ...(previousMembers.size > 0 ? { previousMembers } : {})
            });
            scheduleHoldersPersist();
            return true;
        };
        // Per-member isolation (HB-518 addendum 1): one member's
        // persistent distribution failure used to throw out of
        // this loop and abort the WHOLE group send — the group
        // ciphertext was never even built, healthy members that
        // already held the sender key received nothing, and the
        // healthy members supplied earlier in the same attempt
        // were never recorded (the record was written only at
        // the end), so every send retry re-distributed to them.
        // Now a failed member is skipped with an observable
        // event, each success is recorded as it lands, and the
        // ciphertext still goes out to the members holding the
        // key; the skipped member recovers via the retry-receipt
        // path once a ciphertext reaches the group. The
        // zero-holder guard stands: when NO member holds the
        // key the ciphertext has no possible recipient, so the
        // first failure fails the send as before.
        let firstDistributionFailure;
        let distributionSucceeded = 0;
        this.noteGroupDistributionStart(groupId);
        try {
            for (const member of pending) {
                try {
                    await this.sendDistributionToMember(groupId, member, distributionMessage, opts.groupPeerBundles, lockGenerations, keyId);
                }
                catch (err) {
                    // A disposal mid-distribution is not a member
                    // failure to isolate: the send is being torn
                    // down, so the structured disposed error (or a
                    // stale-generation refusal) propagates exactly
                    // as before.
                    if (errorCodeOf(err) === 'messages/disposed') {
                        throw err;
                    }
                    if (firstDistributionFailure === undefined) {
                        firstDistributionFailure = err;
                    }
                    // HB-698 addendum 18: the generation joins the
                    // guard — after a dispose+restart this stale
                    // distribution must not emit into the new
                    // generation.
                    if (!this.disposed && lockGenerations.every((generation) => generation === this.generation)) {
                        this.busEmit('messages.distribution-failed', { chatId: groupId, member, code: errorCodeOf(err) });
                    }
                    continue;
                }
                distributionSucceeded += 1;
                // HB-698 addendum 20: `delivered` may alias the
                // live record's member set, so the add itself is
                // generation-guarded, not only the persist.
                if (!this.disposed && lockGenerations.every((generation) => generation === this.generation)) {
                    delivered.add(this.canonicalSessionPeerId(member));
                }
                persistDelivered();
            }
        }
        finally {
            this.noteGroupDistributionEnd(groupId);
        }
        persistDelivered();
        await Promise.all(holdersPersistPromises);
        if (pending.length > 0 && distributionSucceeded === 0 && delivered.size === 0 && firstDistributionFailure !== undefined) {
            throw firstDistributionFailure;
        }
        if (holdersPersistError !== undefined) {
            throw holdersPersistError;
        }
    }
    /**
     * Encrypt one distribution for one member and send it, with its own
     * bounded retry budget. The send is tracked when the port offers
     * it (HB-526 addendum): a rejected tracked send is a transient
     * failure inside this budget, and the member is only marked
     * delivered by the caller once this resolves — a frame that never
     * left must never become a delivery record.
     */
    async sendDistributionToMember(groupId, member, distributionMessage, bundles, generations = [], keyId = 0) {
        // The session lookup is canonicalised (HB-549 addendum 4):
        // a member named only by their linked alternate address form
        // must find the 1:1 session established under the canonical
        // form — looking the session up under the raw form threw
        // 'messages/no-session' and dead-lettered the group send
        // while the canonical session was alive. HB-1045: the slot
        // carries the member's device — each device holds its own
        // sender-key state, so the distribution must be encrypted
        // under the addressed device's session, not the primary's.
        const peerId = this.canonicalSessionPeerId(member);
        const protoBytes = (0, message_proto_js_1.buildSenderKeyDistributionProto)(groupId, distributionMessage);
        // The supplied-bundle lookup, shared by the
        // no-session and corrupt branches (HB-636 addendum
        // 36): it consults BOTH address forms (HB-549
        // addendum 8) — the option is documented as keyed
        // by the member's RAW peer id, so a host that keys
        // it by the LID form they hold must find it even
        // though the session lookup above is canonical —
        // and the member's linked alternate forms (HB-549
        // addendum 11): when the member is named by the
        // canonical form, the canonical and raw keys are
        // the SAME key, so a host that keyed the bundle by
        // the member's other (LID) form was never consulted
        // and the group send dead-lettered as no-session
        // over a valid supplied bundle. HB-1045: the keys
        // are the session peer ids (canonical, raw,
        // alternate forms carrying the member's device),
        // and the bare peer names a host keyed bundles by
        // before the per-device derivation stay honoured.
        const lookupSuppliedBundle = () => {
            if (bundles === undefined) {
                return undefined;
            }
            const memberDevice = deviceIndexOf(member);
            const bundleKeys = [
                peerId,
                (0, exports.sessionPeerIdFromJid)(member),
                ...this.alternateFormsOf(member).map((form) => sessionPeerIdOfName((0, exports.peerIdFromJid)(form), memberDevice)),
                this.canonicalPeerId(member),
                (0, exports.peerIdFromJid)(member),
                ...this.alternateFormsOf(member).map((form) => (0, exports.peerIdFromJid)(form))
            ];
            for (const key of bundleKeys) {
                const bundle = bundles[key];
                if (bundle !== undefined) {
                    return bundle;
                }
            }
            return undefined;
        };
        let attempts = 0;
        for (;;) {
            // A distribution in flight when the service is disposed
            // stops at the next attempt boundary (HB-698 addendum 3):
            // no further member is supplied and no ciphertext frame
            // leaves from a dead service — the caller gets the same
            // structured disposed error the send path raises. The
            // generation snapshot joins the check (HB-698 addenda
            // 11–12): after a dispose+RESTART `disposed` is false
            // again, so only the generation tells a stale
            // distribution — running under a lock entry dispose()
            // detached, or inside a retry-receipt handler that
            // started before the restart — apart from a live one.
            if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during group distribution', {
                    chatId: groupId
                });
            }
            attempts += 1;
            try {
                let encrypted;
                try {
                    encrypted = await this.signalCall('encrypt-failed', 'failed to encrypt for peer', () => this.signal.encryptForPeer(peerId, protoBytes));
                }
                catch (err) {
                    // The HB-704 mapping, at the distribution site
                    // (HB-704 addendum 1): only a genuine no-session
                    // failure consumes a supplied bundle or becomes
                    // the permanent 'messages/no-session'; a transient
                    // SignalError is rethrown as itself so this loop's
                    // own budget (and the caller's) can retry it —
                    // mapping it used to kill the whole group send on
                    // one member's stall.
                    if (isNoSessionSignalError(err)) {
                        // HB-1045: the per-device slot holds no
                        // session, but a session established before
                        // the per-device derivation sits in the
                        // legacy bare-name slot — encrypt under it
                        // before consuming a bundle or refusing,
                        // so a member mid-migration keeps receiving
                        // distributions. The generation guard
                        // mirrors the bundle path's (HB-698
                        // addendum 28): a dispose+restart inside
                        // the first encrypt stops the legacy
                        // encrypt from ratcheting a session for a
                        // dead generation.
                        if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during group distribution', {
                                chatId: groupId
                            });
                        }
                        // The legacy bare-name slot is read by the
                        // provider as device 1, so it can hold
                        // this member device's pre-HB-1045
                        // session only for the primary device or
                        // device 1; for another companion it
                        // would encrypt under device 1's session
                        // (HB-1057).
                        const memberDeviceIndex = deviceIndexOf(member);
                        const legacyCandidates = memberDeviceIndex === undefined || memberDeviceIndex <= 1
                            ? new Set([
                                legacySessionPeerIdOfName(this.canonicalPeerId(member)),
                                legacySessionPeerIdOfName((0, exports.peerIdFromJid)(member))
                            ])
                            : new Set();
                        legacyCandidates.delete(peerId);
                        for (const legacy of legacyCandidates) {
                            try {
                                encrypted = await this.signalCall('encrypt-failed', 'failed to encrypt for peer', () => this.signal.encryptForPeer(legacy, protoBytes));
                                break;
                            }
                            catch (legacyErr) {
                                // HB-636 addendum 36: a corrupt legacy
                                // slot is deterministic like a corrupt
                                // canonical slot — reset it and fall
                                // through to the supplied-bundle /
                                // fetch establishment below instead of
                                // rethrowing it as a transient failure
                                // the budgets re-encrypt against
                                // forever without ever resetting.
                                if (isCorruptSessionSignalError(legacyErr)) {
                                    await this.resetCorruptPeer(legacy);
                                    break;
                                }
                                if (!isNoSessionSignalError(legacyErr)) {
                                    throw legacyErr;
                                }
                            }
                        }
                        if (encrypted !== undefined) {
                            // The legacy slot supplied the session:
                            // fall through to the shared validation
                            // and send below.
                        }
                        else {
                            const bundle = lookupSuppliedBundle();
                            if (bundle !== undefined) {
                                // HB-698 addendum 28: a dispose+restart
                                // landing inside the first encrypt must
                                // stop the bundle processing and the
                                // second encrypt — the frame was
                                // refused afterwards, but the new
                                // generation's session had already been
                                // rebuilt and ratcheted (the 1:1 bundle
                                // site's HB-698 add. 23 guard, at this
                                // site).
                                if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                                    throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during group distribution', {
                                        chatId: groupId
                                    });
                                }
                                await this.signalCall('session-init-failed', 'failed to process the supplied peer bundle', () => this.signal.processPeerBundle(peerId, bundle));
                                if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                                    throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during group distribution', {
                                        chatId: groupId
                                    });
                                }
                                try {
                                    encrypted = await this.signalCall('encrypt-failed', 'failed to encrypt for peer', () => this.signal.encryptForPeer(peerId, protoBytes));
                                }
                                catch (secondErr) {
                                    // The mapping covers the SECOND encrypt
                                    // too (HB-704 addendum 3, the mirror of
                                    // addendum 2 at this site): a bundle that
                                    // still yields no session is the same
                                    // permanent condition, not a transient
                                    // SignalError for this loop to retry
                                    // while re-processing the same bundle.
                                    if (isNoSessionSignalError(secondErr)) {
                                        throw new errors_js_1.KernelError('messages/no-session', `no signal session exists for group member ${member} even after the supplied bundle was processed`, { chatId: groupId, cause: errorCodeOf(secondErr) });
                                    }
                                    throw secondErr;
                                }
                            }
                            else {
                                // HB-1056: no supplied bundle — fetch the
                                // member device's bundle from the server
                                // and establish before refusing. Only a
                                // fetch that also fails earns the
                                // permanent verdict.
                                const established = await this.establishFromFetchedBundle(member, peerId, generations, groupId);
                                if (established === 'established') {
                                    try {
                                        encrypted = await this.signalCall('encrypt-failed', 'failed to encrypt for peer', () => this.signal.encryptForPeer(peerId, protoBytes));
                                    }
                                    catch (secondErr) {
                                        if (!isNoSessionSignalError(secondErr)) {
                                            throw secondErr;
                                        }
                                    }
                                }
                                if (encrypted === undefined) {
                                    throw new errors_js_1.KernelError('messages/no-session', established === 'failed'
                                        ? `no signal session exists for group member ${member} and fetching a peer bundle did not establish one`
                                        : `no signal session exists for group member ${member} and no bundle was supplied`, { chatId: groupId, cause: errorCodeOf(err) });
                                }
                            }
                        }
                    }
                    else if (isCorruptSessionSignalError(err)) {
                        // HB-636 addendum 14, at the distribution
                        // site: the member's stored session is
                        // corrupt — deterministic on every attempt —
                        // so reset the peer and fail this member
                        // fast as the permanent no-session refusal
                        // instead of burning the distribution (and
                        // send) budgets re-encrypting against the
                        // same broken record.
                        await this.resetCorruptPeer(peerId);
                        // HB-636 addendum 36: after the reset the
                        // slot stands in the no-session state, so
                        // the caller's supplied bundle is tried
                        // first — the same order the no-session
                        // branch uses — instead of depending on
                        // a fetch alone while a valid supplied
                        // bundle sat unconsulted.
                        const suppliedBundle = lookupSuppliedBundle();
                        if (suppliedBundle !== undefined) {
                            if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during group distribution', {
                                    chatId: groupId
                                });
                            }
                            await this.signalCall('session-init-failed', 'failed to process the supplied peer bundle', () => this.signal.processPeerBundle(peerId, suppliedBundle));
                            if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during group distribution', {
                                    chatId: groupId
                                });
                            }
                            try {
                                encrypted = await this.signalCall('encrypt-failed', 'failed to encrypt for peer', () => this.signal.encryptForPeer(peerId, protoBytes));
                            }
                            catch (secondErr) {
                                if (!isNoSessionSignalError(secondErr)) {
                                    throw secondErr;
                                }
                            }
                        }
                        // HB-1056: the reset cleared the way for a
                        // fresh establishment — fetch the member's
                        // bundle and distribute under the rebuilt
                        // session when one can be had.
                        const established = encrypted === undefined ? await this.establishFromFetchedBundle(member, peerId, generations, groupId) : 'established';
                        if (encrypted === undefined && established === 'established') {
                            try {
                                encrypted = await this.signalCall('encrypt-failed', 'failed to encrypt for peer', () => this.signal.encryptForPeer(peerId, protoBytes));
                            }
                            catch (secondErr) {
                                if (!isNoSessionSignalError(secondErr)) {
                                    throw secondErr;
                                }
                            }
                        }
                        if (encrypted === undefined) {
                            throw new errors_js_1.KernelError('messages/no-session', `the stored signal session for group member ${member} is corrupt and was reset; a fresh session must be established before distributing`, { chatId: groupId, cause: errorCodeOf(err) });
                        }
                    }
                    else {
                        throw err;
                    }
                }
                // Disposal may have landed while the encryption was
                // in flight (HB-698 addendum 3): the frame must not
                // leave from a dead service. A restart in the same
                // window is caught by the generation snapshot
                // (HB-698 addenda 11–12), exactly as at the loop top.
                if (this.disposed || generations.some((generation) => generation !== this.generation)) {
                    throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed during group distribution', {
                        chatId: groupId
                    });
                }
                // HB-1011: a malformed distribution ciphertext fails
                // this member's budget, never ships as delivered.
                const validated = validatedCiphertext(encrypted, ['pkmsg', 'msg']);
                // HB-1043 addendum 2: the distribution frame
                // commits no record, so its id is tracked
                // before the frame leaves — a server error ack
                // naming it must un-record the member and
                // surface, instead of leaving a delivery record
                // a tracked flush alone never proved. A send
                // that never flushed retires its tracking; the
                // retry budget mints a fresh id per attempt.
                const distributionId = (0, exports.generateMessageId)();
                for (const form of this.addressFormsOf(member)) {
                    this.distributionAckTrackingSet(this.ackRejectionKey(form, distributionId), { groupId, member, peerId, keyId });
                }
                try {
                    await this.sendStanza({
                        tag: 'message',
                        attrs: { to: member, id: distributionId, type: 'text' },
                        content: [{ tag: 'enc', attrs: { v: '2', type: validated.kind }, content: validated.body }]
                    });
                }
                catch (err) {
                    for (const form of this.addressFormsOf(member)) {
                        this.distributionAckTrackingDelete(this.ackRejectionKey(form, distributionId));
                    }
                    throw err;
                }
                return;
            }
            catch (err) {
                // An invalid caller-supplied bundle is deterministic
                // (HB-932): re-processing the same bytes inside this
                // loop's budget would only re-verify the same failing
                // signatures, so it leaves on the first attempt like
                // the permanent failure the send path now calls it.
                const retryable = errorCodeOf(err) !== 'signal/invalid-bundle' && isTransient(err) && attempts < MAX_DISTRIBUTION_ATTEMPTS;
                if (retryable) {
                    // Guarded like the send backoff (HB-676
                    // addendum 5): a throwing sleep leaves as the
                    // structured backoff failure, which the caller's
                    // sendWithRetry records as a dead letter.
                    await this.sleepOrStructured(100 * 2 ** (attempts - 1));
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
        const from = this.pinnedAttr(node, 'from') ?? '';
        // HB-982 addendum 53: an overlong sender shares the empty
        // queue key instead of minting a per-ghost queue entry
        // keyed by a 100.000-char string (handleIncoming refuses
        // it with missing-address either way).
        if (from.length === 0 || from.length > MAX_CLEAN_ATTR_LENGTH) {
            return '';
        }
        let sender = from;
        // HB-916: a broadcast chat (status@broadcast) names its
        // poster in `participant`, exactly like a group — keying on
        // the broadcast address itself made EVERY poster share the
        // one "status" queue, so one poster's 500-deep flood
        // dropped other posters' stanzas at the depth cap.
        // handleIncoming already reads the sender this way (HB-688).
        const fromKind = (0, identity_js_1.classifyAddress)(from);
        if (fromKind === 'group' || fromKind === 'broadcast') {
            const participant = this.pinnedAttr(node, 'participant') ?? '';
            if (participant.length === 0 || participant.length > MAX_CLEAN_ATTR_LENGTH) {
                return '';
            }
            sender = participant;
        }
        // HB-688 addendum 1: a stanza handleIncoming will refuse
        // for its chat/sender domain shares the empty queue key
        // instead of minting a per-ghost queue entry.
        if (!isDigitChatAddress(from) || ((fromKind === 'group' || fromKind === 'broadcast') && !isDigitUserAddress(sender))) {
            return '';
        }
        // Canonicalise through the identity map when the sender's other
        // address form is already linked, so a distribution arriving
        // under one form serialises with group traffic under the other.
        const canonical = this.canonicalJid(sender);
        if (canonical !== sender) {
            return (0, exports.peerIdFromJid)(canonical);
        }
        // HB-1042: the link this stanza itself carries in
        // participant_alt is learned only inside handleIncoming,
        // after the queue key is chosen — a same-tick batch whose
        // distribution stanza teaches the link therefore keyed
        // the group ciphertext behind it under the sender's other
        // form, and the ciphertext decrypted before the
        // distribution landed. Consult the stanza's own pairing
        // claim for the QUEUE KEY ONLY: a complementary
        // phone<->lid pair keys on its phone form, exactly where
        // the learned link would canonicalise both stanzas. The
        // claim stays unverified — it never becomes a mapping
        // here (linkAltClaim still judges it in handleIncoming),
        // and the worst a false claim can do is serialise two
        // senders behind one queue, which the watchdog bounds.
        // A claim the identity map already contradicts never
        // reaches this branch: the map's canonical form won
        // above.
        const alternate = this.pinnedCleanAttr(node, 'participant_alt');
        if (alternate !== undefined && isDigitUserAddress(alternate)) {
            const senderKind = (0, identity_js_1.classifyAddress)(sender);
            const alternateKind = (0, identity_js_1.classifyAddress)(alternate);
            if (senderKind === 'user-pn' && alternateKind === 'user-lid') {
                return (0, exports.peerIdFromJid)(sender);
            }
            if (senderKind === 'user-lid' && alternateKind === 'user-pn') {
                return (0, exports.peerIdFromJid)(alternate);
            }
        }
        return (0, exports.peerIdFromJid)(sender);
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
     * A stanza that wakes on a queue entry detached by dispose()
     * (HB-698 addendum 4) is queued again on the current
     * generation's entry instead of running beside stanzas queued
     * on a new one, so the per-sender order survives a restart.
     */
    // HB-1035 addendum 8: returns the stanza's processing promise —
    // resolves after handleIncoming completes, ACK_DECLINED when the
    // stanza is dropped uncommitted (overflow, disposed) so the core
    // ack is declined and the server redelivers.
    enqueueReceive(node) {
        const key = this.receiveKeyOf(node);
        let entry = this.receiveQueues.get(key);
        if (entry === undefined) {
            if (this.receiveQueues.size >= MAX_RECEIVE_QUEUES) {
                entry = this.overflowReceive ??= { tail: Promise.resolve(), pending: 0, bytes: 0, generation: this.generation };
            }
            else {
                entry = { tail: Promise.resolve(), pending: 0, bytes: 0, generation: this.generation };
                this.receiveQueues.set(key, entry);
            }
        }
        const current = entry;
        const isOverflow = current === this.overflowReceive;
        const stanzaBytes = stanzaByteSize(node);
        if (current.pending >= MAX_RECEIVE_QUEUE_DEPTH ||
            (current.pending > 0 && current.bytes + stanzaBytes > MAX_RECEIVE_QUEUE_BYTES)) {
            // Depth cap (HB-742) and byte cap (HB-742 addendum 1):
            // drop observably, never silently — the stanza gets no
            // receipt, so the server redelivers it once the queue
            // drains.
            // HB-982 addendum 53: the overflow signal carries only
            // capped identifiers — an overlong chat/id is reported
            // as absent, not echoed whole.
            const dropChatId = this.pinnedCleanAttr(node, 'from') ?? '';
            const dropId = this.pinnedCleanAttr(node, 'id') ?? '';
            this.busEmit('messages.receive-queue-overflow', { chatId: dropChatId, id: dropId, code: 'messages/receive-queue-full' });
            // HB-1035 addendum 8: decline the ack — an acked overflow
            // drop would never be redelivered.
            return Promise.resolve(client_js_1.ACK_DECLINED);
        }
        current.pending += 1;
        current.bytes += stanzaBytes;
        const previous = current.tail;
        let releaseInner;
        const mine = new Promise((resolve) => {
            releaseInner = resolve;
        });
        current.tail = previous.then(() => mine);
        const startedAt = this.safeNow();
        return (async () => {
            let timer;
            // HB-540 addendum 1: remember whether the watchdog, not
            // the predecessor, released this stanza — an
            // order-dependent failure below then declines the ack
            // instead of acking the stanza away uncommitted.
            let watchdogReleased = false;
            try {
                await Promise.race([
                    previous,
                    new Promise((resolve) => {
                        // Service-owned (HB-698): dispose() clears this
                        // timer, so a stanza still queued at disposal
                        // never produces a watchdog emit from a dead
                        // service; the disposed check inside is the
                        // second line for a timer already firing.
                        timer = this.setServiceTimer(() => {
                            watchdogReleased = true;
                            if (!this.disposed) {
                                this.busEmit('messages.lock-watchdog', { chatId: key, waitedMs: this.safeNow() - startedAt });
                            }
                            resolve();
                        }, this.lockTimeoutMs);
                    })
                ]);
            }
            finally {
                if (timer !== undefined) {
                    this.clearServiceTimer(timer);
                }
            }
            try {
                if (this.disposed) {
                    // Dropped: a disposed (not restarted) service
                    // never handles a parked stanza — decline the
                    // ack (HB-1035 addendum 8) so the server
                    // redelivers it instead of treating the
                    // enqueue-time ack as receipt.
                    return client_js_1.ACK_DECLINED;
                }
                else if (current.generation !== this.generation || (!isOverflow && this.receiveQueues.get(key) !== current)) {
                    // Detached by dispose() (HB-698 addendum 4): the
                    // stanza waited out a dispose+restart under an
                    // entry the map no longer holds. Handling it
                    // here would run it beside stanzas queued on the
                    // new entry and break the per-sender order —
                    // queue it again on the current generation's
                    // entry instead, so it keeps its place behind
                    // whatever arrived since. The ack settlement
                    // chains to the re-queued processing.
                    return await this.enqueueReceive(node);
                }
                else {
                    const outcome = await this.handleIncoming(node, watchdogReleased);
                    // HB-540 addendum 1 / HB-609 addendum 67 /
                    // HB-1038 addendum 4: the handler declined
                    // the ack — the stanza is uncommitted for a
                    // transient, redelivery-healable reason
                    // (order inversion, decrypt timeout,
                    // bot-secret absence), so the server must
                    // redeliver it instead of treating the ack
                    // as receipt.
                    if (outcome === client_js_1.ACK_DECLINED) {
                        return client_js_1.ACK_DECLINED;
                    }
                    // HB-1035 addendum 8: a dispose/restart landing
                    // mid-processing abandons the stanza uncommitted
                    // (handleIncoming's own disposed/generation
                    // checks return early) — decline the ack so the
                    // server redelivers; a stanza that did commit
                    // before the dispose dedupes on redelivery.
                    if (this.disposed || current.generation !== this.generation) {
                        return client_js_1.ACK_DECLINED;
                    }
                }
            }
            catch {
                // handleIncoming routes every expected failure to an event;
                // this catch is the last line against an orphaned rejection.
            }
            finally {
                releaseInner?.();
                current.pending -= 1;
                current.bytes -= stanzaBytes;
                if (!isOverflow && current.pending <= 0 && this.receiveQueues.get(key) === current) {
                    this.receiveQueues.delete(key);
                }
            }
        })();
    }
    async handleIncoming(node, orderInverted = false) {
        // Generation snapshot (HB-698 addendum 15): branches that
        // await past the post-decrypt disposed check compare
        // against this, so a dispose+restart landing mid-await is
        // seen even though `disposed` is false again by then.
        const handlerGeneration = this.generation;
        const chatId = this.pinnedAttr(node, 'from') ?? '';
        const id = this.pinnedAttr(node, 'id') ?? '';
        // HB-1018: a whitespace-only from/id is no address at all —
        // length-only guards committed, decrypted and receipted a
        // ghost peer named ' '.
        // HB-982 addendum 53: an overlong chat/id is no address
        // either — a 100.000-char id committed and was echoed
        // whole in the receipt stanza (the pinnedCleanAttr cap
        // the receipt paths already apply).
        if (chatId.length > MAX_CLEAN_ATTR_LENGTH || id.length > MAX_CLEAN_ATTR_LENGTH || chatId.trim().length === 0 || id.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatId) || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(id)) {
            // HB-982 addendum 92: the emit carries capped
            // identifiers, like the overflow signal — the
            // overlong chat/id this gate just refused was
            // echoed whole onto the bus.
            this.busEmit('messages.decrypt-failure', {
                chatId: this.pinnedCleanAttr(node, 'from') ?? '',
                id: this.pinnedCleanAttr(node, 'id') ?? '',
                code: 'messages/missing-address'
            });
            return;
        }
        const chatKind = (0, identity_js_1.classifyAddress)(chatId);
        // HB-688 addendum 1: a chat outside the known domains —
        // or inside one with a non-digit user part — is not a
        // 1:1 peer either. It used to fall through to the peer
        // branch and commit, decrypt and receipt under a ghost
        // address; refuse it structurally, without a failure
        // strike, exactly like the newsletter ciphertext below.
        if (!isDigitChatAddress(chatId)) {
            this.busEmit('messages.decrypt-failure', { chatId, id, code: 'messages/unsupported-chat' });
            return;
        }
        // A newsletter channel is not a 1:1 peer (HB-691): channel
        // posts do not arrive as signal ciphertext from a session the
        // channel never built with us, so decrypting under a ghost
        // peer named by the channel id only manufactured failures,
        // escalations, a reset of that ghost and a retry receipt TO
        // the channel address. Reject the stanza structurally, before
        // any decryption, without counting a failure. (A receive
        // surface for channels is a separate coverage decision; this
        // pipeline has none.)
        if (chatKind === 'newsletter') {
            // D-1703-A: a channel stanza carrying a <plaintext> child is
            // not signal ciphertext at all — the donor-recorded receive
            // shape carries the already-plain message proto there.
            // Decode it (the shared parser unwraps a deviceSentMessage
            // envelope), commit it and announce it; no receipt is sent
            // to a channel (no receipt shape is recorded for channels).
            // HB-609 addendum 46: iterate the plaintext
            // candidates until one parses — the first
            // bytes-carrying child used to shadow a valid
            // second one, and its parse failure ended the
            // stanza as a decrypt-failure with no upsert.
            // HB-1004 addendum 163 + HB-975 addendum 55: one
            // pinned, guarded pass, mirroring the main path's
            // discipline (addenda 98/154). The bare filter read
            // child.tag/content outside any try, so a throwing
            // getter killed the stanza silently in the receive
            // queue's catch — no upsert, no failure event, no
            // receipt — and the parse loop then re-read
            // plainChild.content fresh, so a flipping getter
            // (sound bytes at filter time, garbage at parse
            // time) killed a sound post as a parse failure. An
            // array carrying node properties is no child node
            // either (addendum 55, the main path's isNodeChild
            // rule). An unreadable child counts as absent; the
            // pinned bytes serve both the filter and the parse.
            const plainBytesList = [];
            for (const child of safeNodeChildren(node)) {
                if (plainBytesList.length >= 1024) {
                    break;
                }
                if (child === null || typeof child !== 'object' || Array.isArray(child)) {
                    continue;
                }
                let tag;
                let content;
                try {
                    tag = child.tag;
                    content = child.content;
                }
                catch {
                    continue;
                }
                if (tag === 'plaintext' && content instanceof Uint8Array) {
                    plainBytesList.push(content);
                }
            }
            if (plainBytesList.length > 0) {
                // HB-688 addendum 1: a channel post's author is a
                // user address or nobody — a participant naming
                // another domain (a group, a foreign server) is
                // not an author, so the post falls back to the
                // channel itself, as for a missing participant.
                const plainParticipant = this.pinnedCleanAttr(node, 'participant');
                const sender = plainParticipant !== undefined && isDigitUserAddress(plainParticipant) ? plainParticipant : chatId;
                // HB-1018 addendum 10: an internally-whitespaced
                // server_id ('a b') passed the trim-only check and
                // committed under a ghost id; fall back to the stanza
                // id, as for a blank one.
                const messageId = this.pinnedCleanAttr(node, 'server_id') ?? id;
                const dedupKeys = this.dedupKeysFor(chatId, sender, sender, messageId);
                if (dedupKeys.some((key) => this.dedupHas(key))) {
                    // HB-698 addendum 33: a post committed while
                    // disposed still owes its announce — this
                    // redelivery discharges it instead of
                    // swallowing the post a second time.
                    await this.dischargeAnnounceOwed(dedupKeys, undefined, chatId);
                    return;
                }
                // HB-931 facet 1: the in-memory dedup tier is empty
                // after a restart, but the commit is durable — the
                // record this branch itself stored. A channel gets
                // no receipt, so the server redelivers unacked
                // stanzas; without this check the redelivery was
                // parsed, upserted and announced a second time.
                // Mirror the signal path's committed-check: only an
                // INBOUND record is evidence, and a throwing store
                // degrades to "not committed" (HB-703 precedent).
                let committedInbound = false;
                try {
                    const stored = await this.storeGetInbound(chatId, messageId);
                    // Sender-matched (HB-627 addendum 5): another
                    // author's record under this id is not evidence
                    // THIS post committed.
                    committedInbound =
                        stored !== undefined && !stored.fromMe && this.storedSenderMatches(stored.from, sender, sender);
                }
                catch {
                    committedInbound = false;
                }
                if (committedInbound) {
                    for (const key of dedupKeys) {
                        this.dedupSet(key);
                    }
                    // HB-698 addendum 33: discharge an owed
                    // announce the in-memory tier evicted.
                    await this.dischargeAnnounceOwed(dedupKeys, undefined, chatId);
                    return;
                }
                // Disposal during the committed-check await (HB-698
                // addendum 16): the only disposed check sat AFTER the
                // commit below, so a dead service still wrote the
                // channel post to the store and never announced it.
                if (this.disposed || handlerGeneration !== this.generation) {
                    return;
                }
                let parsed;
                let parseError;
                for (const plainBytes of plainBytesList) {
                    try {
                        parsed = (0, message_proto_js_1.parseMessageProto)(plainBytes);
                        break;
                    }
                    catch (err) {
                        parseError = err;
                    }
                }
                if (parsed === undefined) {
                    this.busEmit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(parseError) });
                    return;
                }
                const tRaw = this.pinnedAttr(node, 't');
                const tAttr = tRaw !== undefined ? Number(tRaw) : Number.NaN;
                const stored = {
                    id: messageId,
                    chatId,
                    from: sender,
                    fromMe: false,
                    content: parsed.content,
                    timestamp: Number.isFinite(tAttr) && tAttr > 0 && tAttr <= MAX_WIRE_TIMESTAMP_SECONDS ? Math.trunc(tAttr) * 1000 : this.safeNow(),
                    ...(parsed.secureMetaServiceLabel ? { secureMetaServiceLabel: true } : {}),
                    ...this.stanzaUsernames(node, true, false)
                };
                try {
                    await this.storeUpsert(chatId, stored);
                }
                catch (err) {
                    // HB-698 addendum 24: disposal during the commit
                    // await must not let a dead service announce the
                    // failure on the shared bus.
                    if (!this.disposed) {
                        this.busEmit('messages.commit-failed', {
                            chatId,
                            id: messageId,
                            code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                        });
                    }
                    // HB-1035 addendum 25: the post never
                    // committed — decline the ack so the
                    // server redelivers it; completing
                    // normally acked a transient store
                    // failure into a permanent loss (a
                    // channel draws no delivery receipt, so
                    // the ack is the only redelivery lever).
                    return client_js_1.ACK_DECLINED;
                }
                for (const key of dedupKeys) {
                    this.dedupSet(key);
                }
                // Post-commit checks test disposal only, never the
                // generation (HB-698 addendum 4): the record is
                // committed and deduped, so suppressing the announce
                // after a dispose+restart would lose the message for
                // good — the redelivery is deduped and never
                // re-announced. A restarted service is alive and
                // must finish announcing what it committed.
                // HB-698 addendum 33: when disposal is still in
                // force at this check, the announce is recorded
                // as owed — the redelivery after the restart
                // discharges it instead of swallowing the post.
                if (this.disposed) {
                    this.recordAnnounceOwed({
                        kind: 'newsletter',
                        stage: 'full',
                        keys: dedupKeys,
                        stored,
                        parsed,
                        sender,
                        canonicalSender: sender,
                        groupOrBroadcast: true,
                        fromSelf: false,
                        botAttempted: false
                    });
                    return;
                }
                this.markAnnounced(dedupKeys);
                this.busEmit('messages.upsert', { message: stored });
                this.announceInteropMessages([stored]);
                // The content hook fires for a committed channel post
                // exactly as on the signal path (HB-1006): its contract
                // is "after a received message is committed", and
                // skipping it here left hook consumers (anti-delete
                // retention, poll ingestion) blind to channel traffic.
                this.invokeOnContent({ message: stored, parsed });
                return;
            }
            this.busEmit('messages.decrypt-failure', { chatId, id, code: 'messages/unsupported-chat' });
            return;
        }
        const isGroup = chatKind === 'group';
        // A broadcast chat (status@broadcast, broadcast lists) names
        // its sender in `participant`, exactly like a group (HB-688):
        // treating the broadcast address itself as a 1:1 peer made a
        // ghost peer out of it — decrypt attempts under a session that
        // never existed, one shared failure counter across ALL
        // posters, and a retry receipt addressed to the broadcast.
        const isBroadcast = chatKind === 'broadcast';
        const participant = this.pinnedAttr(node, 'participant');
        const sender = isGroup || isBroadcast ? (participant ?? '') : chatId;
        // HB-982 addendum 53: an overlong sender names no author
        // either (the chat/id cap above).
        if (sender.length > MAX_CLEAN_ATTR_LENGTH || sender.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(sender)) {
            this.busEmit('messages.decrypt-failure', { chatId, id, code: 'messages/missing-participant' });
            return;
        }
        // HB-688 addendum 1: a group/broadcast participant
        // outside the user domains (a channel, a group, a
        // foreign server) named a ghost author whose stripped
        // peer id collided with real users' session space. Only
        // a digit user address may author group traffic.
        if ((isGroup || isBroadcast) && !isDigitUserAddress(sender)) {
            this.busEmit('messages.decrypt-failure', { chatId, id, code: 'messages/missing-participant' });
            return;
        }
        // Own-device echo (HB-684): a message we sent from another
        // device fans out back to this client as an ordinary stanza
        // whose sender IS us. It is not peer traffic: an echo that
        // fails to decrypt (the normal multi-device case — it was
        // encrypted under the originating device's session) must
        // never strike the failure counter, reset OUR OWN session or
        // draw a retry receipt to ourselves; an echo that does
        // decrypt is our own message, committed fromMe in the chat it
        // was sent TO (the stanza's `recipient`), not in a chat named
        // by our own JID.
        const meJid = this.selfJidOf();
        // The comparison is form-blind (HB-684 addendum 2): an echo
        // arriving under our OTHER address form (our LID when creds
        // carry our PN, or the reverse) is still our own traffic —
        // comparing raw peer ids only recognised the same-form echo
        // and let the cross-form one strike the failure counter,
        // reset OUR OWN session and draw a retry receipt to
        // ourselves. Canonicalising both sides through the identity
        // map recognises every linked form of our own address.
        const fromSelf = meJid !== undefined &&
            ((0, exports.peerIdFromJid)(sender) === (0, exports.peerIdFromJid)(meJid) || this.canonicalJid(sender) === this.canonicalJid(meJid));
        // HB-1018 add. 5: a whitespace-bearing recipient passed
        // the length-only check and committed the echo under a
        // ghost chat; fall back to chatId, as for a missing one.
        const recipientAttr = this.pinnedCleanAttr(node, 'recipient');
        // HB-688 addendum 1: the echo's recipient names the
        // commit chat, so it takes the same chat-domain binding
        // as `from` — a foreign-domain recipient committed our
        // own echo under a ghost chat.
        // HB-688 addendum 2: the binding is the USER domains —
        // this branch is a one-to-one echo (not group, not
        // broadcast), so its recipient is the peer we sent to;
        // a newsletter, group or status recipient passed the
        // wider chat binding and committed the echo into a
        // ghost channel/group/status chat. The recorded
        // interop form stays a legitimate peer address.
        const commitChatId = fromSelf &&
            !isGroup &&
            !isBroadcast &&
            recipientAttr !== undefined &&
            (isDigitUserAddress(recipientAttr) || isInteropChatAddress(recipientAttr))
            ? recipientAttr
            : chatId;
        const children = safeNodeChildren(node);
        // Wire children are typed as nodes, but a malformed stanza can
        // carry null / non-object entries; reading `.tag` off one throws
        // a raw TypeError and the stanza then dies silently in the
        // handler's catch. Filter to real nodes first, so a malformed
        // child yields the structured 'messages/no-enc-node' event.
        // HB-975 addendum 40: an array carrying node
        // properties is no child node.
        const isNodeChild = (child) => child !== null && typeof child === 'object' && !Array.isArray(child);
        const pinned = [];
        for (const child of children) {
            if (pinned.length >= 1024) {
                break;
            }
            if (!isNodeChild(child)) {
                continue;
            }
            let tag;
            let content;
            let attrs;
            try {
                tag = child.tag;
                content = child.content;
                attrs = child.attrs;
            }
            catch {
                continue;
            }
            if (typeof tag !== 'string') {
                continue;
            }
            // HB-1004 addendum 154: the attrs snapshot itself is
            // guarded per key with an examined budget — the bare
            // spread sat outside the tag/content/attrs try, so
            // one throwing attrs getter killed the stanza
            // silently (no decrypt, no upsert, no receipt, no
            // event), and the spread read every key of a
            // hostile attrs object unbounded. An unreadable key
            // counts as absent; the readable keys stay pinned.
            const snapshotAttrs = {};
            if (attrs !== null && typeof attrs === 'object') {
                let attrKeys = [];
                try {
                    attrKeys = Object.keys(attrs);
                }
                catch {
                    attrKeys = [];
                }
                let examinedAttrs = 0;
                for (const attrKey of attrKeys) {
                    examinedAttrs += 1;
                    if (examinedAttrs > MAX_NODE_CHILDREN_EXAMINED) {
                        break;
                    }
                    let attrValue;
                    try {
                        attrValue = attrs[attrKey];
                    }
                    catch {
                        continue;
                    }
                    if (typeof attrValue === 'string') {
                        Object.defineProperty(snapshotAttrs, attrKey, {
                            value: attrValue,
                            enumerable: true,
                            writable: true,
                            configurable: true
                        });
                    }
                }
            }
            const snapshot = content === undefined ? { tag, attrs: snapshotAttrs } : { tag, attrs: snapshotAttrs, content: content };
            pinned.push({
                node: snapshot,
                tag,
                content,
                bytes: content instanceof Uint8Array && actualByteLength(content) > 0,
                msmsgTyped: tag === 'enc' && attrString(snapshot, 'type') === 'msmsg'
            });
        }
        const botPinned = pinned.find((entry) => entry.tag === 'msmsg' && entry.bytes) ??
            pinned.find((entry) => entry.msmsgTyped && entry.bytes) ??
            pinned.find((entry) => entry.tag === 'msmsg') ??
            pinned.find((entry) => entry.msmsgTyped);
        const botNode = botPinned?.node;
        // HB-1038 addendum 6: a second msmsg-typed enc is bot
        // payload, never the signal enc — selecting it routed
        // the stanza to signal/unsupported-kind and shadowed
        // the genuine msg enc behind it, losing the message.
        const encPinned = pinned.find((entry) => entry !== botPinned && !entry.msmsgTyped && entry.tag === 'enc' && entry.bytes);
        const encNode = encPinned?.node;
        if (encNode === undefined || !(encNode.content instanceof Uint8Array)) {
            // Bot-only stanza (HB-580): the msmsg payload IS the
            // message, so it goes through the same locked order as any
            // other stanza (Bagian 3) — dedup, decrypt, commit,
            // receipt, announce — instead of being announced on
            // arrival with no dedup, no commit and no receipt, which
            // made the server redeliver it forever and re-announced
            // the payload on every redelivery.
            if (botNode !== undefined && botNode.content instanceof Uint8Array) {
                const canonicalSender = this.canonicalJid(sender);
                // HB-684 addendum 5: the bot-only branch commits
                // under commitChatId like the signal path — an
                // own-device echo belongs to the recipient chat
                // the stanza names, not to a chat named by our
                // own JID. Dedup, the durable lookup and the
                // marker upsert all key on it.
                const dedupKeys = this.dedupKeysFor(commitChatId, sender, canonicalSender, id);
                // Committed-check BEFORE decryption (HB-931 addendum 2,
                // mirroring the signal and newsletter paths): the
                // durable marker (facet 2) recognises a redelivery
                // after a restart, but decrypting first meant a
                // redelivery arriving when the secret was absent or
                // rotated never reached the marker — the owed receipt
                // never re-sent and the server redelivered forever.
                // The marker must also be THIS sender's, in the same
                // direction (HB-627 addendum 5): another author's
                // marker under this id is not evidence.
                let durableBotCommit = false;
                try {
                    const stored = await this.storeGetInbound(commitChatId, id);
                    durableBotCommit =
                        stored !== undefined &&
                            stored.botMsmsg === true &&
                            stored.fromMe === fromSelf &&
                            this.storedSenderMatches(stored.from, sender, canonicalSender);
                }
                catch {
                    durableBotCommit = false;
                }
                // HB-698 addendum 24: disposal (or a dispose+restart)
                // during the durable-check await must not let the
                // owed receipt — or the decrypt below — leave from a
                // dead or stale generation.
                if (this.disposed || handlerGeneration !== this.generation) {
                    return;
                }
                if (durableBotCommit) {
                    for (const key of dedupKeys) {
                        this.dedupSet(key);
                    }
                }
                if (durableBotCommit || dedupKeys.some((key) => this.dedupHas(key))) {
                    // HB-698 addendum 33: a payload committed
                    // while disposed still owes its announce —
                    // discharge it before the receipt-only
                    // swallow below.
                    const owedDischarged = await this.dischargeAnnounceOwed(dedupKeys, botNode, chatId);
                    // Already committed once: no re-announce, but a
                    // receipt that never left is still owed (HB-561).
                    // Own-device echoes are exempt (HB-684 addendum,
                    // run-1763): no receipt is ever owed to ourselves.
                    if (!owedDischarged && !fromSelf && !dedupKeys.some((key) => this.receipted.has(key))) {
                        this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
                    }
                    return;
                }
                // A payload that fails to decrypt is an uncommitted
                // message and gets no receipt, exactly like a signal
                // decrypt failure.
                // HB-1038 addendum 4: it also declines the core ack.
                // The bot-only branch used to complete normally
                // here, so a transiently absent secret (or a failed
                // open) was acked away and the server never
                // redelivered — the signal+bot twin withholds its
                // receipt for exactly this case. A host that never
                // configured a secret is different: the payload is
                // not this service's to open, and the stanza keeps
                // the no-enc-node verdict below.
                const botOutcome = await this.decryptBotMsmsg(botNode, chatId, id, sender);
                if (botOutcome === 'failed') {
                    return client_js_1.ACK_DECLINED;
                }
                if (botOutcome === undefined && this.botMessageSecret !== undefined) {
                    this.busEmit('messages.decrypt-failure', { chatId, id, code: 'meta-ai/secret-unavailable' });
                    return client_js_1.ACK_DECLINED;
                }
                // HB-698 addendum 17: disposal during the secret
                // resolution must not commit from a dead service —
                // the commit landed while receipt/announce were
                // held, so the host was never told.
                if (this.disposed) {
                    return;
                }
                if (botOutcome !== undefined) {
                    // The durable marker is the commit point (Bagian 3
                    // step 4, HB-931 facet 2); the dedup record is
                    // written only AFTER it lands (HB-931 addendum 1):
                    // recording dedup first meant a failed marker
                    // commit still acked the redelivery, and the
                    // payload was never announced or committed. Only
                    // after both may the receipt leave and the payload
                    // be announced.
                    try {
                        await this.storeUpsert(commitChatId, {
                            id,
                            chatId: commitChatId,
                            from: sender,
                            fromMe: fromSelf,
                            content: { text: botOutcome.text },
                            timestamp: this.safeNow(),
                            botMsmsg: true,
                            ...this.stanzaUsernames(node, isGroup || isBroadcast, fromSelf)
                        });
                    }
                    catch (err) {
                        // HB-698 addendum 24: no commit-failed announce
                        // from a service disposed during the commit await.
                        if (!this.disposed) {
                            this.busEmit('messages.commit-failed', {
                                chatId: commitChatId,
                                id,
                                code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                            });
                        }
                        // HB-1035 addendum 25: the marker never
                        // landed, so the payload is uncommitted
                        // — decline the ack; the redelivery
                        // re-offers the payload exactly as a
                        // failed decrypt above already does.
                        return client_js_1.ACK_DECLINED;
                    }
                    for (const key of dedupKeys) {
                        this.dedupSet(key);
                    }
                    // Disposal only, not generation: committed +
                    // deduped, so a dispose+restart must still
                    // announce (see the channel post-commit note).
                    // HB-698 addendum 33: still disposed at the
                    // check — record the announce as owed for
                    // the redelivery.
                    if (this.disposed) {
                        this.recordAnnounceOwed({
                            kind: 'bot',
                            stage: 'full',
                            keys: dedupKeys,
                            stored: {
                                id,
                                chatId: commitChatId,
                                from: sender,
                                fromMe: fromSelf,
                                content: { text: botOutcome.text },
                                timestamp: this.safeNow(),
                                botMsmsg: true
                            },
                            sender,
                            canonicalSender,
                            groupOrBroadcast: isGroup || isBroadcast,
                            fromSelf,
                            botAttempted: true,
                            botOutcome
                        });
                        return;
                    }
                    this.markAnnounced(dedupKeys);
                    // The fromSelf guard applies here exactly as on the
                    // signal path (HB-684 addendum, run-1763): an
                    // own-device msmsg echo is our own payload — it
                    // draws no delivery receipt to our own JID and is
                    // not announced as a peer's meta-ai message. The
                    // dedup record above still stands, so a redelivery
                    // is recognised and dropped the same way.
                    if (!fromSelf) {
                        // The bot-only branch passes the same
                        // group-or-broadcast flag as every signal-path
                        // site (HB-696 addendum 2): a broadcast poster's
                        // delivery receipt must name the poster in
                        // `participant`, or the server cannot attribute
                        // the delivery to them.
                        this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
                        this.announceBotMsmsg(botOutcome, commitChatId, id, sender);
                    }
                    return;
                }
            }
            this.busEmit('messages.decrypt-failure', { chatId, id, code: 'messages/no-enc-node' });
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
        // HB-1045: the decryption slot is the canonical name
        // carrying the sender stanza's device — deriving it from
        // canonicalSenderJid alone would lose the device, because
        // the identity map answers bare forms.
        let senderPeerId = this.canonicalSessionPeerId(sender);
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
        const earlyCanonicalSender = this.canonicalJid(sender);
        const earlyDedupKeys = this.dedupKeysFor(commitChatId, sender, earlyCanonicalSender, id);
        if (earlyDedupKeys.some((key) => this.dedupHas(key))) {
            // HB-698 addendum 33: a message committed while
            // disposed still owes its announce — discharge
            // it here instead of the receipt-only swallow.
            const owedDischarged = await this.dischargeAnnounceOwed(earlyDedupKeys, botNode, chatId);
            // HB-1038: a pending bot payload retries on this
            // redelivery (and governs the receipt) instead of
            // being swallowed here.
            const botRetry = await this.retryPendingBotMsmsg(botNode, chatId, commitChatId, id, sender, fromSelf, isGroup || isBroadcast, earlyDedupKeys);
            if (botRetry === 'pending') {
                // HB-1035 addendum 25: the payload is still
                // unopened — decline the ack so the server
                // redelivers again; the withheld receipt
                // alone never provoked that redelivery.
                return client_js_1.ACK_DECLINED;
            }
            if (botRetry === 'landed') {
                return;
            }
            // An own-device echo gets no delivery receipt (HB-684):
            // the message is ours, there is no peer delivery to
            // acknowledge.
            if (!owedDischarged && !fromSelf) {
                this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, earlyDedupKeys);
            }
            // HB-1035 addendum 14 (facet 1): the encrypted
            // content kind is invisible pre-decrypt, so the
            // in-process history-commit marks say whether a
            // hist_sync receipt may still be owed here.
            if (!owedDischarged && earlyDedupKeys.some((key) => this.historyCommittedKeys.has(key))) {
                this.sendHistSyncReceipt(commitChatId, id, sender, isGroup || isBroadcast, earlyDedupKeys);
            }
            return;
        }
        // The in-memory dedup tiers are empty after a restart, but
        // the COMMIT is durable (HB-627 addendum 1 + HB-621
        // addendum 1 + HB-627 addendum 2): a message committed
        // before the restart sits in the persistent store, so its
        // post-restart redelivery is recognised here instead of
        // falling through to a decrypt that must fail on the
        // consumed key — a failure the old code counted as a
        // strike, escalating at the threshold into a reset of a
        // healthy session (1:1 msg and pkmsg alike; the group form
        // drew spurious decrypt-failure and escalation events).
        // Only an INBOUND record is evidence: the store shares one
        // id namespace per chat, and a fromMe record under this id
        // names OUR message, not this stanza. The lookup reads the
        // inbound side explicitly (HB-910): get() answers retry
        // receipts from the outbound record first, so a peer that
        // reused one of our visible outbound ids (the HB-694
        // premise) would shadow its own inbound record there and
        // the redelivery would fall through to a decrypt that must
        // fail on the consumed key. A store without getInbound
        // falls back to get() — the old behaviour, shadow-blind
        // for colliding ids only. A store read that throws
        // degrades to "not committed" (the HB-703 precedent): the
        // stanza takes the ordinary decrypt path rather than being
        // dropped on a broken store. On a hit the dedup keys are
        // re-recorded, so later redeliveries are caught by the
        // in-memory tier again, and the delivery receipt is
        // re-sent — the server redelivers precisely because it
        // never saw one (HB-561).
        if (!fromSelf) {
            let committedInbound = false;
            let committedRecord;
            try {
                const committedChats = new Set([commitChatId, ...this.alternateFormsOf(commitChatId)]);
                for (const form of [...committedChats]) {
                    const bare = deviceStrippedJid(form);
                    if (bare !== undefined) {
                        committedChats.add(bare);
                    }
                }
                for (const chat of committedChats) {
                    const stored = await this.storeGetInbound(chat, id);
                    // Sender-matched (HB-627 addendum 5): the check
                    // keyed only chat+id, so a group participant's
                    // genuine message was swallowed pre-decrypt —
                    // and receipted — over ANOTHER participant's
                    // record under the same id. Only this sender's
                    // record, in any linked form, is evidence.
                    if (stored !== undefined &&
                        !stored.fromMe &&
                        this.storedSenderMatches(stored.from, sender, earlyCanonicalSender)) {
                        committedInbound = true;
                        committedRecord = stored;
                        break;
                    }
                }
            }
            catch {
                committedInbound = false;
            }
            // HB-698 addendum 24: disposal (or a dispose+restart)
            // during the committed-check await must not let the owed
            // receipt leave from a dead or stale generation; the
            // unreceipted redelivery is recognised again later.
            if (this.disposed || handlerGeneration !== this.generation) {
                return;
            }
            if (committedInbound) {
                for (const key of earlyDedupKeys) {
                    this.dedupSet(key);
                }
                // HB-698 addendum 33: discharge an owed
                // announce the in-memory tier evicted.
                const owedDischarged = await this.dischargeAnnounceOwed(earlyDedupKeys, botNode, chatId);
                // HB-1038: same pending-bot retry as the
                // in-memory dedup branch (the durable flag is
                // what survives the restart this branch serves).
                const botRetry = await this.retryPendingBotMsmsg(botNode, chatId, commitChatId, id, sender, fromSelf, isGroup || isBroadcast, earlyDedupKeys);
                if (botRetry === 'pending') {
                    // HB-1035 addendum 25: still unopened —
                    // decline the ack for the next redelivery.
                    return client_js_1.ACK_DECLINED;
                }
                if (botRetry === 'landed') {
                    return;
                }
                if (!owedDischarged) {
                    this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, earlyDedupKeys);
                }
                // HB-1035 addendum 14 (facet 1): a durable
                // history record recognised post-restart
                // still owes its hist_sync receipt when the
                // first send never landed; the durable
                // marker/content is the evidence the
                // pre-decrypt branch can see.
                if (!owedDischarged &&
                    committedRecord !== undefined &&
                    (committedRecord.historySync === true || 'historySyncNotification' in committedRecord.content)) {
                    this.noteHistoryCommitted(earlyDedupKeys);
                    this.sendHistSyncReceipt(commitChatId, id, sender, isGroup || isBroadcast, earlyDedupKeys);
                }
                return;
            }
        }
        const encTypeAttr = attrString(encNode, 'type');
        const encType = encTypeAttr ?? 'msg';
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
                    this.busEmit('messages.decrypt-failure', { chatId, id, code: 'messages/plaintext-distribution-rejected' });
                    return;
                }
            }
            catch {
                // Not a distribution stanza: fall through to decryption.
            }
        }
        if (parsed === undefined) {
            // Disposal during the committed-check await (HB-698
            // addendum 16): decrypting from a dead service consumes
            // ratchet/pre-key material for a stanza that will only
            // be discarded — check before the decrypt, not after.
            if (this.disposed || handlerGeneration !== this.generation) {
                return;
            }
            // A 1:1 enc stanza with NO type attribute (HB-609
            // addendum 12): the default above silently routes it as
            // a ratchet ('msg') body, so a VALID pkmsg body fails
            // decryption as a session failure and three such
            // stanzas reset a healthy session. An absent kind is a
            // pre-decrypt validation failure, exactly like an
            // unknown kind (addendum 3): surfaced, never counted.
            // The group path ignores the kind entirely, so it is
            // exempt; an own-device echo stays silent, as on the
            // decrypt-failure path below.
            if (!isGroup && encTypeAttr === undefined) {
                if (!fromSelf) {
                    this.noteValidationFailure(chatId, id, 'signal/unsupported-kind');
                }
                return;
            }
            // HB-609 addendum 56: the group path ignored the
            // enc type entirely — a bogus, missing, or 1:1
            // ('pkmsg'/'msg') type on a group stanza decrypted
            // as sender-key ciphertext. Group ciphertext is
            // 'skmsg' by construction; anything else is the
            // same pre-decrypt validation failure as above.
            if (isGroup && encTypeAttr !== 'skmsg') {
                if (!fromSelf) {
                    this.noteValidationFailure(chatId, id, 'signal/unsupported-kind');
                }
                return;
            }
            let plaintext;
            try {
                try {
                    plaintext = isGroup
                        ? await this.signal.decryptFromGroup(chatId, senderPeerId, encNode.content)
                        : await this.signal.decryptFromPeer(senderPeerId, encType, encNode.content);
                }
                catch (firstErr) {
                    // Alternate-form fallback (HB-549 addenda 6–7): a
                    // session (1:1) or sender-key state (group) that was
                    // established under the sender's OTHER address form
                    // before the LID<->PN link was learned sits under
                    // that form, not under the canonical form this
                    // stanza canonicalised to. When the canonical
                    // lookup proves the state is not there (a 1:1
                    // 'signal/decrypt-failed' from a missing record, a
                    // group 'signal/no-sender-key'), try the raw form
                    // the stanza actually arrived in before counting
                    // anything — otherwise every later message from
                    // that peer failed against an orphaned healthy
                    // session and the third strike reset it.
                    //
                    // The group arm also covers 'signal/decrypt-failed'
                    // (HB-549 addendum 9): a sender-key ROTATION can
                    // split the state across BOTH forms — the old chain
                    // under the raw form, the new chain under the
                    // canonical form — and a delayed old-chain message
                    // then fails canonical decryption with
                    // decrypt-failed, not no-sender-key, while its
                    // chain is still alive under the raw form. Without
                    // the widened arm that message was lost and counted
                    // as an escalation strike against the healthy new
                    // chain.
                    // HB-549 addendum 15: the gate also opens for
                    // the load-phase/corrupt codes the form-split
                    // premise itself produces. A healthy state
                    // under the other form leaves the canonical
                    // lookup absent ('signal/no-session') or its
                    // record corrupt ('signal/corrupt-session',
                    // group 'signal/corrupt-sender-key-state') —
                    // all three are decided before any state is
                    // touched, so the alternate-form attempt is
                    // as safe as the arms above. Without them the
                    // message the alternate session could open
                    // was lost, or escalated into a reset of the
                    // canonical peer. 'signal/missing-pre-key'
                    // stays out: it names our own key material,
                    // not a form-split peer state.
                    const firstCode = errorCodeOf(firstErr);
                    const rawPeerId = (0, exports.sessionPeerIdFromJid)(sender);
                    // HB-1039 addendum 1: a 1:1 'signal/decrypt-failed'
                    // from a PRE-KEY message no longer opens the
                    // fallback. That verdict includes the canonical
                    // slot's trust refusal — the envelope identity
                    // disagrees with the pinned one — and the
                    // alternate slot, holding no pin, answered it
                    // with a fresh TOFU pin under the alternate form:
                    // the refusal was bypassed and the new identity
                    // planted in a slot whose binding to the peer
                    // was never verified. The state-absent verdicts
                    // (no-session, corrupt-session) still open it —
                    // they are decided before any trust question —
                    // and a RATCHET message keeps the decrypt-failed
                    // arm, because a ratchet decrypt writes no pin:
                    // it can only succeed against a session (and
                    // pin) the alternate slot already holds. The
                    // pre-key attempts below are additionally gated
                    // on the slot already holding a session
                    // (fallbackSlotMayDecrypt), so no fallback path
                    // can mint a pin under an alternate form.
                    const peerFallback = firstCode === 'signal/no-session' ||
                        firstCode === 'signal/corrupt-session' ||
                        (encType === 'msg' && firstCode === 'signal/decrypt-failed');
                    const fallbackApplies = rawPeerId !== senderPeerId &&
                        ((!isGroup && peerFallback) ||
                            (isGroup &&
                                (firstCode === 'signal/no-sender-key' || firstCode === 'signal/decrypt-failed' || firstCode === 'signal/corrupt-sender-key-state')));
                    if (fallbackApplies) {
                        let rawErr;
                        let rawAttempted = false;
                        let recovered;
                        if (isGroup || (await this.fallbackSlotMayDecrypt(rawPeerId, encType))) {
                            rawAttempted = true;
                            try {
                                recovered = isGroup
                                    ? await this.signal.decryptFromGroup(chatId, rawPeerId, encNode.content)
                                    : await this.signal.decryptFromPeer(rawPeerId, encType, encNode.content);
                                senderPeerId = rawPeerId;
                            }
                            catch (err) {
                                rawErr = err;
                            }
                        }
                        if (recovered !== undefined) {
                            plaintext = recovered;
                        }
                        else {
                            // HB-1045: both per-device slots proved
                            // state-absent — a chain established
                            // before the per-device derivation sits
                            // in the legacy bare-name slot, and a
                            // state-absent verdict is decided before
                            // any state is touched (the HB-549
                            // addendum 15 rationale), so consulting
                            // it cannot consume key material twice.
                            // Any other raw-form failure keeps this
                            // branch's established propagation. A raw
                            // slot the pin gate refused (HB-1039
                            // addendum 1) consults the legacy slot
                            // the same way, under the same gate.
                            const legacyPeerId = legacySessionPeerIdOfName((0, exports.peerIdFromJid)(canonicalSenderJid));
                            const legacyApplies = legacyPeerId !== rawPeerId &&
                                legacyPeerId !== senderPeerId &&
                                (!rawAttempted || errorCodeOf(rawErr) === (isGroup ? 'signal/no-sender-key' : 'signal/no-session'));
                            if (!legacyApplies || (!isGroup && !(await this.fallbackSlotMayDecrypt(legacyPeerId, encType)))) {
                                throw rawAttempted ? rawErr : firstErr;
                            }
                            try {
                                plaintext = isGroup
                                    ? await this.signal.decryptFromGroup(chatId, legacyPeerId, encNode.content)
                                    : await this.signal.decryptFromPeer(legacyPeerId, encType, encNode.content);
                                senderPeerId = legacyPeerId;
                            }
                            catch {
                                throw rawAttempted ? rawErr : firstErr;
                            }
                        }
                    }
                    else if (rawPeerId === senderPeerId &&
                        ((isGroup &&
                            (firstCode === 'signal/no-sender-key' || firstCode === 'signal/decrypt-failed' || firstCode === 'signal/corrupt-sender-key-state')) ||
                            (!isGroup && peerFallback))) {
                        // HB-549 addendum 10: the stanza arrived under
                        // the CANONICAL form, so the raw-form fallback
                        // above can never open — but a sender-key
                        // rotation can leave the old chain alive under
                        // the sender's OTHER form in the identity map
                        // (the state split across both forms, the new
                        // chain canonical, the delayed old-chain
                        // message canonical-addressed). Try each
                        // linked alternate form before counting the
                        // failure, mirroring the alternate-form
                        // widening the dedup and retry-receipt lookups
                        // already apply.
                        //
                        // HB-549 addendum 12: the 1:1 arm joins the
                        // group arm — a 1:1 session established under
                        // the non-canonical form before the link was
                        // learned (addendum 6's own premise) is
                        // orphaned the same way when the next message
                        // arrives under the canonical form, and the
                        // canonical failure was counted as a strike
                        // against a session that was never there
                        // while the healthy alternate-form session
                        // could have decrypted the same bytes.
                        let recovered;
                        let recoveredPeerId = senderPeerId;
                        // HB-549 addendum 16: a liveness failure on an
                        // alternate attempt is not "not this form" —
                        // the operation timed out and may still be
                        // running against that form's state, so the
                        // outcome is the timeout, not the canonical
                        // failure it hid behind. Swallowing it into
                        // firstErr counted a strike against a session
                        // whose only proven fault was slowness.
                        let livenessErr;
                        // HB-1045: alternate candidates carry the
                        // sender stanza's device — the identity
                        // map's alternate forms are bare, and a
                        // session established under the alternate
                        // form sits in that form's slot for THIS
                        // device. The legacy bare-name slot
                        // closes the list: a chain established
                        // before the per-device derivation sits
                        // there, and every code that opens this
                        // branch is decided before state is
                        // touched on the canonical slot, so the
                        // extra attempt cannot consume key
                        // material twice.
                        const senderDevice = deviceIndexOf(sender);
                        const alternateCandidates = new Set();
                        for (const form of this.alternateFormsOf(sender)) {
                            alternateCandidates.add(sessionPeerIdOfName((0, exports.peerIdFromJid)(form), senderDevice));
                        }
                        alternateCandidates.add(legacySessionPeerIdOfName((0, exports.peerIdFromJid)(canonicalSenderJid)));
                        alternateCandidates.delete(senderPeerId);
                        for (const alternatePeerId of alternateCandidates) {
                            // HB-1039 addendum 1: a pre-key attempt in
                            // a slot holding no session would TOFU-pin
                            // the envelope identity under this
                            // alternate form — skip the slot instead;
                            // the canonical failure stands.
                            if (!isGroup && !(await this.fallbackSlotMayDecrypt(alternatePeerId, encType))) {
                                continue;
                            }
                            try {
                                recovered = isGroup
                                    ? await this.signal.decryptFromGroup(chatId, alternatePeerId, encNode.content)
                                    : await this.signal.decryptFromPeer(alternatePeerId, encType, encNode.content);
                                recoveredPeerId = alternatePeerId;
                                break;
                            }
                            catch (alternateErr) {
                                if (livenessErr === undefined && DECRYPT_LIVENESS_CODES.has(errorCodeOf(alternateErr))) {
                                    livenessErr = alternateErr;
                                }
                                // Not this form either: try the next one.
                            }
                        }
                        if (recovered === undefined) {
                            throw livenessErr ?? firstErr;
                        }
                        plaintext = recovered;
                        senderPeerId = recoveredPeerId;
                    }
                    else {
                        throw firstErr;
                    }
                }
            }
            catch (err) {
                // An own-device echo that does not decrypt is the
                // normal multi-device case, not a peer failure
                // (HB-684): no counter strike, no escalation, no
                // reset of our own session, no retry receipt to
                // ourselves — the stanza is simply not ours to open.
                if (fromSelf) {
                    return;
                }
                // A pre-decrypt validation failure (HB-609 addendum 3)
                // is not a session failure: the engine rejected the
                // stanza before touching session state, so counting
                // it would reset a healthy session over malformed
                // input and draw a retry receipt for it.
                const code = errorCodeOf(err);
                if (PRE_DECRYPT_VALIDATION_CODES.has(code)) {
                    // A REPLAYED redelivery of a message that was never
                    // committed because its commit threw (HB-609
                    // addendum 43) or its decrypt timed out (addendum
                    // 42): the validation branch used to return before
                    // the never-committed record was ever consulted, so
                    // the record existed but the peer never got the
                    // recovery signal — the message was lost silently
                    // although a fresh re-encryption commits fine
                    // (proven by the addendum 43 probe). Consult the
                    // record HERE: a commit-failed or timed-out record
                    // draws the bundled retry receipt, exactly like a
                    // load-phase failure (no strike, no reset); a
                    // parse-failed-only record still draws none.
                    // HB-609 addendum 60: broadcast joins the peer
                    // recovery path. A broadcast stanza decrypts
                    // under the poster's peer ratchet (decryptFromPeer
                    // above), not under sender-key state, so the
                    // group rationale for excluding it — resetPeer
                    // preserves group sender-key state — never
                    // applied: a broadcast chat holds no sender-key
                    // state to preserve, and excluding it left a
                    // poster whose session died with no bundled
                    // retry receipt, the only path that builds a
                    // new session.
                    if (code === 'signal/replayed-message' &&
                        (0, identity_js_1.classifyAddress)(chatId) !== 'group' &&
                        this.uncommittedRecoverableHas(chatId, sender, canonicalSenderJid, id)) {
                        this.noteValidationFailure(chatId, id, code);
                        await this.sendLoadPhaseRecoveryReceipt(chatId, id, canonicalSenderJid, senderPeerId);
                        return;
                    }
                    // HB-609 addendum 79: a MAC failure takes
                    // the persistence accounting instead of
                    // the plain validation surface — below
                    // the threshold it behaves exactly like
                    // one, at the threshold it escalates and
                    // recovers like a strike crossing.
                    if (isMacValidationFailure(err)) {
                        await this.noteMacValidationFailure(chatId, id, canonicalSenderJid, senderPeerId, code);
                        return;
                    }
                    this.noteValidationFailure(chatId, id, code);
                    // HB-540 addendum 1: a watchdog-proceed stanza
                    // whose absent state is order-dependent (the
                    // distribution ahead of it has not landed)
                    // declines the ack — completing normally
                    // acked the ciphertext away uncommitted.
                    if (orderInverted && DECRYPT_ORDER_DEPENDENT_CODES.has(code)) {
                        return client_js_1.ACK_DECLINED;
                    }
                    return;
                }
                // A decrypt LIVENESS failure (HB-609 addendum 5): the
                // operation timed out — the peer session may be
                // perfectly healthy and the background operation may
                // still settle — so it is surfaced like a validation
                // failure and never counted towards escalation.
                if (DECRYPT_LIVENESS_CODES.has(code)) {
                    // Facet 2: the timed-out operation keeps running
                    // in the background and may consume the message's
                    // ratchet key, so the redelivery this uncommitted
                    // message provokes must be recognisable at the
                    // decrypt site below — record the id exactly like
                    // a parse failure (addendum 4) before surfacing.
                    this.timedOutSet(this.uncommittedRecordKeyOf(chatId, canonicalSenderJid, id));
                    this.noteValidationFailure(chatId, id, code);
                    // HB-609 addendum 67: decline the core ack.
                    // Completing normally acked the stanza while
                    // the background operation went on to
                    // consume the key — the redelivery the
                    // timed-out record exists for never
                    // happened, and the plaintext was lost.
                    return client_js_1.ACK_DECLINED;
                }
                // A LOAD-PHASE failure (HB-609 addenda 27, 29, 33):
                // no session state was touched and the stored
                // session (if any) is not the problem, so there is
                // no strike and no reset — but the peer's only
                // recovery is a bundled retry receipt, so one is
                // sent for this message, without an escalation.
                // HB-609 addendum 60: the load-phase recovery
                // receipt answers a broadcast poster exactly as
                // a 1:1 peer — the session that is missing is
                // the poster's peer session either way.
                if (DECRYPT_LOAD_PHASE_RECEIPT_CODES.has(code) && (0, identity_js_1.classifyAddress)(chatId) !== 'group') {
                    this.noteValidationFailure(chatId, id, code);
                    await this.sendLoadPhaseRecoveryReceipt(chatId, id, canonicalSenderJid, senderPeerId);
                    // HB-540 addendum 1: the 1:1 kin of the group
                    // case — a watchdog-proceed stanza whose
                    // session-establishing predecessor is still
                    // in flight declines the ack as well; the
                    // redelivery decrypts once it lands (the
                    // receipt above covers the peer whose
                    // session is genuinely gone).
                    if (orderInverted && DECRYPT_ORDER_DEPENDENT_CODES.has(code)) {
                        return client_js_1.ACK_DECLINED;
                    }
                    return;
                }
                // A redelivery of a message that already failed
                // PARSING (HB-609 addendum 4) or whose COMMIT threw
                // (HB-700): its first delivery was never committed
                // and drew no receipt, so this decrypt failure is
                // the consumed ratchet key of a known-uncommitted
                // message, not a session failure — surface it, but
                // never count it towards escalation. The record is
                // consulted under every linked address form (HB-609
                // addendum 26): a LID<->PN link learned between the
                // first delivery and this redelivery changes the
                // canonical form, and a single-form lookup would
                // miss the record and strike a healthy session.
                if (this.uncommittedFailedHas(chatId, sender, canonicalSenderJid, id)) {
                    this.noteValidationFailure(chatId, id, code);
                    return;
                }
                await this.noteDecryptFailure(chatId, id, canonicalSenderJid, senderPeerId, code);
                return;
            }
            // Disposal may have landed while the decrypt was in
            // flight (HB-698 addendum 7): a dead service must not
            // finish the pipeline — no commit, no receipt, no
            // upsert, no hook — exactly as the send path stops at
            // its post-encrypt check. The stanza was never
            // receipted, so the server redelivers it to the next
            // run of the service.
            if (this.disposed) {
                // The discarded stanza still leaves its
                // never-committed record (HB-698 addendum 14):
                // the decrypt WON and consumed the key material,
                // so the redelivery the server now owes us will
                // fail decryption — without the record it was
                // counted as a session failure and the third
                // redelivery reset the healthy session, exactly
                // what the parse/commit-failure records exist to
                // prevent for their own discard paths.
                this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                return;
            }
            // A successful decrypt breaks the consecutive-failure run
            // for this (chat, peer) channel (O-1470-A, HB-630). The
            // run is broken HERE, at the decrypt: what follows is
            // content parsing, whose failures are a different class
            // (HB-609 addendum 2, below).
            // HB-630 addendum 2: the success breaks the run
            // under every linked form, not only the form
            // canonical at this stanza's arrival.
            for (const key of this.failureKeysFor(chatId, canonicalSenderJid, this.canonicalSessionPeerId(sender))) {
                this.deleteDecryptFailureCount(key);
                // HB-609 addendum 79: the success breaks the
                // MAC-persistence run on the same channel —
                // transit corruption interleaved with
                // successes is not a diverged chain.
                this.deleteMacFailureCount(key);
            }
            // HB-609 addendum 69: the message decrypted, so its
            // retry-stamp series is over — a later receipt for
            // this id (a re-encryption the peer asks about
            // again) starts from 1 like a new message.
            // HB-609 addendum 72: the series ends under EVERY
            // slot key it may sit under — a decrypt that
            // succeeded through an alternate slot had
            // overwritten senderPeerId with the recovering
            // slot, so deleting only that key left the
            // canonical slot's stamp standing, and a later
            // recovery receipt resumed the dead series
            // instead of starting at 1.
            for (const peerId of this.retryStampPeerIdsFor(sender, canonicalSenderJid, senderPeerId)) {
                this.retryReceiptStamps.delete(JSON.stringify([peerId, id]));
            }
            try {
                parsed = (0, message_proto_js_1.parseMessageProto)(plaintext);
            }
            catch (err) {
                this.noteParseFailure(chatId, id, canonicalSenderJid, errorCodeOf(err));
                return;
            }
        }
        // Identity normalisation (Bagian 3 step 2): when the stanza carries
        // both address forms of the sender, link them so later dedup and
        // addressing see one canonical peer.
        //
        // The stanza's claim is UNVERIFIED, so it goes through
        // linkAltClaim, never link (HB-649 / SCAN-I1): a crafted
        // participant_alt must not displace a mapping that is already
        // established for either side — the verified link() path is
        // reserved for trusted sources. A refused claim (false) is
        // also not announced: the 'lid-mapping.update' event tells
        // the host a mapping is in effect, and for a refused claim
        // none is.
        const alternate = this.pinnedAttr(node, 'participant_alt');
        if (alternate !== undefined) {
            try {
                // HB-729 addendum 8: only a literal true accepts
                // the claim — a truthy non-boolean answer (the
                // string 'false' above all) announced a mapping
                // the identity map never accepted.
                if ((0, identity_js_1.classifyAddress)(sender) === 'user-pn' && (0, identity_js_1.classifyAddress)(alternate) === 'user-lid') {
                    if (this.portIdentity.linkAltClaim(sender, alternate) === true) {
                        this.emitService('lid-mapping.update', { mappings: [{ lid: alternate, pn: sender }] });
                    }
                }
                else if ((0, identity_js_1.classifyAddress)(sender) === 'user-lid' && (0, identity_js_1.classifyAddress)(alternate) === 'user-pn') {
                    if (this.portIdentity.linkAltClaim(alternate, sender) === true) {
                        this.emitService('lid-mapping.update', { mappings: [{ lid: sender, pn: alternate }] });
                    }
                }
            }
            catch {
                // A malformed pairing hint never blocks the message itself.
            }
        }
        const canonicalSender = this.canonicalJid(sender);
        // Dedup is checked under every address form of the sender the
        // identity map NOW links (MS-002 / HB-549 facet): a first
        // delivery that arrived before the PN/LID link was known was
        // recorded under the raw form, so checking only the canonical
        // key would let a cross-form redelivery process twice.
        const dedupKeys = this.dedupKeysFor(commitChatId, sender, canonicalSender, id);
        if (dedupKeys.some((key) => this.dedupHas(key))) {
            // HB-698 addendum 33: discharge an owed announce
            // before the receipt-only swallow.
            const owedDischarged = await this.dischargeAnnounceOwed(dedupKeys, botNode, chatId);
            // HB-1038: a pending bot payload retries here too.
            const botRetry = await this.retryPendingBotMsmsg(botNode, chatId, commitChatId, id, sender, fromSelf, isGroup || isBroadcast, dedupKeys);
            if (botRetry === 'pending') {
                // HB-1035 addendum 25: still unopened —
                // decline the ack for the next redelivery.
                return client_js_1.ACK_DECLINED;
            }
            if (botRetry === 'landed') {
                return;
            }
            // Already committed once: no reprocessing. But a committed
            // message whose receipt failed to leave is owed that
            // receipt (HB-561): the redelivery that dedup just caught
            // is the retry opportunity, so re-send the receipt before
            // returning instead of acknowledging nothing, forever.
            // Own-device echoes are exempt (HB-684): no receipt is
            // ever owed for our own message.
            if (!owedDischarged && !fromSelf && !dedupKeys.some((key) => this.receipted.has(key))) {
                this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
            }
            // HB-1035 addendum 14 (facet 1): the hist_sync
            // receipt retries on the same redelivery when its
            // first send never landed (the helper self-gates
            // on its confirmed marks). Own-device history is
            // included — hist_sync is not HB-684-exempt.
            if (!owedDischarged && 'historySyncNotification' in parsed.content) {
                this.sendHistSyncReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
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
        // HB-736 addendum 1: that claim was wrong for decrypted
        // GROUP/BROADCAST plaintext — a distribution carried
        // inside a group message was processed for the group
        // named in its body, letting any member plant or
        // overwrite sender-key chains in another group. The
        // branch is gated to 1:1 stanzas; a group-carried
        // distribution commits as ordinary content only.
        if (!isGroup && !isBroadcast && 'senderKeyDistribution' in parsed.content) {
            const distribution = parsed.content
                .senderKeyDistribution;
            try {
                // The group is named inside the distribution itself: the
                // stanza arrived as a 1:1 message, so `chatId` here is
                // the sender's chat, not the group.
                await this.signal.processGroupDistribution(distribution.groupId, senderPeerId, distribution.distribution);
            }
            catch (err) {
                // The distribution decrypted but was never committed
                // (HB-736): it draws no receipt, so the server
                // redelivers it — and that redelivery fails
                // DECRYPTION, the 1:1 key material being consumed.
                // Recording the id like a commit failure (HB-700)
                // makes the decrypt site recognise the redelivery
                // and never count it towards escalation; without the
                // record the third redelivery reset the sender's
                // healthy 1:1 session over a group-state problem.
                this.commitFailedSet(this.uncommittedRecordKeyOf(chatId, canonicalSenderJid, id));
                if (!this.disposed && handlerGeneration === this.generation) {
                    this.busEmit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(err) });
                }
                // HB-1035 addendum 25: the comment above
                // assumed the missing receipt provokes the
                // redelivery — under the core ack contract
                // only a declined ack does. Decline it, or
                // the distribution (and every group message
                // behind its sender key) is lost to a
                // transient provider failure.
                return client_js_1.ACK_DECLINED;
            }
            // Disposal during the distribution await (HB-698
            // addendum 15): the post-decrypt check cannot see it, and
            // a dead service must not finish the pipeline — no
            // commit, no receipt, no upsert. The stanza leaves its
            // never-committed record (addendum 14 pattern), because
            // the decrypt consumed the key material and the
            // redelivery will fail decryption.
            if (this.disposed || handlerGeneration !== this.generation) {
                this.commitFailedSet(this.uncommittedRecordKeyOf(chatId, canonicalSenderJid, id));
                return;
            }
        }
        // History-sync notifications (Batch J) are not chat messages:
        // when the host wired a history processor, the notification is
        // routed to it here — after dedup, before the commit — and the
        // stanza leaves the pipeline without a store record, exactly
        // like the distribution branch above consumes its stanza's
        // purpose before the commit point. The stanza is not
        // committed as a chat message either way (committing a
        // notification as one is the outcome this routing exists to
        // prevent); what the branch records instead is in the
        // HB-609 addendum 44 note below. Without a wired processor
        // nothing here runs and the receive path is unchanged.
        // HB-1035 addendum 14 (facet 2): an app-state key share
        // is core plumbing, not a chat message — the keys go to
        // the core key store through the port BEFORE the marker
        // commit, so a failed store write leaves the message
        // uncommitted and the redelivery re-offers the keys
        // (the merge is idempotent). A port without the slot
        // keeps the ordinary commit below (facade surfaces
        // without the core intake stay compatible).
        if (this.portNoteAppStateSyncKeyShare !== undefined && 'appStateSyncKeyShare' in parsed.content) {
            const share = parsed.content.appStateSyncKeyShare;
            try {
                await this.portNoteAppStateSyncKeyShare(share.keys);
            }
            catch (err) {
                this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                if (!this.disposed && handlerGeneration === this.generation) {
                    this.busEmit('messages.commit-failed', {
                        chatId: commitChatId,
                        id,
                        code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                    });
                }
                // HB-1035 addendum 25: the keys never
                // landed — decline the ack so the
                // redelivery re-offers them (the merge is
                // idempotent); an acked stanza is never
                // redelivered.
                return client_js_1.ACK_DECLINED;
            }
            if (this.disposed || handlerGeneration !== this.generation) {
                // The keys are already persisted; the marker
                // commit belongs to the redelivery this
                // generation will never see.
                this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                return;
            }
            try {
                await this.storeUpsert(commitChatId, {
                    id,
                    chatId: commitChatId,
                    from: sender,
                    fromMe: fromSelf,
                    content: parsed.content,
                    timestamp: this.stanzaTimestampMs(node),
                    appStateSyncKeyShare: true,
                    ...this.stanzaUsernames(node, isGroup || isBroadcast, fromSelf)
                });
            }
            catch (err) {
                this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                if (!this.disposed && handlerGeneration === this.generation) {
                    this.busEmit('messages.commit-failed', {
                        chatId: commitChatId,
                        id,
                        code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                    });
                }
                // HB-1035 addendum 25: the marker commit
                // failed after the keys landed — decline
                // the ack; the redelivery re-offers the
                // share and the marker together.
                return client_js_1.ACK_DECLINED;
            }
            for (const key of dedupKeys) {
                this.dedupSet(key);
            }
            if (!this.disposed && !fromSelf) {
                this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
            }
            return;
        }
        if (this.historyHandleNotification !== undefined && 'historySyncNotification' in parsed.content) {
            const notification = parsed.content
                .historySyncNotification;
            // The processor's verdict is honoured (HB-609 addendum
            // 44): this branch used to swallow the stanza whole —
            // no dedup, no receipt, no never-committed record — so
            // the redelivery failed decryption on the consumed key
            // and struck the failure counter until a healthy
            // session was reset. A handled notification records
            // dedup, exactly like a commit; a refused or failed one
            // records the never-committed id, exactly like a commit
            // failure, so its redelivery is recognised instead of
            // counted.
            let handled = false;
            try {
                // HB-729 addendum 8: only a literal true is a
                // handled verdict — a truthy non-boolean answer
                // recorded dedup and drew a delivery receipt
                // for a notification the processor refused.
                handled = (await (0, thenable_js_1.adoptThenable)(this.historyHandleNotification({ notification, fromMe: fromSelf }))) === true;
            }
            catch (err) {
                this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                if (!this.disposed && handlerGeneration === this.generation) {
                    this.busEmit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(err) });
                }
                // HB-1035 addendum 25: the chunk was
                // neither processed nor committed —
                // decline the ack so the redelivery
                // retries the download/process instead of
                // the ack retiring the chunk for good.
                return client_js_1.ACK_DECLINED;
            }
            if (handled) {
                // HB-609 addendum 47: a handled notification used to
                // record only in-memory dedup — no receipt left, so
                // the server redelivered it, and after a restart the
                // redelivery failed decryption on the consumed key
                // and struck the failure counter over a notification
                // that was already handled. The durable marker is
                // the commit point (the botMsmsg pattern): dedup is
                // recorded only after it lands, and the receipt
                // leaves immediately after, so a handled stanza is
                // acknowledged exactly like a committed message and
                // its post-restart redelivery is recognised by the
                // pre-decrypt durable check instead of failing.
                try {
                    await this.storeUpsert(commitChatId, {
                        id,
                        chatId: commitChatId,
                        from: sender,
                        fromMe: fromSelf,
                        content: parsed.content,
                        timestamp: this.stanzaTimestampMs(node),
                        historySync: true,
                        ...this.stanzaUsernames(node, isGroup || isBroadcast, fromSelf)
                    });
                }
                catch (err) {
                    this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                    if (!this.disposed) {
                        this.busEmit('messages.commit-failed', {
                            chatId: commitChatId,
                            id,
                            code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                        });
                    }
                    // HB-1035 addendum 25: the handled
                    // chunk's marker never landed — decline
                    // the ack; without the marker a restart
                    // would meet the redelivery as a decrypt
                    // failure on the consumed key.
                    return client_js_1.ACK_DECLINED;
                }
                for (const key of dedupKeys) {
                    this.dedupSet(key);
                }
                if (!this.disposed && !fromSelf) {
                    this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
                }
                // HB-1035 addendum 14 (facet 1): the committed
                // history chunk also draws its hist_sync receipt
                // and the core resync trigger.
                if (!this.disposed) {
                    this.sendHistSyncReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
                    this.noteHistoryCommitted(dedupKeys);
                }
            }
            else {
                this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                // HB-1035 addendum 25: a refused chunk is
                // uncommitted for a reason the redelivery
                // can outlive (a gate that refused on
                // transient state, a processor not yet
                // ready) — decline the ack so the server
                // offers it again instead of the ack
                // retiring it unprocessed.
                return client_js_1.ACK_DECLINED;
            }
            return;
        }
        const stored = {
            id,
            chatId: commitChatId,
            from: sender,
            // An own-device echo is our own message (HB-684); every
            // other committed stanza is a peer's.
            fromMe: fromSelf,
            content: parsed.content,
            timestamp: this.stanzaTimestampMs(node),
            // The envelope is part of the message: a retry receipt
            // answers from this record, and the re-send must rebuild
            // the same view-once wrapper / secret / label the peer
            // originally sent (HB-533 addendum). The secret is copied
            // — parsed bytes alias the decrypted buffer.
            ...(parsed.messageSecret !== undefined ? { messageSecret: new Uint8Array(parsed.messageSecret) } : {}),
            ...(parsed.viewOnce !== undefined ? { viewOnce: parsed.viewOnce } : {}),
            ...(parsed.aiLabel !== undefined ? { aiLabel: parsed.aiLabel } : {}),
            ...(parsed.ephemeral !== undefined ? { ephemeral: parsed.ephemeral } : {}),
            ...(parsed.secureMetaServiceLabel ? { secureMetaServiceLabel: true } : {}),
            ...this.stanzaUsernames(node, isGroup || isBroadcast, fromSelf)
        };
        // HB-1038 addendum 1: this commit overwrites the
        // chat+id store slot. When the record it replaces is
        // another sender's with a bot payload still pending,
        // that pending payload survives in the sender-
        // namespaced map — the overwrite must not be what
        // receipts it away. Best-effort like the flag itself:
        // a store read that throws degrades to no preservation
        // (the HB-703 precedent), never a failed commit.
        if (botNode !== undefined && this.botMessageSecret !== undefined) {
            try {
                const replaced = await this.storeGetInbound(commitChatId, id);
                if (replaced !== undefined &&
                    replaced.botMsmsgPending === true &&
                    typeof replaced.from === 'string' &&
                    replaced.from.length > 0 &&
                    !this.storedSenderMatches(replaced.from, sender, canonicalSender)) {
                    this.botPendingSenders.set(this.botPendingKeyOf(commitChatId, this.canonicalJid(replaced.from), id), true);
                }
            }
            catch {
                // The commit below stands on its own.
            }
            if (this.disposed || handlerGeneration !== this.generation) {
                // The decrypt already consumed the key
                // material (HB-698 addendum 14): leave the
                // never-committed record so the redelivery
                // is recognised instead of counted.
                this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
                return;
            }
        }
        try {
            await this.storeUpsert(commitChatId, stored);
        }
        catch (err) {
            // A store that throws on commit (HB-700): the message was
            // decrypted but is NOT committed, so it gets no receipt
            // and no dedup record — and the failure is observable on
            // its own event instead of being swallowed by the receive
            // queue's catch-all, where the redelivery it provoked
            // used to decrypt-fail (the key material was consumed)
            // and chain into a reset of the healthy session. It is
            // NOT counted as a decrypt failure either: decryption
            // succeeded; the store failed. The id is recorded (like
            // a parse failure, HB-609 addendum 4) so the redelivery's
            // decrypt failure is recognised at the decrypt site and
            // never counted towards escalation either.
            this.commitFailedSet(this.uncommittedRecordKeyOf(commitChatId, canonicalSenderJid, id));
            // HB-698 addendum 24: the never-committed record above
            // still stands for the redelivery, but a service disposed
            // during the commit await announces nothing.
            if (!this.disposed) {
                this.busEmit('messages.commit-failed', {
                    chatId: commitChatId,
                    id,
                    code: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'messages/commit-failed') : 'messages/commit-failed'
                });
            }
            // HB-1035 addendum 25: the record above exists
            // for a redelivery this return used to make
            // impossible — completing normally acked the
            // stanza, and an acked stanza is never
            // redelivered, so the recovery receipt the
            // record arms (HB-609 addendum 43) never
            // fired and a transient store failure lost
            // the decrypted message for good. Decline
            // the ack; the redelivery meets the record
            // and the peer re-encrypts.
            return client_js_1.ACK_DECLINED;
        }
        // Mirror the commit under the chat's device-stripped form
        // (HB-737 addendum 5, the receive-side half of the send
        // path's mirror): a stanza that arrived from a device form
        // commits under that spelling, and the bare form is the
        // one spelling every later lookup — the duplicate-id
        // guard's inbound-collision check, the restart-durable
        // dedup consult above — can compute. Best-effort like the
        // send path's.
        // HB-1038 addendum 3: the mirror restamps chatId with the
        // bare form, exactly as the send path's mirror does —
        // filing the device-form record verbatim under the bare
        // chat broke the store's record-to-chat binding, the
        // in-tree store refused the write, and the swallowed
        // refusal left every bare-form lookup blind to the
        // commit.
        const bareCommitChat = deviceStrippedJid(commitChatId);
        // HB-698 addendum 19: disposal during the primary commit
        // await must not let the mirror write land from a dead
        // service; the primary commit stands on its own.
        if (bareCommitChat !== undefined && !this.disposed) {
            try {
                await this.storeUpsert(bareCommitChat, { ...stored, chatId: bareCommitChat });
            }
            catch {
                // The primary commit stands.
            }
        }
        for (const key of dedupKeys) {
            this.dedupSet(key);
        }
        if (this.disposed) {
            // Committed, but disposal landed during the commit
            // await: no receipt or announce from a dead service.
            // The durable record plus dedup make the redelivery
            // recognisable, and its receipt is still owed then.
            // The generation is NOT tested here (HB-698 addendum
            // 4): after a dispose+restart the service is alive,
            // the decrypt already consumed the key material, and
            // the dedup record would swallow the redelivery
            // without ever announcing — suppressing the receipt
            // and upsert would lose the message silently.
            // HB-698 addendum 33: disposal still in force at
            // this check (restart not yet landed) used to lose
            // the announce for good — the redelivery dedup
            // caught only receipted. Record the announce as
            // owed; the redelivery discharges it.
            this.recordAnnounceOwed({
                kind: 'signal',
                stage: 'full',
                keys: dedupKeys,
                stored,
                parsed,
                sender,
                canonicalSender,
                groupOrBroadcast: isGroup || isBroadcast,
                fromSelf,
                botAttempted: false
            });
            return;
        }
        // A bot msmsg payload riding beside the ciphertext (HB-580)
        // is decrypted only now — after dedup and commit — so a
        // redelivery that dedup catches never announces the
        // payload a second time, and the announcement never
        // precedes the commit (Bagian 3 step 6).
        // HB-1038: the receipt waits for the bot outcome. It
        // used to leave before the payload was attempted, so a
        // transiently absent or rotated secret lost the payload
        // permanently — dedup swallowed the redelivery and the
        // secret was never asked again. Now a failed bot
        // outcome records botMsmsgPending on the committed
        // record and withholds the receipt; the redelivery the
        // missing receipt provokes retries the payload (see
        // retryPendingBotMsmsg) and only then is receipted.
        let botOutcome;
        let botPending = false;
        if (botNode !== undefined && botNode.content instanceof Uint8Array) {
            botOutcome = await this.decryptBotMsmsg(botNode, chatId, id, sender);
            // HB-698 addendum 17: disposal during the secret
            // resolution stops the announce and everything after
            // it (reaction/delete/edit/hook) from a dead service.
            // HB-698 addendum 33: the announce is owed to the
            // redelivery, with the bot outcome already known.
            if (this.disposed) {
                this.recordAnnounceOwed({
                    kind: 'signal',
                    stage: 'full',
                    keys: dedupKeys,
                    stored,
                    parsed,
                    sender,
                    canonicalSender,
                    groupOrBroadcast: isGroup || isBroadcast,
                    fromSelf,
                    botAttempted: true,
                    botOutcome
                });
                return;
            }
            botPending = this.botMessageSecret !== undefined && (botOutcome === undefined || botOutcome === 'failed');
            if (botPending) {
                // HB-1038 addendum 1: record the pending
                // payload under this sender's own key too —
                // the durable flag below rides a chat+id slot
                // another participant's same-id message can
                // overwrite.
                this.botPendingSenders.set(this.botPendingKeyOf(commitChatId, canonicalSender, id), true);
                try {
                    await this.storeUpsert(commitChatId, { ...stored, botMsmsgPending: true });
                    // HB-1038 addendum 3: the flag rides the
                    // bare-form mirror slot too — a redelivery
                    // in bare form consults that slot, and a
                    // flag standing only in the device-form
                    // slot left it to receipt the stanza and
                    // lose the payload.
                    if (bareCommitChat !== undefined) {
                        await this.storeUpsert(bareCommitChat, { ...stored, chatId: bareCommitChat, botMsmsgPending: true });
                    }
                }
                catch {
                    // The flag is best-effort durability; the
                    // withheld receipt below still provokes the
                    // redelivery this process can retry from.
                }
                if (this.disposed) {
                    // HB-698 addendum 33: owe the announce;
                    // the pending bot payload stays with
                    // retryPendingBotMsmsg on redelivery.
                    this.recordAnnounceOwed({
                        kind: 'signal',
                        stage: 'full',
                        keys: dedupKeys,
                        stored,
                        parsed,
                        sender,
                        canonicalSender,
                        groupOrBroadcast: isGroup || isBroadcast,
                        fromSelf,
                        botAttempted: true,
                        botOutcome
                    });
                    return;
                }
            }
        }
        // Receipt strictly after commit (Bagian 3 step 5). Success is
        // recorded against the dedup keys (HB-561): a failure leaves
        // them unmarked, so a redelivery re-sends the receipt from
        // the dedup branch above. Own-device echoes get no receipt
        // (HB-684). A bot-pending stanza gets none either until
        // its payload lands (HB-1038).
        if (!fromSelf && !botPending) {
            this.sendReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
        }
        // HB-1035 addendum 14 (facet 1): a history-sync message
        // committed on the ordinary path (no host history
        // processor wired, or the processor-less route) draws
        // the same hist_sync receipt + resync trigger as the
        // handled branch — the receipt is core behaviour, not
        // processor wiring. A bot-pending history stanza waits
        // for its payload exactly like its delivery receipt.
        if ('historySyncNotification' in parsed.content && !botPending && !this.disposed) {
            this.sendHistSyncReceipt(commitChatId, id, sender, isGroup || isBroadcast, dedupKeys);
            this.noteHistoryCommitted(dedupKeys);
        }
        this.markAnnounced(dedupKeys);
        this.busEmit('messages.upsert', { message: stored });
        this.announceInteropMessages([stored]);
        // HB-684 addendum 4: the echo guard the bot-only branch
        // carries applies here too — an own-device echo's bot
        // payload is our own, never a peer meta-ai message, and
        // the announce names the commit chat (the recipient),
        // not the raw `from` form that named our own JID.
        if (!fromSelf && botOutcome !== undefined && botOutcome !== 'failed') {
            this.announceBotMsmsg(botOutcome, commitChatId, id, sender);
        }
        // A member-label change (HB-1052, protocol type 30)
        // surfaces on its dedicated event after the commit, like
        // the reaction/delete family below: the participant is
        // the authenticated stanza sender — the label names its
        // own author, never a third party the payload could
        // claim. Only a group stanza carries a member label.
        if (isGroup && 'memberLabel' in parsed.content) {
            const memberLabel = parsed.content.memberLabel;
            this.emitService('group.member-tag.update', {
                id: commitChatId,
                participant: sender,
                label: memberLabel.label,
                ...(memberLabel.labelTimestamp !== undefined ? { labelTimestamp: memberLabel.labelTimestamp } : {}),
                ...(memberLabel.showAdminBadge !== undefined ? { showAdminBadge: memberLabel.showAdminBadge } : {})
            });
        }
        // Reaction and delete-for-everyone arrive as ordinary protocol
        // messages whose parsed content carries the target key; surface
        // them on their dedicated events as well, after the commit.
        // HB-1034 addendum 1: the key is bound to this stanza
        // before either event leaves — the raw payload key was
        // emitted unchecked, so a group member could delete
        // another member's message, name a target in another
        // chat, or delete our own message as a peer.
        if ('reaction' in parsed.content) {
            const reaction = parsed.content.reaction;
            if (this.reactionKeyBound(reaction.key, commitChatId, sender, canonicalSender, isGroup || isBroadcast)) {
                this.emitService('messages.reaction', { reactions: [{ key: reaction.key, text: reaction.text }] });
            }
        }
        if ('delete' in parsed.content) {
            const deletion = parsed.content.delete;
            if (this.deleteKeyBound(deletion.key, commitChatId, sender, canonicalSender, isGroup || isBroadcast, fromSelf)) {
                this.emitService('messages.delete', { keys: [deletion.key] });
            }
        }
        await this.processEncryptedEdit(parsed, stored, sender);
        // HB-698 add. 22: disposal during the edit resolution
        // stops the content hook from firing out of a dead
        // service, like the bot-msmsg branch above (add. 17).
        // HB-698 addendum 33: the upsert already left, so
        // only the content hook is owed to the redelivery.
        if (this.disposed) {
            this.recordAnnounceOwed({
                kind: 'signal',
                stage: 'content',
                keys: dedupKeys,
                stored,
                parsed,
                sender,
                canonicalSender,
                groupOrBroadcast: isGroup || isBroadcast,
                fromSelf,
                botAttempted: true,
                botOutcome
            });
            return;
        }
        this.invokeOnContent({ message: stored, parsed });
        // HB-1035 addendum 25: the signal half committed and
        // announced, but the bot payload is still pending —
        // its receipt is withheld for the redelivery that
        // retries the payload (HB-1038), and only a declined
        // ack makes the server send that redelivery. The
        // bot-only branch already declines for its failed
        // payload (HB-1038 addendum 4); the signal+bot arm
        // completed normally and was acked away.
        if (botPending) {
            return client_js_1.ACK_DECLINED;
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
        if (this.pinnedAttr(node, 'type') !== 'view_once_unavailable_fanout') {
            return;
        }
        const chatId = this.pinnedAttr(node, 'from') ?? '';
        const id = this.pinnedAttr(node, 'id') ?? '';
        // HB-982 addendum 53: overlong identifiers name no notice
        // either (the receive guard's cap).
        if (chatId.length > MAX_CLEAN_ATTR_LENGTH || id.length > MAX_CLEAN_ATTR_LENGTH || chatId.trim().length === 0 || id.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatId) || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(id)) {
            return;
        }
        // HB-723 addendum 2: the notice names a chat a
        // view-once message lives in — a foreign-domain or
        // channel sender, or a participant that is not a
        // user address, used to emit verbatim and draw a
        // retry receipt to the ghost address. The chat must
        // be a known digit chat domain (never a channel:
        // channel posts are not view-once chat messages),
        // and a stated participant must be a digit user
        // address; anything else is not a notice this
        // surface reports or answers.
        if (!isDigitChatAddress(chatId) || (0, identity_js_1.classifyAddress)(chatId) === 'newsletter') {
            return;
        }
        // HB-723 addendum 9: the event key and the retry
        // receipt carry the canonical spelling (mirroring
        // emitReceiptUpdate, HB-795 addendum 34) — a
        // device-form `from` named a ghost chat no canonical
        // host lookup could match, and addressed the retry
        // ask to one device instead of the chat.
        const canonicalChatId = canonicalReceiptAddress(chatId);
        const participant = this.pinnedAttr(node, 'participant');
        const key = { chatId: canonicalChatId, id };
        // HB-723 addendum 6: a stated participant that fails
        // the shape gate used to read as absent — the notice
        // emitted and the retry receipt left without the
        // member attribution the stanza claimed. Shape and
        // domain are one gate now: a stated participant
        // that is not a clean digit user address refuses
        // the notice, exactly like the non-user domain did.
        if (participant !== undefined) {
            const cleanParticipant = this.pinnedCleanAttr(node, 'participant');
            if (cleanParticipant === undefined || !isDigitUserAddress(cleanParticipant)) {
                return;
            }
            key.participant = canonicalReceiptAddress(cleanParticipant);
        }
        const payload = { key };
        const tRaw = this.pinnedAttr(node, 't');
        const rawTimestamp = tRaw !== undefined ? Number(tRaw) : Number.NaN;
        if (Number.isFinite(rawTimestamp) && rawTimestamp > 0 && rawTimestamp <= MAX_WIRE_TIMESTAMP_SECONDS) {
            payload.timestamp = Math.trunc(rawTimestamp);
        }
        const pushName = this.pinnedAttr(node, 'pushName');
        // HB-1018 addendum 27: pushName rode uncapped; a display
        // name past the cap, or carrying control characters, is
        // dropped like the username fields.
        if (pushName !== undefined && pushName.length > 0 && pushName.length <= 256 && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(pushName)) {
            payload.pushName = pushName;
        }
        this.busEmit('messages.view-once-unavailable', payload);
        if (!this.viewOnceResend) {
            return;
        }
        this.sendReceiptNode({
            tag: 'receipt',
            attrs: { id, to: canonicalChatId, type: 'retry', ...(key.participant !== undefined ? { participant: key.participant } : {}) }
        }, canonicalChatId, id);
    }
    /**
     * The decrypt-failure counter key for one channel: chat +
     * canonical sender (HB-630). For a 1:1 chat the chat component
     * is canonicalised to the sender too (HB-630 addendum 1,
     * mirroring uncommittedRecordKeyOf): the raw chat form split a
     * linked peer's counter in two — a success under one address
     * form did not break the other form's run, so non-consecutive
     * failures escalated into a reset of a healthy session, while
     * alternating-form failures never reached the threshold at
     * all. A broadcast chat takes the same canonical-poster key
     * (HB-609 addendum 60): a broadcast stanza decrypts under
     * the poster's peer ratchet, so its failures and successes
     * belong to the poster's 1:1 run — keying them under
     * `status@broadcast` split one session's run across two
     * counters, so alternating failures never reached the
     * threshold and a 1:1 success never broke a broadcast run.
     * Only a group chat keeps the chat verbatim: there the
     * sender-key chain really is a separate session. HB-1045:
     * the sender component is the canonical session peer id, so
     * the run is per device — one device's failure run neither
     * escalates into a reset of the other device's healthy
     * session nor is broken by the other device's successes.
     */
    failureKeyOf(chatId, senderPeerId) {
        if ((0, identity_js_1.classifyAddress)(chatId) !== 'group') {
            return `${senderPeerId}\n${senderPeerId}`;
        }
        return `${chatId}\n${senderPeerId}`;
    }
    /**
     * Every failure-counter key of one channel under the address
     * forms linked RIGHT NOW (HB-630 addendum 2): the canonical
     * session peer id, each linked form's slot at the same device,
     * and the legacy bare names. The counter used to live under
     * the single form canonical at stanza arrival, so a run split
     * across a LID<->PN link learned mid-run — two failures under
     * the LID form, the third under the PN form — never reached
     * the threshold on time, and a success under one form did not
     * break the other form's run. Reads take the maximum across
     * these keys; writes canonicalise onto the current key and
     * delete the rest, mirroring uncommittedMessageKeysFor.
     */
    failureKeysFor(chatId, canonicalSenderJid, senderPeerId) {
        const deviceMatch = /\.(\d+)$/.exec(senderPeerId);
        const device = deviceMatch === null ? undefined : Number(deviceMatch[1]);
        const names = new Set([(0, exports.peerIdFromJid)(canonicalSenderJid)]);
        for (const form of this.alternateFormsOf(canonicalSenderJid)) {
            names.add((0, exports.peerIdFromJid)(form));
        }
        const peerIds = new Set([senderPeerId]);
        for (const name of names) {
            peerIds.add(sessionPeerIdOfName(name, device));
            peerIds.add(legacySessionPeerIdOfName(name));
        }
        return [...peerIds].map((peerId) => this.failureKeyOf(chatId, peerId));
    }
    /**
     * Every session slot a retry-stamp series for this sender
     * may sit under (HB-609 addendum 72): the slot that just
     * decrypted, the canonical slot the stamp was written
     * under, each linked form's slot at either device, and
     * the legacy bare names — the failureKeysFor peer-id
     * space, applied to the stamp map.
     */
    retryStampPeerIdsFor(sender, canonicalSenderJid, senderPeerId) {
        const devices = new Set([deviceIndexOf(sender)]);
        const slotDevice = /\.(\d+)$/.exec(senderPeerId);
        devices.add(slotDevice === null ? undefined : Number(slotDevice[1]));
        const names = new Set([(0, exports.peerIdFromJid)(canonicalSenderJid), (0, exports.peerIdFromJid)(sender)]);
        for (const form of this.alternateFormsOf(canonicalSenderJid)) {
            names.add((0, exports.peerIdFromJid)(form));
        }
        for (const form of this.alternateFormsOf(sender)) {
            names.add((0, exports.peerIdFromJid)(form));
        }
        const peerIds = new Set([senderPeerId, this.canonicalSessionPeerId(sender)]);
        for (const name of names) {
            for (const device of devices) {
                peerIds.add(sessionPeerIdOfName(name, device));
            }
            peerIds.add(legacySessionPeerIdOfName(name));
        }
        return [...peerIds];
    }
    /** The channel's consecutive-failure count across every linked form (HB-630 addendum 2). */
    decryptFailureRunOf(chatId, canonicalSenderJid, senderPeerId) {
        let run = 0;
        for (const key of this.failureKeysFor(chatId, canonicalSenderJid, senderPeerId)) {
            run = Math.max(run, this.decryptFailureCountOf(key));
        }
        return run;
    }
    /** Write the run onto the canonical key and canonicalise away the other forms' entries (HB-630 addendum 2). */
    setDecryptFailureRun(chatId, canonicalSenderJid, senderPeerId, failures) {
        const canonicalKey = this.failureKeyOf(chatId, senderPeerId);
        for (const key of this.failureKeysFor(chatId, canonicalSenderJid, senderPeerId)) {
            if (key !== canonicalKey) {
                this.deleteDecryptFailureCount(key);
            }
        }
        this.setDecryptFailureCount(canonicalKey, failures);
    }
    /** The channel's consecutive MAC-failure count across every linked form (HB-609 addendum 79). */
    macFailureRunOf(chatId, canonicalSenderJid, senderPeerId) {
        let run = 0;
        for (const key of this.failureKeysFor(chatId, canonicalSenderJid, senderPeerId)) {
            run = Math.max(run, this.macFailureCountOf(key));
        }
        return run;
    }
    /** Write the MAC run onto the canonical key, canonicalising the other forms away like the strike run. */
    setMacFailureRun(chatId, canonicalSenderJid, senderPeerId, failures) {
        const canonicalKey = this.failureKeyOf(chatId, senderPeerId);
        for (const key of this.failureKeysFor(chatId, canonicalSenderJid, senderPeerId)) {
            if (key !== canonicalKey) {
                this.deleteMacFailureCount(key);
            }
        }
        this.setMacFailureCount(canonicalKey, failures);
    }
    /**
     * Every address form of one JID known RIGHT NOW (HB-556
     * addenda 1 + 4 + 5): the JID itself, the identity map's
     * linked forms of it, and the device-stripped form of each.
     * This is the set the post-wait gate and the pre-frame
     * revalidation compare against the forms a send actually
     * locked — the identity map mutates at runtime, so the set is
     * recomputed at each check, never cached. A malformed identity
     * form never widens the set.
     */
    addressFormsOf(jid) {
        const forms = new Set([jid]);
        try {
            const pn = this.identityFormOf(this.portIdentity.pnFor(jid));
            if (pn !== undefined) {
                forms.add(pn);
            }
            const lid = this.identityFormOf(this.portIdentity.lidFor(jid));
            if (lid !== undefined) {
                forms.add(lid);
            }
        }
        catch {
            // A malformed identity form never widens the set.
        }
        for (const form of [...forms]) {
            const bare = deviceStrippedJid(form);
            if (bare !== undefined) {
                forms.add(bare);
            }
        }
        return forms;
    }
    /**
     * HB-914 addendum 3: every message key a key-bearing content
     * carries (reaction/delete/pin key, pollVote pollKey,
     * secretEncryptedMessage targetMessageKey, scheduledCallEdit
     * key) must name a message in the chat this send targets.
     * The key chat is bound when it falls in the target's
     * address-form set (bare/device/linked-alternate forms of
     * both the resolved target and the caller's spelling), or
     * when its own form set meets that set — a device-form key
     * chat for a bare-form target names the same chat. A
     * non-string key chat is left to the builder's own refusal,
     * exactly as before. Addendum 4: the collection walks through
     * forward wrappers — the encoder encodes a forward's inner
     * content recursively, so a key-bearing kind inside a forward
     * names its key on the wire exactly like a top-level one and
     * takes the same binding (including the pollVote and status
     * reaction bindings below). The walk mirrors the encoder's
     * 32-level nesting cap, so a cyclic forward chain stops here
     * and takes the encoder's own depth verdict. Addendum 6:
     * quoted references join the collection (their chat encodes
     * as the context remoteJid), the walk covers every nested
     * content the encoder recurses into, and a declared key
     * participant binds to the authors this chat can hold.
     */
    assertTargetBoundKeys(content, target, callerTarget, groupMembers) {
        const keyChats = [];
        const collect = (what, holder) => {
            if (holder !== null && typeof holder === 'object' && !Array.isArray(holder)) {
                const key = holder;
                keyChats.push({ what, chat: key['chat'], participant: key['participant'] });
            }
        };
        // HB-914 addendum 6: the collection walks every nested
        // content the encoder recurses into — forward wrappers,
        // quoted stubs, view-once inners, album items — not only
        // the forward chain, and it collects quoted references
        // beside the message keys: a quoted chat encoded
        // verbatim as the context remoteJid names a message
        // exactly like a key chat does. The walk mirrors the
        // encoder's 32-level nesting cap, visits each object
        // once so a cyclic chain stops, and never descends
        // into byte payloads.
        const seen = new Set();
        let walkBudget = 4_096;
        const walk = (value, depth) => {
            if (depth > 32 || walkBudget <= 0 || value === null || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
                return;
            }
            if (seen.has(value)) {
                return;
            }
            seen.add(value);
            walkBudget -= 1;
            if (Array.isArray(value)) {
                for (const entry of value) {
                    walk(entry, depth + 1);
                }
                return;
            }
            const holder = value;
            const quoted = holder['quoted'];
            if (quoted !== null && typeof quoted === 'object' && !Array.isArray(quoted)) {
                keyChats.push({ what: 'quoted.chat', chat: quoted['chat'] });
                // HB-914 addendum 9: the quoted sender encodes as
                // the context participant — a third party who
                // never wrote in this chat rode through the
                // chat binding alone and the peer received a
                // false quote attribution. It binds like a key
                // participant below.
                keyChats.push({ what: 'quoted.sender', chat: quoted['chat'], participant: quoted['sender'] });
            }
            const keyOf = (kind, field) => {
                const inner = holder[kind];
                return inner !== null && typeof inner === 'object' && !Array.isArray(inner) ? inner[field] : undefined;
            };
            collect('reaction.key.chat', keyOf('reaction', 'key'));
            collect('delete.key.chat', keyOf('delete', 'key'));
            collect('pin.key.chat', keyOf('pin', 'key'));
            collect('pollVote.pollKey.chat', keyOf('pollVote', 'pollKey'));
            collect('secretEncryptedMessage.targetMessageKey.chat', keyOf('secretEncryptedMessage', 'targetMessageKey'));
            collect('scheduledCallEdit.key.chat', keyOf('scheduledCallEdit', 'key'));
            for (const entry of Object.values(holder)) {
                walk(entry, depth + 1);
            }
        };
        walk(content, 0);
        if (keyChats.length === 0) {
            return;
        }
        const targetForms = new Set([...this.addressFormsOf(target), ...this.addressFormsOf(callerTarget)]);
        // HB-914 addendum 6: a declared key participant names
        // the target message's author, so it binds like the
        // chat does — on a 1:1 target the author is the peer
        // or ourselves, on a group target a named member or
        // ourselves. An unreadable self JID leaves the binding
        // to the no-credentials gates downstream, which refuse
        // user and group sends before any frame leaves; other
        // target classes keep the pollVote and status-reaction
        // bindings below as their participant discipline.
        let participantForms;
        const selfJid = this.selfJidOf();
        if (selfJid !== undefined) {
            const targetKind = (0, identity_js_1.classifyAddress)(target);
            if (targetKind === 'user-pn' || targetKind === 'user-lid') {
                participantForms = new Set([...targetForms, ...this.addressFormsOf(selfJid)]);
            }
            else if (targetKind === 'group' && groupMembers !== undefined && groupMembers.length > 0) {
                participantForms = new Set(this.addressFormsOf(selfJid));
                for (const member of groupMembers) {
                    for (const form of this.addressFormsOf(member)) {
                        participantForms.add(form);
                    }
                }
            }
        }
        for (const { what, chat, participant } of keyChats) {
            if (typeof chat !== 'string' || chat.length === 0) {
                continue;
            }
            let bound = targetForms.has(chat) || [...this.addressFormsOf(chat)].some((form) => targetForms.has(form));
            if (!bound && what === 'pollVote.pollKey.chat') {
                // A poll vote travels 1:1 to the poll creator
                // while its pollKey names the poll's home chat:
                // a group poll's key chat is the group, never
                // the send target. The vote binds when the key
                // chat is a group (the poll's home) and the
                // key's participant, when named, is the target
                // (the creator the vote is encrypted to).
                const chatServer = (0, jid_js_1.parseJid)(chat)?.server;
                bound =
                    chatServer === 'g.us' &&
                        (participant === undefined ||
                            (typeof participant === 'string' &&
                                (targetForms.has(participant) ||
                                    [...this.addressFormsOf(participant)].some((form) => targetForms.has(form)))));
            }
            if (!bound && what === 'reaction.key.chat' && chat === 'status@broadcast' && typeof participant === 'string') {
                // A status reaction keys the status chat itself and
                // names the status author as participant: bound
                // when that author is the send target.
                bound =
                    targetForms.has(participant) ||
                        [...this.addressFormsOf(participant)].some((form) => targetForms.has(form));
            }
            if (!bound) {
                throw new errors_js_1.KernelError('messages/invalid-input', `${what} must name a message in the chat this send targets`, {
                    what,
                    chatId: callerTarget
                });
            }
            // HB-914 addendum 6: the chat binding alone let a
            // key name a third party as its author — a message
            // that never existed in this chat, which the peer
            // cannot match while the send resolves as success.
            // A declared participant must be an author this
            // chat can hold. A non-string participant stays
            // the builder's own refusal, like the chat above.
            if (participantForms !== undefined && typeof participant === 'string' && participant.length > 0) {
                const participantBound = participantForms.has(participant) || [...this.addressFormsOf(participant)].some((form) => participantForms.has(form));
                if (!participantBound) {
                    const participantWhat = what.replace('.chat', '.participant');
                    throw new errors_js_1.KernelError('messages/invalid-input', `${participantWhat} must name a message author in the chat this send targets`, {
                        what: participantWhat,
                        chatId: callerTarget
                    });
                }
            }
            else if (what === 'quoted.sender' && typeof participant === 'string' && participant.length > 0 && !isDigitUserAddress(participant)) {
                // HB-914 addendum 9: where no author set can be
                // proven (a group send without a member list, an
                // unreadable self JID), the quoted sender at
                // least takes the encoder's user-address shape —
                // a ghost sender names no author anywhere.
                throw new errors_js_1.KernelError('messages/invalid-input', 'quoted.sender must name a message author in the chat this send targets', {
                    what: 'quoted.sender',
                    chatId: callerTarget
                });
            }
        }
    }
    /** The canonical (phone-number) form of a JID when the identity map already links its other form; the JID itself otherwise. */
    canonicalJid(jid) {
        try {
            return this.identityFormOf(this.portIdentity.pnFor(jid)) ?? jid;
        }
        catch {
            return jid;
        }
    }
    /**
     * The bare peer name of a JID's canonical form (HB-549
     * addenda 3–4): cross-form bookkeeping (retry budgets, chain
     * keys) is keyed under the canonical peer account, never
     * under a linked alternate form. Session addressing uses
     * canonicalSessionPeerId (HB-1045).
     */
    canonicalPeerId(jid) {
        return (0, exports.peerIdFromJid)(this.canonicalJid(jid));
    }
    /**
     * The session peer id of a JID's canonical form (HB-1045):
     * the canonical peer NAME (HB-549 — sessions live under the
     * canonical form, never a linked alternate) carrying the
     * device of the JID as addressed. The identity map answers
     * bare forms, so canonicalising the whole JID first would
     * strip the device a companion stanza arrived with; the
     * device is read from the original JID and re-attached to
     * the canonical name.
     */
    canonicalSessionPeerId(jid) {
        return sessionPeerIdOfName(this.canonicalPeerId(jid), deviceIndexOf(jid));
    }
    /**
     * The OTHER linked address form of a JID, when the identity map
     * knows one (HB-549 addendum 5): records written before a
     * LID<->PN link was learned sit under the form in use at the
     * time, so a lookup that only consults the canonical form
     * misses them once the link lands. Malformed forms never widen
     * the lookup.
     */
    alternateFormsOf(jid) {
        const forms = [];
        try {
            const lid = this.identityFormOf(this.portIdentity.lidFor(jid));
            if (lid !== undefined && lid !== jid) {
                forms.push(lid);
            }
        }
        catch {
            // A malformed form never widens the lookup.
        }
        try {
            const pn = this.identityFormOf(this.portIdentity.pnFor(jid));
            if (pn !== undefined && pn !== jid && !forms.includes(pn)) {
                forms.push(pn);
            }
        }
        catch {
            // Same as above.
        }
        return forms;
    }
    buildReceiptNode(chatId, id, sender, isGroup) {
        const attrs = { id, to: chatId };
        if (isGroup) {
            attrs['participant'] = sender;
        }
        return { tag: 'receipt', attrs };
    }
    /**
     * Awaited store access (HB-676 addendum 28): a host store may
     * answer asynchronously, and every site must see the settled
     * result — an unawaited commit rejection used to leave dedup,
     * receipt and announce running as if the message had
     * committed, and an unawaited read answered a truthy Promise
     * that read as "already committed". A settled value that is
     * not a record object is no record.
     */
    /**
     * A store record is only the record that was asked for
     * (HB-1007 addendum 4): a host store answering with another
     * row's record — different id, or a chat that is no form of
     * the requested chat — used to resend that record's content
     * to the retry requester, swallow a stanza as already
     * committed, and name another author in a read receipt.
     * A wrong-row answer is no record.
     */
    validatedStoredRecord(stored, chatId, id) {
        if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) {
            return undefined;
        }
        try {
            const record = stored;
            const recordId = record['id'];
            const recordChatId = record['chatId'];
            const recordFromMe = record['fromMe'];
            // HB-729 addendum 10: fromMe is read by truthiness
            // downstream (the retry re-send gate, the
            // committed-check) — a stored 'false' string is
            // truthy, so an inbound record was re-sent to the
            // peer as our own and the committed-check went
            // blind. A non-boolean fromMe is no record.
            if (recordId !== id || typeof recordChatId !== 'string' || typeof recordFromMe !== 'boolean') {
                return undefined;
            }
            const forms = this.addressFormsOf(chatId);
            const recordBare = deviceStrippedJid(recordChatId);
            if (recordChatId !== chatId &&
                !forms.has(recordChatId) &&
                (recordBare === undefined || !forms.has(recordBare))) {
                return undefined;
            }
            // HB-1004 addendum 154: return a snapshot of every
            // field downstream reads, each read exactly once
            // inside this try — the live host record used to
            // escape validation, so a messageSecret getter
            // throwing after the retry cap was charged burned
            // the whole re-send budget without one frame
            // leaving, and a fromMe flip between validation
            // and the re-send gate answered 'not-in-store'
            // over a valid outbound record. A field that
            // cannot be read here is no record, answered
            // before any charge.
            const recordFrom = record['from'];
            const recordContent = record['content'];
            const recordTimestamp = record['timestamp'];
            const recordSecret = record['messageSecret'];
            const recordViewOnce = record['viewOnce'];
            const recordAiLabel = record['aiLabel'];
            const recordEphemeral = record['ephemeral'];
            const recordSecureMeta = record['secureMetaServiceLabel'];
            const recordAllowLid = record['allowLidWhenPnUnknown'];
            const recordLegacyInteractive = record['legacyInteractive'];
            const recordMentionFormat = record['mentionFormat'];
            const recordBotMsmsg = record['botMsmsg'];
            const recordBotPending = record['botMsmsgPending'];
            const recordHistorySync = record['historySync'];
            const recordAppStateSyncKeyShare = record['appStateSyncKeyShare'];
            const recordRemoteUsername = record['remoteJidUsername'];
            const recordParticipantUsername = record['participantUsername'];
            // HB-1057 addendum 1: the fan-out decisions ride the
            // snapshot like every other field the retry re-send
            // reads — the snapshot used to drop all three lists,
            // so a retry-receipt re-send read them as absent and
            // encrypted only the requesting device's slot while
            // the committed record named the full fan-out. A
            // stated list is a bounded array of digit user
            // addresses, copied entry by entry; any other shape
            // is no record, answered before any charge.
            const fanoutSnapshot = (value, cap) => {
                if (value === undefined) {
                    return undefined;
                }
                if (!isArrayValue(value)) {
                    return undefined;
                }
                const entries = [];
                let examined = 0;
                for (const entry of value) {
                    examined += 1;
                    if (examined > cap * 64 || typeof entry !== 'string' || !isDigitUserAddress(entry)) {
                        return undefined;
                    }
                    entries.push(entry);
                    if (entries.length > cap) {
                        return undefined;
                    }
                }
                return entries;
            };
            const recordPeerDevices = record['peerDevices'];
            const recordOwnDevices = record['ownDevices'];
            const recordStatusAudience = record['statusAudience'];
            const peerDevicesSnapshot = fanoutSnapshot(recordPeerDevices, MAX_FANOUT_DEVICES);
            const ownDevicesSnapshot = fanoutSnapshot(recordOwnDevices, MAX_FANOUT_DEVICES);
            const statusAudienceSnapshot = fanoutSnapshot(recordStatusAudience, MAX_STATUS_AUDIENCE);
            if ((recordPeerDevices !== undefined && peerDevicesSnapshot === undefined) ||
                (recordOwnDevices !== undefined && ownDevicesSnapshot === undefined) ||
                (recordStatusAudience !== undefined && statusAudienceSnapshot === undefined)) {
                return undefined;
            }
            // HB-1004 addendum 169: content is snapshotted, not
            // aliased — the live host object escaped validation,
            // so a content getter throwing downstream (the
            // re-send's own snapshot, the dead-letter record,
            // the rollback's canonical key) silenced every
            // retry outcome for the record: no unresolvable, no
            // receipt-failed, no dead letter, six receipts in a
            // row. Content that cannot be read whole here is
            // no record, answered before any charge exactly
            // like the unreadable fields above. The shape floor
            // mirrors the in-tree store's own boundary: a
            // content is a non-array object, never bytes.
            if (recordContent === null ||
                typeof recordContent !== 'object' ||
                Array.isArray(recordContent) ||
                recordContent instanceof Uint8Array) {
                return undefined;
            }
            let contentSnapshot;
            try {
                contentSnapshot = (0, content_js_1.snapshotPlainValue)(recordContent);
            }
            catch {
                return undefined;
            }
            // HB-1004 addendum 169: a stated secret is a 32-byte
            // Uint8Array or the record is no record — a string
            // or short secret used to ride the cast into the
            // re-send and the edit decrypt as if it were key
            // material. The copy is taken from the intrinsic
            // length, so a shadowed byteLength cannot claim 32
            // for a shorter view.
            // HB-533 addendum 2: the persisted resend decisions
            // are guarded like the secret — a stated allowance or
            // shape flag is a boolean and a stated mention format
            // is one of its three recorded values, or the record
            // is no record; a truthy string must never ride the
            // cast into the re-send's option validation.
            if ((recordAllowLid !== undefined && typeof recordAllowLid !== 'boolean') ||
                (recordLegacyInteractive !== undefined && typeof recordLegacyInteractive !== 'boolean') ||
                (recordMentionFormat !== undefined && recordMentionFormat !== 'pn' && recordMentionFormat !== 'lid' && recordMentionFormat !== 'keep')) {
                return undefined;
            }
            let secretSnapshot;
            if (recordSecret !== undefined) {
                if (!(recordSecret instanceof Uint8Array) || actualByteLength(recordSecret) !== 32) {
                    return undefined;
                }
                secretSnapshot = new Uint8Array(recordSecret);
            }
            const snapshot = {
                id: recordId,
                chatId: recordChatId,
                from: recordFrom,
                fromMe: recordFromMe,
                content: contentSnapshot,
                timestamp: recordTimestamp,
                ...(secretSnapshot !== undefined ? { messageSecret: secretSnapshot } : {}),
                ...(recordViewOnce !== undefined ? { viewOnce: recordViewOnce } : {}),
                ...(recordAiLabel !== undefined ? { aiLabel: recordAiLabel } : {}),
                ...(recordEphemeral !== undefined ? { ephemeral: recordEphemeral } : {}),
                ...(recordSecureMeta !== undefined ? { secureMetaServiceLabel: recordSecureMeta } : {}),
                ...(recordAllowLid !== undefined ? { allowLidWhenPnUnknown: recordAllowLid } : {}),
                ...(recordLegacyInteractive !== undefined ? { legacyInteractive: recordLegacyInteractive } : {}),
                ...(recordMentionFormat !== undefined ? { mentionFormat: recordMentionFormat } : {}),
                ...(recordBotMsmsg !== undefined ? { botMsmsg: recordBotMsmsg } : {}),
                ...(recordBotPending !== undefined ? { botMsmsgPending: recordBotPending } : {}),
                ...(recordHistorySync !== undefined ? { historySync: recordHistorySync } : {}),
                ...(recordAppStateSyncKeyShare !== undefined ? { appStateSyncKeyShare: recordAppStateSyncKeyShare } : {}),
                ...(recordRemoteUsername !== undefined ? { remoteJidUsername: recordRemoteUsername } : {}),
                ...(recordParticipantUsername !== undefined ? { participantUsername: recordParticipantUsername } : {}),
                ...(peerDevicesSnapshot !== undefined ? { peerDevices: peerDevicesSnapshot } : {}),
                ...(ownDevicesSnapshot !== undefined ? { ownDevices: ownDevicesSnapshot } : {}),
                ...(statusAudienceSnapshot !== undefined ? { statusAudience: statusAudienceSnapshot } : {})
            };
            return snapshot;
        }
        catch {
            return undefined;
        }
    }
    async storeGet(chatId, id) {
        const stored = await (0, thenable_js_1.adoptThenable)(this.storeGetFn(chatId, id));
        return this.validatedStoredRecord(stored, chatId, id);
    }
    /**
     * One store lookup under the service's time bound
     * (HB-885 addendum 5 / HB-1043 addendum 7): a store get
     * that never settles used to wedge the retry-receipt
     * chain behind it forever and accumulate ack handlers
     * without bound — neither caller had any other way to
     * make progress, because the lookup IS their progress.
     * The bound is the lock bound the rest of the service
     * already runs on; expiry rejects with the structured
     * store-lookup-timeout verdict, which both callers
     * already route through their store-failure paths (the
     * retry cap stays uncharged, the ack rejection parks).
     * The underlying store promise is adopted through the
     * race, so a late settlement or rejection is consumed,
     * never orphaned.
     */
    async storeGetBounded(chatId, id) {
        return this.withServiceTimeout(this.storeGet(chatId, id), () => new errors_js_1.KernelError('messages/store-lookup-timeout', `the store lookup for ${id} did not settle within ${this.lockTimeoutMs}ms`, {
            chatId,
            id,
            timeoutMs: this.lockTimeoutMs
        }));
    }
    /** Race one await against the service time bound; expiry rejects with the caller's structured verdict. */
    async withServiceTimeout(work, timeoutError) {
        let timer;
        try {
            return await Promise.race([
                work,
                new Promise((_resolve, reject) => {
                    timer = this.setServiceTimer(() => {
                        reject(timeoutError());
                    }, this.lockTimeoutMs);
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                this.clearServiceTimer(timer);
            }
        }
    }
    /** The inbound record, awaited, with the get() fallback for stores without getInbound (HB-910, HB-676 addendum 28). */
    async storeGetInbound(chatId, id) {
        if (this.storeGetInboundFn === undefined) {
            return this.storeGet(chatId, id);
        }
        const stored = await (0, thenable_js_1.adoptThenable)(this.storeGetInboundFn(chatId, id));
        return this.validatedStoredRecord(stored, chatId, id);
    }
    /** Commit one record, awaited (HB-676 addendum 28): a rejection propagates to the caller's commit-failure path. */
    async storeUpsert(chatId, message) {
        await (0, thenable_js_1.adoptThenable)(this.storeUpsertFn(chatId, message));
    }
    /**
     * Whether a stored record's author is this stanza's sender, in
     * any linked address form (HB-627 addendum 5): the durable
     * committed-check keyed only chat+id, so a group participant's
     * message was swallowed — and receipted — over ANOTHER
     * participant's record under the same id. A record by anyone
     * else is not evidence this stanza committed. The comparison
     * walks every form of both spellings, device suffixes
     * included, exactly like dedupKeysFor.
     */
    storedSenderMatches(storedFrom, sender, canonicalSender) {
        if (typeof storedFrom !== 'string' || storedFrom.length === 0) {
            return false;
        }
        const forms = new Set([...this.addressFormsOf(sender), ...this.addressFormsOf(canonicalSender)]);
        if (forms.has(storedFrom)) {
            return true;
        }
        const bare = deviceStrippedJid(storedFrom);
        return bare !== undefined && forms.has(bare);
    }
    /**
     * The username fields one stanza carries for its message key
     * (HB-1013): a 1:1 peer stanza names the sender in the
     * `username` attribute; an own-device echo names the
     * RECIPIENT peer in `peer_recipient_username` (the `username`
     * attribute there would be our own and is never mapped); a
     * group/broadcast/channel stanza names its author in
     * `participant_username`. Values are sanitised at the
     * boundary — a non-string, blank, whitespace-bearing or
     * overlong attribute maps to nothing rather than rejecting
     * the message over a display field.
     */
    stanzaUsernames(node, isGroupOrBroadcast, fromSelf) {
        const clean = (name) => {
            const value = this.pinnedAttr(node, name);
            if (value === undefined) {
                return undefined;
            }
            const trimmed = value.trim();
            // HB-1013 addendum 1: a username is a display label,
            // never an address — a JID-shaped value ('victim@g.us')
            // stored verbatim in the message key impersonated a
            // chat/participant identity downstream.
            return trimmed.length > 0 && trimmed.length <= 64 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(trimmed) && !trimmed.includes('@')
                ? trimmed
                : undefined;
        };
        if (isGroupOrBroadcast) {
            const participantUsername = clean('participant_username');
            return participantUsername !== undefined ? { participantUsername } : {};
        }
        const remoteJidUsername = clean(fromSelf ? 'peer_recipient_username' : 'username');
        return remoteJidUsername !== undefined ? { remoteJidUsername } : {};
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
            const lid = this.identityFormOf(this.portIdentity.lidFor(canonicalSender));
            if (lid !== undefined) {
                forms.add(lid);
            }
        }
        catch {
            // A malformed form never blocks dedup on the known forms.
        }
        try {
            const pn = this.identityFormOf(this.portIdentity.pnFor(sender));
            if (pn !== undefined) {
                forms.add(pn);
            }
        }
        catch {
            // Same as above.
        }
        // HB-627 addendum 6: every form also contributes its
        // device-stripped spelling (addressFormsOf does the
        // same) — a first delivery from 628222:5 recorded
        // only device forms, so a bare-form redelivery missed
        // dedup and decrypted a second time whenever the
        // durable committed-check could not cover it.
        for (const form of [...forms]) {
            const bare = deviceStrippedJid(form);
            if (bare !== undefined) {
                forms.add(bare);
            }
        }
        // HB-1018 addendum 50: separator-joined keys collide
        // when a component carries '|' — encode the tuple
        // structurally so distinct (chat, sender, id) triples
        // never alias into one dedup slot.
        if (chatId === sender || chatId === canonicalSender) {
            return [...forms].map((form) => JSON.stringify([form, form, 'in', id]));
        }
        return [...forms].map((form) => JSON.stringify([chatId, form, 'in', id]));
    }
    /**
     * Send the delivery receipt for a committed message and record
     * the success against every dedup key form (HB-561): a failure
     * leaves the keys unmarked, so a redelivery re-sends the receipt
     * from the dedup branch instead of acknowledging nothing.
     */
    sendReceipt(chatId, id, sender, isGroup, dedupKeys) {
        // HB-676 addendum 29: dedup marking waits for a confirmed
        // handoff — an async port rejection used to leave the
        // receipt marked sent, so redelivery never re-receipted.
        this.sendReceiptNode(this.buildReceiptNode(chatId, id, sender, isGroup), chatId, id, () => {
            for (const key of dedupKeys) {
                this.receipted.set(key, true);
            }
        });
    }
    /**
     * HB-1035 addendum 14 (facet 1): the second receipt a
     * committed history-sync message draws — type 'hist_sync'
     * addressed to the normalized (device-stripped) user JID,
     * the phone's sync-progress acknowledgement. The recorded
     * flow sends it for every committed history chunk, from
     * the core, whether or not a host history processor is
     * wired; without it the phone's initial sync stalls
     * mid-chain. Own-device history draws it too: the
     * HB-684 exemption covers the delivery receipt (our own
     * message needs no delivery ack), while hist_sync acks
     * sync progress to the account, not delivery to a peer.
     * Marking follows HB-561: only a confirmed handoff marks
     * the keys, so a failed send is retried on redelivery.
     */
    sendHistSyncReceipt(chatId, id, sender, isGroup, dedupKeys) {
        if (dedupKeys.every((key) => this.histSyncReceipted.has(key))) {
            return;
        }
        const attrs = { id, to: deviceStrippedJid(chatId) ?? chatId, type: 'hist_sync' };
        if (isGroup) {
            attrs['participant'] = sender;
        }
        this.sendReceiptNode({ tag: 'receipt', attrs }, chatId, id, () => {
            for (const key of dedupKeys) {
                this.histSyncReceipted.set(key, true);
            }
        });
    }
    /**
     * HB-1035 addendum 14 (facets 1+3): record a history-sync
     * commit — the keys feed the pre-decrypt dedup branch's
     * hist_sync retry, and the core port hears the commit so
     * its app-state resync trigger fires. The port call is
     * fire-and-forget core plumbing (the resync also triggers
     * on ib/offline and the dirty mark), so a port failure
     * never breaks the pipeline behind a landed commit.
     */
    noteHistoryCommitted(dedupKeys) {
        for (const key of dedupKeys) {
            this.historyCommittedKeys.set(key, true);
        }
        try {
            this.portNoteHistorySyncCommitted?.();
        }
        catch {
            // Best-effort trigger; the dirty/offline triggers cover it.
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
     * The wire half is recorded from the clean reference schema:
     * Message field 82 carries the SecretEncryptedMessage
     * sub-message (targetMessageKey 1, encPayload 2, encIv 3,
     * secretEncType 4, remoteKeyId 5), and the proto parser now
     * surfaces it as the `secretEncryptedMessage` content kind, so
     * a stanza whose content is only this add-on reaches this hook
     * through the ordinary decrypt → commit path. The hook is live:
     * it also still recognises the bare object shape a host-side
     * decoder may feed this service directly.
     */
    async processEncryptedEdit(parsed, stored, editor) {
        const fromContent = (0, message_edit_js_1.isEncryptedMessageEdit)(parsed.content);
        if (!fromContent && !(0, message_edit_js_1.isEncryptedMessageEdit)(parsed)) {
            return;
        }
        const candidate = fromContent ? parsed.content : parsed;
        const record = candidate;
        const wrapped = record['secretEncryptedMessage'];
        const node = typeof wrapped === 'object' && wrapped !== null ? wrapped : record;
        const keyRecord = node['targetMessageKey'];
        const keyFields = typeof keyRecord === 'object' && keyRecord !== null ? keyRecord : {};
        const originalMsgId = keyFields['id'];
        const targetChat = keyFields['chat'];
        const targetParticipant = keyFields['participant'];
        const targetFromMe = keyFields['fromMe'];
        // A store whose get() throws must not break the receive path
        // here either (HB-703 sister site): the message itself is
        // already committed and receipted — only the edit surface is
        // skipped, exactly as for an original with no record.
        let original;
        try {
            // HB-1018 addendum 10: a whitespace-bearing original id
            // is no id — it used to reach the store lookup verbatim
            // (storeGet(' ')); treat it as an unknown original.
            // HB-982 addendum 84: an overlong original id is no
            // id either — it reached the host store lookup
            // verbatim at 200.000 characters; the receive
            // identifier cap treats it as unknown, like the
            // parse boundary now does.
            // HB-910 addendum 3: the lookup is editor-direction
            // aware. get() answers outbound-first, so our own
            // record under a colliding id shadowed the peer
            // author's inbound original and a legitimate peer
            // edit died as edit-author-mismatch. A peer editor
            // can only be editing a peer-authored (inbound)
            // original; a self editor only our outbound one.
            const editorIsSelf = stored.fromMe || this.isSelfAddress(editor);
            original =
                typeof originalMsgId === 'string' && originalMsgId.length <= MAX_CLEAN_ATTR_LENGTH && originalMsgId.trim().length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(originalMsgId)
                    ? editorIsSelf
                        ? await this.storeGet(stored.chatId, originalMsgId)
                        : await this.storeGetInbound(stored.chatId, originalMsgId)
                    : undefined;
        }
        catch {
            return;
        }
        // HB-698 add. 22: the store lookup above is an await, so
        // disposal may have landed during it — a dead service
        // must not emit the edit update (or its decrypt-failure)
        // afterwards.
        if (this.disposed) {
            return;
        }
        // HB-1034: only the original author may edit. The edit
        // key derives from (originalMsgId, sender, editor) plus
        // the message secret every recipient holds, so any group
        // member could forge a cryptographically valid edit of
        // someone else's message — and a peer could "edit" our
        // own. The editor must be the original record's author
        // (any linked form), the original must exist under the
        // named id, and the target key's chat/participant/fromMe
        // must agree with that record when present.
        const authorMatches = original !== undefined &&
            original.id === originalMsgId &&
            this.storedSenderMatches(original.from, editor, this.canonicalJid(editor)) &&
            (targetChat === undefined ||
                targetChat === '' ||
                (typeof targetChat === 'string' &&
                    (targetChat === stored.chatId || this.addressFormsOf(stored.chatId).has(targetChat)))) &&
            (targetParticipant === undefined ||
                (typeof targetParticipant === 'string' &&
                    this.storedSenderMatches(original.from, targetParticipant, this.canonicalJid(targetParticipant)))) &&
            (targetFromMe === undefined || targetFromMe === original.fromMe);
        if (!authorMatches || original === undefined) {
            this.busEmit('messages.decrypt-failure', {
                chatId: stored.chatId,
                id: stored.id,
                code: original === undefined ? 'messages/edit-unknown-original' : 'messages/edit-author-mismatch'
            });
            return;
        }
        try {
            const decrypted = (0, message_edit_js_1.decryptMessageEdit)({
                message: candidate,
                messageSecret: original.messageSecret ?? new Uint8Array(0),
                senderJid: original.from,
                editorJid: editor
            });
            if (decrypted.originalMsgId !== originalMsgId) {
                this.busEmit('messages.decrypt-failure', { chatId: stored.chatId, id: stored.id, code: 'messages/edit-author-mismatch' });
                return;
            }
            this.emitService('messages.update', {
                updates: [{ key: { chatId: stored.chatId, id: decrypted.originalMsgId }, message: decrypted.message.content }]
            });
        }
        catch (err) {
            this.busEmit('messages.decrypt-failure', { chatId: stored.chatId, id: stored.id, code: errorCodeOf(err) });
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
    async decryptBotMsmsg(node, chatId, id, sender, generation) {
        if (this.botMessageSecret === undefined || !(node.content instanceof Uint8Array)) {
            return undefined;
        }
        let secret;
        try {
            // The resolver may answer asynchronously (HB-676
            // addendum 28): an unawaited Promise was treated as the
            // secret itself and failed as 'meta-ai/invalid-secret'
            // with an unhandled rejection behind it, so a legitimate
            // async resolver could never open a payload. A rejection
            // degrades exactly like a synchronous throw: no secret.
            const resolved = await (0, thenable_js_1.adoptThenable)(this.botMessageSecret({ chatId, id, sender }));
            secret = resolved instanceof Uint8Array ? resolved : undefined;
        }
        catch {
            secret = undefined;
        }
        if (secret === undefined) {
            return undefined;
        }
        // HB-698 addendum 24: disposal during the secret-resolver
        // await must not let this helper open the payload — above
        // all its decrypt-failure emit below — from a dead service;
        // the callers only checked after this returned. 'failed'
        // without the emit: the payload stays unopened and
        // unannounced, exactly as a refused decrypt.
        // HB-698 addendum 32: a caller that snapshots its
        // generation (the pending retry) gets the same stop
        // across a restart, when `disposed` is false again.
        if (this.disposed || (generation !== undefined && generation !== this.generation)) {
            return 'failed';
        }
        const attr = (name) => this.pinnedCleanAttr(node, name);
        const messageIdCandidates = [attr('botEditTargetId'), attr('stanzaId'), attr('metaTargetId'), id].filter((candidate) => candidate !== undefined);
        const targetJidCandidates = [];
        try {
            const me = this.selfJidOf();
            if (me !== undefined) {
                targetJidCandidates.push(me);
                const lid = this.identityFormOf(this.portIdentity.lidFor(me));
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
            this.busEmit('messages.decrypt-failure', { chatId, id, code: errorCodeOf(err) });
            return 'failed';
        }
    }
    /**
     * Interop recognition: a committed inbound message whose sender
     * or chat is an interop JID is re-emitted on the service bus as
     * an 'interop' event, so hosts can route that traffic without
     * sniffing JIDs themselves. Recognition is best-effort — it runs
     * after the commit and must never break message handling.
     */
    announceInteropMessages(committed) {
        try {
            const hits = committed.filter((message) => (0, interop_js_1.isInteropJid)(message.from) || (0, interop_js_1.isInteropJid)(message.chatId));
            if (hits.length === 0) {
                return;
            }
            this.emitService('interop', {
                type: 'message',
                payload: hits.length === 1 ? hits[0] : hits
            });
        }
        catch {
            // Recognition failure is not a message-handling failure.
        }
    }
    /**
     * HB-1038: a redelivery of a committed stanza whose bot
     * payload is still pending retries the payload instead of
     * being swallowed by dedup. Returns 'landed' when the
     * payload opened (the pending flag clears, the withheld
     * receipt leaves, and the payload is announced),
     * 'pending' when a pending payload governed this
     * delivery but is still unopened — the caller declines
     * the ack (HB-1035 addendum 25), because the withheld
     * receipt alone never provoked the next redelivery —
     * and false when no pending payload stands, so the
     * ordinary dedup behaviour applies.
     */
    /** The sender-namespaced pending-bot key for one stanza (HB-1038 addendum 1). */
    botPendingKeyOf(commitChatId, canonicalSender, id) {
        // HB-1038 addendum 3: the key names the chat in its
        // device-stripped form — the one spelling both address
        // forms of a redelivery compute — so a payload pended
        // under the device form is found by the bare-form
        // redelivery (and the reverse).
        return JSON.stringify([deviceStrippedJid(commitChatId) ?? commitChatId, canonicalSender, id]);
    }
    async retryPendingBotMsmsg(botNode, chatId, commitChatId, id, sender, fromSelf, groupLike, dedupKeys) {
        if (botNode === undefined || !(botNode.content instanceof Uint8Array) || this.botMessageSecret === undefined) {
            return false;
        }
        // HB-698 addendum 32: snapshot the generation at the
        // head — checking `disposed` alone let a
        // dispose+restart landing during the secret-resolver
        // await revive this frame inside the new generation,
        // where it announced and receipted a payload the
        // restarted service had already landed from the
        // redelivery. A stale frame stops whole: no upsert,
        // no receipt, no announce, and the pending witnesses
        // stay standing for the redelivery the declined ack
        // provokes.
        const generation = this.generation;
        const stale = () => this.disposed || this.generation !== generation;
        const canonicalSender = this.canonicalJid(sender);
        const pendingKey = this.botPendingKeyOf(commitChatId, canonicalSender, id);
        // HB-1038 addendum 3: the pending witnesses are
        // consulted in every address form this redelivery can
        // compute — its own commit form and the bare form the
        // commit mirrors under. Consulting only the arriving
        // form left a device-form pending payload invisible to
        // the bare-form redelivery, which then receipted the
        // stanza and lost the payload.
        const bareChat = deviceStrippedJid(commitChatId);
        const candidateChats = bareChat === undefined ? [commitChatId] : [commitChatId, bareChat];
        let storeReadFailed = false;
        const flaggedSlots = [];
        const readFlaggedSlots = async () => {
            for (const chat of candidateChats) {
                try {
                    const record = await this.storeGetInbound(chat, id);
                    // HB-1038 addendum 1: the durable flag is
                    // consumed only when the record carrying
                    // it is THIS sender's. The store slot is
                    // chat+id, so in a group the record under
                    // this id may be another participant's —
                    // their flag is not this stanza's pending
                    // payload, and clearing it would receipt
                    // their payload away.
                    if (record !== undefined && record.botMsmsgPending === true && this.storedSenderMatches(record.from, sender, canonicalSender)) {
                        flaggedSlots.push({ chat, record });
                    }
                }
                catch {
                    // HB-1038 addendum 2: a store throw is not
                    // proof that no payload is pending —
                    // answering false here let the dedup branch
                    // receipt the stanza and lose the payload
                    // the map still witnessed. The
                    // sender-namespaced map is consulted below
                    // exactly as on a readable miss.
                    storeReadFailed = true;
                }
            }
        };
        await readFlaggedSlots();
        if (stale()) {
            return 'pending';
        }
        // The sender-namespaced map is the second witness: it
        // survives the overwrite that replaced the record.
        const durablePending = flaggedSlots.length > 0;
        if (!durablePending && !this.botPendingSenders.has(pendingKey)) {
            return false;
        }
        const outcome = await this.decryptBotMsmsg(botNode, chatId, id, sender, generation);
        if (stale()) {
            return 'pending';
        }
        if (outcome === undefined || outcome === 'failed') {
            return 'pending';
        }
        // HB-1038 addendum 5: re-check staleness BEFORE consuming
        // either witness — the clear below used to run first, so
        // a dispose+restart landing during the clearing upsert
        // left the durable flag gone and only the in-memory map
        // re-armed; a process restart then lost both witnesses
        // and the redelivery receipted the payload away.
        if (stale()) {
            return 'pending';
        }
        this.botPendingSenders.delete(pendingKey);
        if (durablePending) {
            // Clear the flag in every slot that carried it, so
            // no address form of a later redelivery announces
            // the payload a second time.
            for (const slot of flaggedSlots) {
                try {
                    const cleared = { ...slot.record, chatId: slot.chat };
                    delete cleared.botMsmsgPending;
                    await this.storeUpsert(slot.chat, cleared);
                }
                catch {
                    // Clearing is best-effort; the announce below is
                    // the outcome the flag existed to reach.
                }
            }
        }
        else if (storeReadFailed) {
            // HB-1038 addendum 2: the map governed this retry,
            // so the durable flag may still stand behind the
            // failed read — re-read once and clear it when the
            // store answers, so a later redelivery does not
            // announce the payload a second time. Best-effort
            // like the clear above.
            flaggedSlots.length = 0;
            await readFlaggedSlots();
            if (!stale()) {
                for (const slot of flaggedSlots) {
                    try {
                        const cleared = { ...slot.record, chatId: slot.chat };
                        delete cleared.botMsmsgPending;
                        await this.storeUpsert(slot.chat, cleared);
                    }
                    catch {
                        // The announce below is still the outcome.
                    }
                }
            }
        }
        if (stale()) {
            // The witnesses were consumed above but this frame
            // may no longer announce: re-arm the map witness
            // so the redelivery the declined ack provokes
            // retries the payload instead of receipting it
            // away as ordinary dedup.
            this.botPendingSenders.set(pendingKey, true);
            // HB-1038 addendum 5: the map alone does not
            // survive a process restart — rewrite the
            // durable flag in every slot that carried it,
            // so the restarted service still sees the
            // pending payload. Best-effort like the clear:
            // the payload is still owed either way, and
            // the map covers this process.
            for (const slot of flaggedSlots) {
                try {
                    await this.storeUpsert(slot.chat, { ...slot.record, chatId: slot.chat, botMsmsgPending: true });
                }
                catch {
                    // The map witness above still stands.
                }
            }
            return 'pending';
        }
        if (!fromSelf) {
            this.sendReceipt(commitChatId, id, sender, groupLike, dedupKeys);
            // HB-684 addendum 4: a pending echo payload retried
            // here is still our own — the announce takes the
            // same fromSelf guard as the receipt, and names
            // the commit chat, not the raw `from` form.
            this.announceBotMsmsg(outcome, commitChatId, id, sender);
        }
        return 'landed';
    }
    /** Whether a payload key's chat names this stanza's chat, in any linked/device form (HB-1034 addendum 1). */
    payloadKeyChatBound(keyChat, commitChatId) {
        if (typeof keyChat !== 'string' || keyChat.length === 0) {
            return false;
        }
        const forms = this.addressFormsOf(commitChatId);
        if (forms.has(keyChat)) {
            return true;
        }
        const bare = deviceStrippedJid(keyChat);
        return bare !== undefined && forms.has(bare);
    }
    /**
     * HB-1034 addendum 2: a key participant, when present, is
     * the target message's author — a digit user address (or
     * the recorded interop author form), never garbage
     * emitted verbatim for a host to trust as attribution.
     * In a 1:1 chat the only possible authors are the stanza
     * sender and ourselves, so a third party named there is
     * a false attribution the peer crafted. In a group or
     * broadcast any digit author binds (anyone may react to
     * anyone's message); the delete gate narrows further.
     * An absent participant binds as before — the wire omits
     * it for targets whose author the chat already names.
     */
    payloadKeyParticipantBound(key, commitChatId, sender, canonicalSender, groupLike) {
        const participant = key.participant;
        if (participant === undefined) {
            return true;
        }
        if (typeof participant !== 'string' ||
            participant.length === 0 ||
            participant.length > MAX_CLEAN_ATTR_LENGTH ||
            (!isDigitUserAddress(participant) && !isInteropChatAddress(participant))) {
            return false;
        }
        if (groupLike) {
            return true;
        }
        return (this.storedSenderMatches(participant, sender, canonicalSender) ||
            this.isSelfAddress(participant) ||
            this.storedSenderMatches(participant, commitChatId, this.canonicalJid(commitChatId)));
    }
    /**
     * HB-1034 addendum 1 (reaction half): anyone may react to
     * anyone's message, so the binding is the chat — a
     * reaction key naming another chat is not this stanza's
     * to announce. The id takes the receive identifier cap
     * (HB-982 addendum 84) and the participant the author
     * binding (HB-1034 addendum 2).
     */
    reactionKeyBound(key, commitChatId, sender, canonicalSender, groupLike) {
        return (!!key &&
            typeof key === 'object' &&
            typeof key.id === 'string' &&
            key.id.length > 0 &&
            key.id.length <= MAX_CLEAN_ATTR_LENGTH &&
            this.payloadKeyChatBound(key.chat, commitChatId) &&
            this.payloadKeyParticipantBound(key, commitChatId, sender, canonicalSender, groupLike));
    }
    /**
     * HB-1034 addendum 1 (delete half): delete-for-everyone
     * is the author's act — the key must name this chat, a
     * fromMe target only from our own stanza, and in a group
     * the key's participant must be the decrypted sender.
     */
    deleteKeyBound(key, commitChatId, sender, canonicalSender, groupLike, fromSelf) {
        // HB-982 addendum 84: the id takes the receive
        // identifier cap — an overlong id names no bound
        // target, exactly as at the parse boundary.
        if (!key || typeof key !== 'object' || typeof key.id !== 'string' || key.id.length === 0 || key.id.length > MAX_CLEAN_ATTR_LENGTH) {
            return false;
        }
        if (!this.payloadKeyChatBound(key.chat, commitChatId)) {
            return false;
        }
        if (key.fromMe === true && !fromSelf) {
            return false;
        }
        if (groupLike && !fromSelf) {
            return this.storedSenderMatches(key.participant, sender, canonicalSender);
        }
        // HB-1034 addendum 2: outside the group author check
        // above, a stated participant still has to be a
        // possible author — in a 1:1 chat only the sender or
        // ourselves, never a third party or a non-address.
        return this.payloadKeyParticipantBound(key, commitChatId, sender, canonicalSender, groupLike);
    }
    /** Announce a decrypted bot msmsg payload as the 'messages.meta-ai' service event (D-1457-A). */
    announceBotMsmsg(outcome, chatId, id, sender) {
        this.emitService('messages.meta-ai', {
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
    async noteDecryptFailure(chatId, id, canonicalSenderJid, senderPeerId, code) {
        // A failure landing after disposal (HB-698 addendum 7) is
        // dropped whole: no event on the shared bus, no counter, no
        // escalation, no session reset from a dead service.
        if (this.disposed) {
            return;
        }
        this.busEmit('messages.decrypt-failure', { chatId, id, code });
        // The counter is keyed per (chat, sender) channel (HB-630):
        // the 1:1 ratchet session and a group sender-key chain are
        // independent sessions, so a group failure run must neither
        // consume the 1:1 recovery arming nor trigger a premature 1:1
        // reset — keying by sender alone mixed the two channels into
        // one count and did both.
        // HB-630 addendum 2: the run is read and written across
        // every linked form — a link learned mid-run must not
        // split one consecutive run into two counters.
        const failures = this.decryptFailureRunOf(chatId, canonicalSenderJid, senderPeerId) + 1;
        this.setDecryptFailureRun(chatId, canonicalSenderJid, senderPeerId, failures);
        // Deterministic corrupt-key load failures (HB-609 addendum
        // 37) escalate at the FIRST failure: the stored record will
        // never load, so the usual threshold only burns more
        // genuine messages before the same recovery runs.
        const threshold = DECRYPT_CORRUPT_KEY_CODES.has(code) ? 1 : DECRYPT_FAILURE_ESCALATION_THRESHOLD;
        if (failures < threshold) {
            return;
        }
        this.busEmit('messages.decrypt-failure-escalation', {
            chatId,
            peerId: senderPeerId,
            failures,
            code
        });
        // HB-609 addendum 60: the threshold recovery runs for
        // a broadcast poster too — resetting the poster's peer
        // session rebuilds exactly the ratchet the broadcast
        // stanza decrypts under. Only the group sender-key
        // channel still stops at the escalation.
        if (failures % threshold === 0 && (0, identity_js_1.classifyAddress)(chatId) !== 'group') {
            await this.recoverPeerSession(chatId, id, canonicalSenderJid, senderPeerId, failures);
        }
    }
    /**
     * A post-decryption PARSE failure (HB-609 addendum 2): the
     * plaintext decrypted fine but its content shape is unknown to
     * this layer (for example a content type from a newer client).
     * That is a content failure, not a session failure — it is
     * surfaced on the same failure event for observability, but it
     * never advances the decrypt-failure counter, never escalates
     * and never resets the healthy session or draws a retry receipt:
     * counting it there destroyed a working session every three
     * unknown-shape messages and re-armed the same destruction on
     * every redelivery of the same unparseable content. The id is
     * recorded (addendum 4) because the redelivery itself fails
     * decryption — the ratchet key is already consumed — and must
     * be recognised at the decrypt-failure site, not counted there.
     */
    noteParseFailure(chatId, id, canonicalSenderJid, code) {
        // Record the id (HB-609 addendum 4): this delivery is never
        // committed and draws no receipt, so the server WILL
        // redeliver it, and that redelivery's decrypt failure must
        // be recognised as this same unreadable message — not as a
        // strike against the healthy session.
        this.parseFailedSet(this.uncommittedRecordKeyOf(chatId, canonicalSenderJid, id));
        this.busEmit('messages.decrypt-failure', { chatId, id, code });
    }
    /** The record key for one never-committed message: chat + canonical sender + id (HB-609 addendum 4, HB-700). */
    uncommittedMessageKeyOf(chatId, canonicalSenderJid, id) {
        return `${chatId}\n${canonicalSenderJid}\n${id}`;
    }
    /**
     * The key a never-committed record is WRITTEN under (HB-609
     * addendum 34): for a 1:1 chat the chat component and the
     * sender component are the same peer in two spellings — the
     * stanza's raw chat form and the canonical sender form — and
     * keying the record by the raw chat plus the canonical sender
     * produced a MIXED key no lookup form ever regenerates (the
     * lookup walks same-form pairs), so when the LID<->PN link was
     * already known at first delivery the record was invisible and
     * the redelivery struck a healthy session. Writing both
     * components under the canonical form mirrors the lookup: the
     * canonical pair is always among the forms it consults, and a
     * record written before the link was learned still matches,
     * because at that time canonical and raw were the same form
     * (addendum 26). Group and broadcast chats keep the chat
     * component verbatim — there the chat is not the sender.
     */
    uncommittedRecordKeyOf(chatId, canonicalSenderJid, id) {
        // HB-609 addendum 74: the sender component is written
        // under its device-stripped spelling — a record keyed
        // by the device form (628222:5@...) was invisible to a
        // bare-form redelivery, whose lookup cannot regenerate
        // the device spelling, so the redelivery struck (and
        // eventually reset) a healthy session. The bare form
        // is the one spelling every lookup can reach: a
        // device-form redelivery contributes it through the
        // lookup expansion below, a bare one names it directly.
        const bareSender = deviceStrippedJid(canonicalSenderJid) ?? canonicalSenderJid;
        if ((0, identity_js_1.classifyAddress)(chatId) !== 'group' && (0, identity_js_1.classifyAddress)(chatId) !== 'broadcast') {
            return this.uncommittedMessageKeyOf(bareSender, bareSender, id);
        }
        return this.uncommittedMessageKeyOf(chatId, bareSender, id);
    }
    /**
     * Every record key form of one never-committed message (HB-609
     * addendum 26): the canonical sender form, the raw form the
     * stanza arrived in, and the other linked form whenever the
     * identity map links one. A first delivery recorded before the
     * LID<->PN link was learned sits under the raw form; a
     * redelivery after the link lands canonicalises differently,
     * so the lookup must consult all of the forms — the record side
     * alone cannot close this, because the linked form did not
     * exist when the record was written. For a 1:1 chat the chat
     * component is the sender form itself, so it varies with the
     * sender form, exactly like dedupKeysFor; for a group the chat
     * is fixed and only the sender component varies.
     */
    uncommittedMessageKeysFor(chatId, sender, canonicalSenderJid, id) {
        const forms = new Set([canonicalSenderJid, sender]);
        for (const form of this.alternateFormsOf(canonicalSenderJid)) {
            forms.add(form);
        }
        for (const form of this.alternateFormsOf(sender)) {
            forms.add(form);
        }
        // HB-609 addendum 74: every form also contributes its
        // device-stripped spelling (mirroring dedupKeysFor,
        // HB-627 addendum 6) — the record is written under
        // the bare spelling (uncommittedRecordKeyOf), so a
        // device-form redelivery must consult it too.
        for (const form of [...forms]) {
            const bare = deviceStrippedJid(form);
            if (bare !== undefined) {
                forms.add(bare);
            }
        }
        // The same-form-pair branch mirrors the write side's
        // own predicate (uncommittedRecordKeyOf): any chat
        // that is not a group or broadcast keys its record
        // under the sender pair, so the lookup walks pairs
        // for exactly those chats — including an own-device
        // echo, whose chat names the recipient while the
        // record sits under our own sender pair.
        if ((0, identity_js_1.classifyAddress)(chatId) !== 'group' && (0, identity_js_1.classifyAddress)(chatId) !== 'broadcast') {
            return [...forms].map((form) => this.uncommittedMessageKeyOf(form, form, id));
        }
        return [...forms].map((form) => this.uncommittedMessageKeyOf(chatId, form, id));
    }
    /** A parse- or commit-failure record exists under ANY linked form of this message (HB-609 addendum 26). */
    uncommittedFailedHas(chatId, sender, canonicalSenderJid, id) {
        return this.uncommittedMessageKeysFor(chatId, sender, canonicalSenderJid, id).some((key) => this.parseFailedHas(key) || this.commitFailedHas(key) || this.timedOutHas(key));
    }
    /**
     * A never-committed record that a re-encryption CAN recover
     * (HB-609 addenda 42 and 43): the commit threw, or the decrypt
     * timed out after possibly consuming the key — in both cases the
     * content was sound and only the recovery signal was lost. A
     * parse-failure record alone is NOT recoverable this way:
     * re-encrypting unparseable content reproduces the same parse
     * failure, so it draws no receipt (addendum 4).
     */
    uncommittedRecoverableHas(chatId, sender, canonicalSenderJid, id) {
        return this.uncommittedMessageKeysFor(chatId, sender, canonicalSenderJid, id).some((key) => this.commitFailedHas(key) || this.timedOutHas(key));
    }
    /**
     * A pre-decrypt VALIDATION failure (HB-609 addendum 3): the
     * engine rejected the stanza before touching session state
     * (unknown ciphertext kind, empty/non-bytes body). Like a parse
     * failure, it is surfaced on the same failure event for
     * observability, but it never advances the decrypt-failure
     * counter, never escalates and never resets the healthy session
     * or draws a retry receipt: counting it there reset a working
     * session every three malformed stanzas, and the following valid
     * message then failed against the deleted session.
     */
    noteValidationFailure(chatId, id, code) {
        // A validation failure surfacing after disposal (HB-698
        // addendum 9) is dropped whole, exactly like
        // noteDecryptFailure: a dead service does not speak on the
        // shared bus — the decrypt was in flight when dispose()
        // landed and its failure settled only afterwards.
        if (this.disposed) {
            return;
        }
        this.busEmit('messages.decrypt-failure', { chatId, id, code });
    }
    /**
     * A validation-class MAC failure (HB-609 addendum 79):
     * surfaced like a validation failure, but counted for
     * PERSISTENCE on its own per-channel run. One MAC failure
     * is a content failure (transit corruption, a buggy
     * sender) and must never strike — that is the addendum 35
     * premise this accounting preserves. A stored chain that
     * has diverged from the peer's fails the MAC of EVERY
     * following genuine message, though, and the validation
     * branch alone wedged that channel forever: no strike, no
     * escalation, no receipt, no recovery signal. At the
     * escalation threshold of consecutive MAC failures the
     * run therefore joins the strike path's outcome — the
     * escalation event fires, and a 1:1 (or broadcast poster)
     * channel runs the same bundle-first recovery as a
     * strike crossing, re-arming at every multiple of the
     * threshold. A group channel stops at the escalation,
     * exactly like a group strike run: resetPeer preserves
     * sender-key state by contract, so the escalation event
     * is the host's recovery surface for the diverged
     * sender-key chain. A successful decrypt breaks the run
     * (the success site deletes the count beside the strike
     * count), so transit corruption interleaved with
     * successes never reaches the threshold.
     */
    async noteMacValidationFailure(chatId, id, canonicalSenderJid, senderPeerId, code) {
        if (this.disposed) {
            return;
        }
        this.busEmit('messages.decrypt-failure', { chatId, id, code });
        const failures = this.macFailureRunOf(chatId, canonicalSenderJid, senderPeerId) + 1;
        this.setMacFailureRun(chatId, canonicalSenderJid, senderPeerId, failures);
        if (failures % DECRYPT_FAILURE_ESCALATION_THRESHOLD !== 0) {
            return;
        }
        this.busEmit('messages.decrypt-failure-escalation', {
            chatId,
            peerId: senderPeerId,
            failures,
            code
        });
        if ((0, identity_js_1.classifyAddress)(chatId) !== 'group') {
            await this.recoverPeerSession(chatId, id, canonicalSenderJid, senderPeerId, failures);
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
    async recoverPeerSession(chatId, id, canonicalSenderJid, senderPeerId, failures) {
        // Never reset a session or send a retry receipt from a
        // disposed service (HB-698 addendum 7). The head check is
        // not enough (addendum 15): disposal landing during the
        // bundle build or the reset itself must stop the sequence
        // before the next step — above all before resetPeer, which
        // would otherwise land under a restarted generation.
        if (this.disposed) {
            return;
        }
        const generation = this.generation;
        // HB-1045: the reset names the failing device's slot —
        // resetting the bare peer name deleted the primary
        // device's healthy session when a companion's run
        // escalated (and the reverse), which is the flip-flop
        // this fix removes.
        const peerId = senderPeerId;
        const built = await this.buildRecoveryReceiptContent(id, failures, peerId);
        if (this.disposed || generation !== this.generation) {
            return;
        }
        if (built === undefined) {
            this.busEmit('messages.session-reset-failed', { chatId, peerId, code: 'messages/recovery-bundle-unavailable' });
            return;
        }
        try {
            await this.signal.resetPeer(peerId);
        }
        catch (err) {
            if (!this.disposed && generation === this.generation) {
                this.busEmit('messages.session-reset-failed', { chatId, peerId, code: errorCodeOf(err) });
            }
            return;
        }
        if (this.disposed || generation !== this.generation) {
            return;
        }
        // HB-609 addendum 71: the stamp is committed only
        // when the receipt's handoff is confirmed — an
        // aborted reset above, or a failed send here, leaves
        // the series untouched.
        this.sendRetryReceipt(chatId, id, built.content, (0, identity_js_1.classifyAddress)(chatId) === 'broadcast' ? canonicalSenderJid : undefined, built.commitStamp);
    }
    /**
     * Recovery for a LOAD-PHASE failure (HB-609 addenda 27, 29,
     * 33): the bundled retry receipt WITHOUT the reset and without
     * an escalation. The peer's session (or our key material) is
     * simply absent, so there is nothing to reset — the receipt's
     * fresh bundle is what lets the peer build a new session and
     * re-send. A bundle that cannot be built aborts the attempt
     * on the same observable event the threshold recovery uses;
     * the peer's next message retries the whole answer.
     */
    async sendLoadPhaseRecoveryReceipt(chatId, id, canonicalSenderJid, senderPeerId) {
        if (this.disposed) {
            return;
        }
        // Same post-await re-check as recoverPeerSession (HB-698
        // addendum 15): a dead service sends no receipt and emits
        // no failure.
        const generation = this.generation;
        // HB-1045: the receipt's bundle re-offer binds to the
        // requesting device's slot (HB-980), not the bare peer.
        const peerId = senderPeerId;
        const built = await this.buildRecoveryReceiptContent(id, 1, peerId);
        if (this.disposed || generation !== this.generation) {
            return;
        }
        if (built === undefined) {
            this.busEmit('messages.session-reset-failed', { chatId, peerId, code: 'messages/recovery-bundle-unavailable' });
            return;
        }
        this.sendRetryReceipt(chatId, id, built.content, (0, identity_js_1.classifyAddress)(chatId) === 'broadcast' ? canonicalSenderJid : undefined, built.commitStamp);
    }
    /**
     * Publish one retry receipt, surfacing a failed send on its
     * own event. A broadcast recovery names the poster in
     * `participant` (HB-609 addendum 60), mirroring the
     * broadcast delivery receipt (HB-696 addenda 1/2): the
     * receipt is addressed to the broadcast chat, and without
     * the participant the server cannot attribute the recovery
     * ask to the poster whose session it rebuilds.
     */
    sendRetryReceipt(chatId, id, content, participant, onConfirmed) {
        this.sendReceiptNode({
            tag: 'receipt',
            attrs: { id, to: chatId, type: 'retry', ...(participant !== undefined ? { participant } : {}) },
            content
        }, chatId, id, onConfirmed);
    }
    /**
     * Build the session material a recovery retry receipt carries
     * (HB-609): our registration id, one fresh one-time pre-key, our
     * signed pre-key and our identity key, in the recorded retry
     * receipt shape — a `<retry>` child (count = the per-message
     * retry stamp, HB-609 addendum 69), a `<registration>` child holding the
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
    async buildRecoveryReceiptContent(id, failures, peerId) {
        try {
            // HB-980: this bundle goes to ONE recovering peer inside
            // a retry receipt, so the provider may re-offer the
            // still-unconsumed key from the previous receipt instead
            // of minting (and, at the store cap, evicting published
            // material) on every load-phase failure. HB-980
            // addendum 1: the peer is NAMED, because the re-offer is
            // only safe for the same peer — an unbound reuse handed
            // one key to two recovering peers and the second
            // peer's session failed once the first consumed it.
            const bundle = await this.signal.ownPreKeyBundle({
                oneTimeCount: 1,
                reuseUnconsumedOneTimeKey: true,
                reusePeerId: peerId
            });
            const identity = await this.signal.identityKeyPair();
            const registrationId = await this.signal.registrationId();
            // HB-614 addendum 14: mirror the parser/engine
            // domain — this builder stamped ids up to
            // 0xffffffff that its own bundle parser (and the
            // engine) refuse past 16383, so the recovery
            // receipt carried a bundle no peer could use.
            // HB-974 addendum 8: the shared domain is
            // 1..16383 — 0 is the no-registration sentinel
            // every consumer treats as no evidence, so a
            // stamped 0 built a bundle that could never
            // prove anything.
            if (!Number.isInteger(registrationId) || registrationId < 1 || registrationId > 16383) {
                return undefined;
            }
            // HB-975 addenda 40/46: the bundle, identity and their
            // sub-objects must be records — an array carrying the
            // fields as properties is not session material.
            const isRec = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
            if (!isRec(bundle) || !isRec(identity)) {
                return undefined;
            }
            const identityRaw = rawKeyBytes(identity['publicKey']);
            const signed = bundle['signedPreKey'];
            if (!isRec(signed) || !isRec(signed['keyPair'])) {
                return undefined;
            }
            const signedRaw = rawKeyBytes(signed['keyPair']['publicKey']);
            const signature = signed['signature'];
            // HB-614 addendum 16: pre-key candidates are tried in
            // order until one passes the shape guards — a broken
            // preKeys[0] used to shadow a valid preKeys[1] and
            // the recovery receipt went out bundle-less.
            const preKeys = bundle['preKeys'];
            let oneTimeRaw;
            let oneTimeKeyId;
            if (Array.isArray(preKeys)) {
                // HB-982 addendum 76: count every candidate
                // examined — the walk used to read a host list
                // of any length whole before giving up.
                let examinedPreKeys = 0;
                for (const candidate of preKeys) {
                    examinedPreKeys += 1;
                    if (examinedPreKeys > MAX_RECOVERY_PREKEYS_EXAMINED) {
                        break;
                    }
                    // Pin the key pair read once: validating one
                    // getter read and encoding a later one read
                    // the host candidate twice per step.
                    const candidatePair = isRec(candidate) ? candidate['keyPair'] : undefined;
                    if (!isRec(candidate) || !isRec(candidatePair)) {
                        continue;
                    }
                    const candidateRaw = rawKeyBytes(candidatePair['publicKey']);
                    // Snapshot the key id once (HB-1004 addendum 33):
                    // validating one getter read and encoding a later
                    // one let an out-of-range id reach uintBytesBE,
                    // which truncates silently — the recovery receipt
                    // named the wrong key.
                    const candidateKeyId = candidate['keyId'];
                    if (candidateRaw !== undefined && isKeyId(candidateKeyId)) {
                        oneTimeRaw = candidateRaw;
                        oneTimeKeyId = candidateKeyId;
                        break;
                    }
                }
            }
            const signedKeyId = signed['keyId'];
            if (identityRaw === undefined ||
                !isKeyId(signedKeyId) ||
                signedRaw === undefined ||
                !(signature instanceof Uint8Array) ||
                // HB-1004 addendum 77: intrinsic length (see stanzaByteSize).
                actualByteLength(signature) !== 64 ||
                !isKeyId(oneTimeKeyId) ||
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
                        { tag: 'id', attrs: {}, content: uintBytesBE(oneTimeKeyId, 3) },
                        { tag: 'value', attrs: {}, content: oneTimeRaw }
                    ]
                },
                {
                    tag: 'skey',
                    attrs: {},
                    content: [
                        { tag: 'id', attrs: {}, content: uintBytesBE(signedKeyId, 3) },
                        { tag: 'value', attrs: {}, content: signedRaw },
                        { tag: 'signature', attrs: {}, content: new Uint8Array(signature) }
                    ]
                }
            ];
            const accountDetails = this.portCreds()?.accountDetails;
            // HB-614 addendum 14: the device-identity blob
            // takes the creds boundary's own cap (1 MiB, judged
            // intrinsically) — an over-cap blob claiming a
            // small shadow length used to be copied whole
            // into the receipt. Outside the domain the stamp
            // is omitted, like an absent blob.
            if (accountDetails instanceof Uint8Array &&
                actualByteLength(accountDetails) > 0 &&
                actualByteLength(accountDetails) <= MAX_ACCOUNT_DETAILS_BYTES) {
                keysChildren.push({
                    tag: 'device-identity',
                    attrs: {},
                    content: new Uint8Array(accountDetails.subarray(0, actualByteLength(accountDetails)))
                });
            }
            // HB-609 addendum 69: the stamp is the per-message
            // retry count, not the failure count that triggered
            // recovery. It rises by one per receipt for this
            // (peer, message) pair and caps at the re-send
            // bound, so the answering peer's base-key guard
            // snapshots at 2 and compares above 2 — the donor
            // semantics recorded for the answering side. The
            // failures argument stays for the callers' arming
            // arithmetic; it no longer reaches the wire.
            // HB-609 addendum 71: the stamp computed here is
            // TENTATIVE — it is written to the map only once
            // the receipt carrying it is actually issued
            // (commitStamp, called from the send's confirmed
            // handoff). Writing it at build time burned the
            // count on every aborted attempt (reset failure,
            // disposal, transport failure): the first receipt
            // that did leave then carried count 2 or 3, and
            // the answering peer's base-key snapshot point
            // (== 2) was skipped entirely. The commit never
            // regresses the stored count.
            const stampKey = JSON.stringify([peerId, id]);
            const stamp = Math.min((this.retryReceiptStamps.get(stampKey) ?? 0) + 1, MAX_MESSAGE_RETRY_RESENDS);
            let stampCommitted = false;
            const commitStamp = () => {
                if (stampCommitted) {
                    return;
                }
                stampCommitted = true;
                if (stamp > (this.retryReceiptStamps.get(stampKey) ?? 0)) {
                    this.retryReceiptStamps.set(stampKey, stamp);
                }
            };
            return {
                content: [
                    {
                        tag: 'retry',
                        attrs: { count: `${stamp}`, id, t: `${Math.floor(this.safeNow() / 1000)}`, v: '1' }
                    },
                    { tag: 'registration', attrs: {}, content: uintBytesBE(registrationId, 4) },
                    { tag: 'keys', attrs: {}, content: keysChildren }
                ],
                commitStamp
            };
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
    /**
     * Emit on the shared service bus through the bound snapshot
     * (HB-1004 addendum 154), settling the host result like
     * busEmit (HB-676 addendum 80): reading a fresh `emit` off
     * the bus per call let a throwing getter swallow announces
     * behind a landed commit, and an async host emit orphaned
     * its rejection here too.
     */
    emitService(event, payload) {
        // HB-676 addendum 92: same synchronous-throw
        // isolation as busEmit — a throwing host bus loses
        // this event, never the pipeline behind it.
        try {
            settleEmitResult(this.serviceBusEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    /**
     * Surface a non-retry receipt stanza as 'message-receipt.update'.
     * Only the attributes this layer already reads on receipts are
     * carried (id, chat, type, participant); a stanza without an id or
     * an addressable chat is not an event.
     */
    emitReceiptUpdate(node) {
        const attr = (name) => this.pinnedCleanAttr(node, name);
        // HB-723 addendum 5: the chat derivation prefers the
        // group and takes the first candidate that passes
        // the binding, mirroring emitMediaRetryUpdate
        // (addendum 4) — the raw `from ?? to` named the
        // member as chat on the direct group form (group in
        // `to`, member in `from`), and a ghost `from`
        // cancelled the update although `to` carried a
        // valid group.
        const fromAttr = attr('from');
        const toAttr = attr('to');
        const groupAttr = [toAttr, fromAttr].find((jid) => jid !== undefined && (0, identity_js_1.classifyAddress)(jid) === 'group' && isDigitChatAddress(jid));
        // HB-849 addendum 12: a stanza naming a group that
        // fails the digit binding (a 200-digit group id)
        // states its chat as that ghost group — falling
        // back to the other address re-attributed the
        // receipt to the account's own user chat. A group
        // candidate that earns no binding earns no chat.
        const hasGroupCandidate = [toAttr, fromAttr].some((jid) => jid !== undefined && (0, identity_js_1.classifyAddress)(jid) === 'group');
        const chatId = groupAttr ??
            (hasGroupCandidate ? undefined : [fromAttr, toAttr].find((jid) => jid !== undefined && isDigitChatAddress(jid)));
        // HB-723 addendum 1: the update names a chat, its
        // participants and a receipt type to the host verbatim —
        // a foreign-domain chat, a non-user participant or an
        // unrecorded type announced delivery state for a ghost.
        if (chatId === undefined) {
            return;
        }
        // HB-795 addendum 34: the emit and the dedupe below
        // carry the canonical spelling (see
        // canonicalReceiptAddress).
        const receiptChatId = canonicalReceiptAddress(chatId);
        const rawType = attr('type');
        // HB-723 addendum 8: an ABSENT type is the delivery
        // receipt; a PRESENT type outside the recorded set
        // is not — dropping it to undefined emitted the
        // stanza as a genuine delivery the server never
        // stated. A stated-but-unrecorded type (a future
        // server type, a malformed one) earns no emit at
        // all, in either the stanza-level or the
        // participants form.
        const statedType = this.pinnedAttr(node, 'type');
        if (statedType !== undefined && statedType.trim().length > 0 && (rawType === undefined || !RECORDED_RECEIPT_TYPES.has(rawType))) {
            return;
        }
        const type = rawType !== undefined && RECORDED_RECEIPT_TYPES.has(rawType) ? rawType : undefined;
        // A group receipt can carry one delivery state per member
        // (HB-723): a `<participants>` child whose entries name the
        // member in `key` and the message in `message_id`. The
        // stanza's own id/participant attributes describe at most
        // one member, so building a single receipt from them lost
        // every other member's state. When the child is present,
        // emit one receipt per well-formed entry; entries with a
        // missing or non-string attribute are dropped, never
        // dereferenced. Without the child the stanza-level receipt
        // below is the whole update, exactly as before.
        // HB-609 addendum 46: <participants> candidates are
        // tried in order until one yields receipts — a first
        // candidate with no well-formed entry used to shadow
        // a valid second one and the stanza fell back to the
        // single stanza-level receipt.
        for (const participantsNode of nodeChildrenByTag(node, PARTICIPANTS_TAGS, MAX_RECEIPT_PARTICIPANTS)) {
            const receipts = [];
            // HB-982 addendum 59: the cap counts entries that pass
            // validation, deduplicated — capping the raw child scan
            // first let 1024 junk (or duplicate) entries shadow the
            // one valid receipt behind them, and duplicates under
            // the cap were announced once per copy. The examined
            // budget inside nodeChildrenBounded bounds the scan.
            const seenReceipts = new Set();
            for (const entry of nodeChildrenBounded(participantsNode, MAX_NODE_CHILDREN_EXAMINED)) {
                // HB-723 addendum 3: only a <participant> entry
                // names a member — any other child carrying
                // key/message_id attributes (an <enc> sibling,
                // say) used to emit a receipt of its own.
                let entryTag;
                try {
                    entryTag = entry.tag;
                }
                catch {
                    continue;
                }
                if (entryTag !== 'participant') {
                    continue;
                }
                const entryAttr = (name) => cleanAttrString(entry, name);
                const entryMessageId = entryAttr('message_id');
                const entryParticipant = entryAttr('key');
                if (entryMessageId === undefined || entryParticipant === undefined || !isDigitUserAddress(entryParticipant)) {
                    continue;
                }
                const canonicalParticipant = canonicalReceiptAddress(entryParticipant);
                const dedupeKey = `${entryMessageId}\u0000${canonicalParticipant}`;
                if (seenReceipts.has(dedupeKey)) {
                    continue;
                }
                seenReceipts.add(dedupeKey);
                const receipt = { chatId: receiptChatId, messageId: entryMessageId, participant: canonicalParticipant };
                if (type !== undefined) {
                    receipt['type'] = type;
                }
                receipts.push(receipt);
                if (receipts.length >= MAX_RECEIPT_PARTICIPANTS) {
                    break;
                }
            }
            if (receipts.length > 0) {
                this.emitService('message-receipt.update', { receipts });
                return;
            }
        }
        const messageId = attr('id');
        if (messageId === undefined) {
            return;
        }
        const receipt = { chatId: receiptChatId, messageId };
        if (type !== undefined) {
            receipt['type'] = type;
        }
        const participant = attr('participant');
        if (participant !== undefined && isDigitUserAddress(participant)) {
            receipt['participant'] = canonicalReceiptAddress(participant);
        }
        this.emitService('message-receipt.update', { receipts: [receipt] });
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
        const attr = (name) => this.pinnedCleanAttr(node, name);
        const messageId = attr('id');
        // HB-723 addendum 4: the chat derivation prefers the
        // group and takes the first candidate that passes
        // the binding, mirroring retryChainKeyOf — the raw
        // `from ?? to` named the member as chat on the
        // direct group form (group in `to`, member in
        // `from`), and a ghost `from` cancelled the update
        // although `to` carried a valid group.
        const fromAttr = attr('from');
        const toAttr = attr('to');
        const groupAttr = [toAttr, fromAttr].find((jid) => jid !== undefined && (0, identity_js_1.classifyAddress)(jid) === 'group' && isDigitChatAddress(jid));
        // HB-849 addendum 12: a group candidate that earns
        // no binding earns no chat (mirrors the receipt
        // update above) — the fallback re-attributed the
        // signal to the account's own user chat.
        const hasGroupCandidate = [toAttr, fromAttr].some((jid) => jid !== undefined && (0, identity_js_1.classifyAddress)(jid) === 'group');
        const chatId = groupAttr ??
            (hasGroupCandidate ? undefined : [fromAttr, toAttr].find((jid) => jid !== undefined && isDigitChatAddress(jid)));
        // HB-723 addendum 1: same chat/participant binding as
        // the receipt update above — a media-retry signal for
        // a ghost chat asks the host to re-upload for nobody.
        if (messageId === undefined || chatId === undefined) {
            return;
        }
        // HB-795 addendum 34: the media-retry update names
        // the same chat/participant identities as the
        // receipt update above — canonical spelling, not
        // the verbatim ghost.
        const update = { id: messageId, chatId: canonicalReceiptAddress(chatId) };
        const participant = attr('participant');
        if (participant !== undefined && isDigitUserAddress(participant)) {
            update['participant'] = canonicalReceiptAddress(participant);
        }
        // HB-609 addendum 46: <rmr> candidates are tried in
        // order until one contributes attributes or data — a
        // first candidate carrying neither used to shadow a
        // valid second one and the update went out bare.
        for (const rmr of nodeChildrenByTag(node, RMR_TAGS, MAX_MEDIA_RETRY_ATTRS)) {
            const contributedBefore = Object.keys(update).length;
            // HB-1004 addendum 81: a throwing attrs getter on the
            // rmr child used to drop the whole mediaretry update.
            let rmrAttrs = {};
            try {
                const rawRmrAttrs = rmr.attrs;
                rmrAttrs =
                    rawRmrAttrs !== null && typeof rawRmrAttrs === 'object' && !Array.isArray(rawRmrAttrs)
                        ? rawRmrAttrs
                        : {};
            }
            catch {
                rmrAttrs = {};
            }
            let copiedAttrs = 0;
            let examinedAttrs = 0;
            // HB-982 addendum 13: iterate keys with an examined
            // cap — Object.entries materialised (and read) all
            // 100,000 attributes before the copied cap could break.
            let rmrKeys = [];
            try {
                rmrKeys = Object.keys(rmrAttrs);
            }
            catch {
                rmrKeys = [];
            }
            for (const key of rmrKeys) {
                examinedAttrs++;
                // HB-982 addendum 59: the examined budget is separate
                // from the copied cap — breaking at 1024 examined
                // attributes dropped a valid tail attribute behind
                // 1024 invalid ones although nothing had been copied.
                if (copiedAttrs >= MAX_MEDIA_RETRY_ATTRS || examinedAttrs > MAX_NODE_CHILDREN_EXAMINED) {
                    break;
                }
                let value;
                try {
                    value = rmrAttrs[key];
                }
                catch {
                    continue;
                }
                // HB-1018 addendum 10: a whitespace-bearing key or
                // value (' ' / 'a b') is no attribute at all — the
                // trim-only value check copied both into the update.
                // HB-982 addendum 32: cap copied key/value lengths —
                // a 1.000.000-char note was forwarded whole.
                if (typeof value === 'string' &&
                    value.length <= MAX_CLEAN_ATTR_LENGTH &&
                    key.length <= MAX_CLEAN_ATTR_LENGTH &&
                    value.trim().length > 0 &&
                    !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) &&
                    key.trim().length > 0 &&
                    !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(key) &&
                    // HB-507 addendum 3: own-property test, not
                    // `in` — the inherited names (__proto__,
                    // constructor, toString) read as already
                    // present and their attributes were dropped.
                    !Object.prototype.hasOwnProperty.call(update, key) &&
                    key !== 'rmrData' &&
                    // HB-723 addendum 7: a copied participant is
                    // an identity claim like the node's own —
                    // it takes the same digit-user binding and
                    // canonical spelling, and a ghost one is
                    // not copied (nor counted as a
                    // contribution) instead of riding verbatim
                    // past the binding the node attribute took.
                    (key !== 'participant' || isDigitUserAddress(value))) {
                    // defineProperty: a '__proto__' attribute
                    // assigned plainly would set the update's
                    // prototype instead of landing as data.
                    Object.defineProperty(update, key, {
                        value: key === 'participant' ? canonicalReceiptAddress(value) : value,
                        enumerable: true,
                        writable: true,
                        configurable: true
                    });
                    copiedAttrs += 1;
                }
            }
            // HB-1004 addendum 77: intrinsic length — a shadowed 0
            // dropped real rmrData, a shadowed claim stamped an
            // empty one.
            // HB-982 addendum 32: cap the copied bytes at 64 KiB —
            // a 9.4 MB rmrData was copied whole into the update.
            // HB-1004 addendum 81: a throwing content getter drops
            // only the data, never the update.
            let rmrContent;
            try {
                rmrContent = rmr.content;
            }
            catch {
                rmrContent = undefined;
            }
            if (rmrContent instanceof Uint8Array) {
                const rmrLength = actualByteLength(rmrContent);
                if (rmrLength > 0 && rmrLength <= 64 * 1024) {
                    update['rmrData'] = new Uint8Array(rmrContent);
                }
            }
            if (Object.keys(update).length > contributedBefore) {
                break;
            }
        }
        this.emitService('messages.media-update', { updates: [update] });
    }
    /**
     * The chain key of one retry receipt (HB-885 addendum 1): the
     * requesting peer. A 1:1 receipt names the peer in `from`; a
     * group receipt names the group in `from` (or `to`) and the
     * requesting member in `participant` — the member is the peer
     * whose charge/refund bookkeeping serialises, so the member
     * keys the chain, with the group as the fallback when no member
     * is named. A receipt with no usable address at all shares the
     * overflow chain.
     */
    retryChainKeyOf(node) {
        const fromAttr = this.pinnedCleanAttr(node, 'from');
        const toAttr = this.pinnedCleanAttr(node, 'to');
        const participant = this.pinnedCleanAttr(node, 'participant');
        const groupJid = [toAttr, fromAttr].find((jid) => jid !== undefined && (0, identity_js_1.classifyAddress)(jid) === 'group');
        if (groupJid !== undefined) {
            // The member keys the chain (HB-885 addendum 3): on the
            // direct group form the member is named ONLY in `from`
            // (the group sits in `to`), so falling back to the
            // group whenever `participant` is absent put EVERY
            // member of the group on one shared chain — one
            // member's 500-deep backlog dropped another member's
            // receipt at the shared cap. Mirror the handler:
            // participant, else a non-group `from`, else the group.
            const member = participant ?? (fromAttr !== undefined && fromAttr !== groupJid ? fromAttr : undefined);
            // The key is canonicalised (HB-885 addendum 4), like
            // every other piece of retry bookkeeping: the raw form
            // split one member's receipts across two chains
            // whenever they arrived under both linked address
            // forms, and the two handlers' charge/restore pairs
            // then raced on the canonical counter.
            return member !== undefined ? this.canonicalPeerId(member) : groupJid;
        }
        const peer = fromAttr ?? toAttr;
        // HB-1045 addendum 3: the 1:1 chain keys on the bare
        // canonical peer name, like the group branch above —
        // the full canonical JID kept a companion's device
        // spelling whenever the link was unlearned, splitting
        // one peer's receipts across two chains whose
        // charge/restore pairs then raced.
        return peer !== undefined ? this.canonicalPeerId(peer) : undefined;
    }
    /**
     * Queue one retry receipt on its peer's chain (HB-885
     * addendum 1): receipts from the same peer run strictly in
     * arrival order (the HB-614 addendum 5 atomicity), receipts
     * from other peers are never delayed behind this peer's
     * backlog. A peer whose chain is at its depth cap has the
     * receipt dropped observably; peers arriving while the chain
     * map itself is at budget share the overflow chain, exactly
     * like the receive queues (HB-540 / HB-742) — and the shared
     * overflow chain itself is capped at the same depth, with the
     * same observable drop (HB-885 addendum 2).
     */
    // HB-1035 addendum 10: returns the receipt's processing
    // promise — ACK_DECLINED on overflow/disposed/generation
    // drops so the core ack is declined and the server redelivers.
    enqueueRetryReceipt(node) {
        const key = this.retryChainKeyOf(node);
        let entry = key !== undefined ? this.retryReceiptChains.get(key) : undefined;
        let isOverflow = false;
        // HB-698 addendum 27: an entry minted by an older
        // generation is detached — receipts still queued on
        // it are dropped by the generation check below, and
        // a fresh receipt takes a fresh entry instead of
        // queueing behind the stale tail.
        if (entry !== undefined && entry.generation !== this.generation) {
            entry = undefined;
        }
        if (entry === undefined) {
            if (key !== undefined && this.retryReceiptChains.size < MAX_RETRY_RECEIPT_CHAINS) {
                entry = { tail: Promise.resolve(), pending: 0, generation: this.generation };
                this.retryReceiptChains.set(key, entry);
            }
            else {
                if (this.overflowRetryChain === undefined || this.overflowRetryChain.generation !== this.generation) {
                    this.overflowRetryChain = { tail: Promise.resolve(), pending: 0, generation: this.generation };
                }
                entry = this.overflowRetryChain;
                isOverflow = true;
            }
        }
        // The depth cap applies to the overflow chain exactly as to
        // a per-peer chain (HB-885 addendum 2): the overflow chain
        // is the one queue the addendum 1 fix left unbounded — an
        // address-less receipt, or one from the 1001st peer while
        // the chain map is full, queued there without limit and
        // without a signal. The receive path's overflow queue
        // (HB-742) caps its overflow the same way; this mirrors it.
        if (entry.pending >= MAX_RETRY_RECEIPTS_PER_PEER) {
            // HB-982 addendum 53: capped identifiers only (the
            // receive-queue overflow shape above).
            const chatId = this.pinnedCleanAttr(node, 'from') ?? '';
            const id = this.pinnedCleanAttr(node, 'id') ?? '';
            this.busEmit('messages.retry-receipt-overflow', { chatId, id, code: 'messages/retry-receipt-queue-full' });
            return Promise.resolve(client_js_1.ACK_DECLINED);
        }
        const chainEntry = entry;
        chainEntry.pending += 1;
        const processed = chainEntry.tail
            .then(async () => {
            // HB-698 addendum 8: a receipt queued before
            // dispose() must not run its handler afterwards —
            // the handler emits on the shared bus, so a dead
            // service would announce receipt outcomes it no
            // longer owns. The head check inside
            // handleRetryReceipt is the second line.
            // HB-698 addendum 27: after a dispose+RESTART
            // `disposed` is false again, so the entry's
            // generation is what tells a stale queued
            // receipt from a live one.
            if (this.disposed || chainEntry.generation !== this.generation) {
                return client_js_1.ACK_DECLINED;
            }
            // HB-885 addendum 5: one hop of the chain is
            // time-bounded — a handler awaiting a store
            // lookup (or a provider call) that never
            // settles wedged every later receipt from
            // this peer behind it forever. On expiry the
            // hop reports receipt-failed and declines
            // the ack, so the server redelivers the
            // receipt and the chain moves on; the
            // bounded store lookup inside the handler
            // unwinds the abandoned frame at the same
            // horizon, and its generation checks keep
            // a late settlement from acting twice.
            try {
                await this.withServiceTimeout(this.handleRetryReceipt(node), () => new errors_js_1.KernelError('messages/retry-receipt-timeout', `the retry receipt handler did not settle within ${this.lockTimeoutMs}ms`, {
                    timeoutMs: this.lockTimeoutMs
                }));
            }
            catch (err) {
                if (isKernelErrorValue(err) && (0, safe_render_js_1.safeErrorCode)(err) === 'messages/retry-receipt-timeout') {
                    if (!this.disposed && chainEntry.generation === this.generation) {
                        this.busEmit('messages.receipt-failed', {
                            chatId: this.pinnedCleanAttr(node, 'from') ?? '',
                            id: this.pinnedCleanAttr(node, 'id') ?? '',
                            code: 'messages/retry-receipt-timeout'
                        });
                    }
                    return client_js_1.ACK_DECLINED;
                }
                throw err;
            }
            return this.disposed || chainEntry.generation !== this.generation ? client_js_1.ACK_DECLINED : undefined;
        })
            .catch(() => undefined);
        chainEntry.tail = processed.then(() => {
            chainEntry.pending -= 1;
            if (!isOverflow && chainEntry.pending <= 0 && key !== undefined && this.retryReceiptChains.get(key) === chainEntry) {
                this.retryReceiptChains.delete(key);
            }
        });
        return processed;
    }
    async handleRetryReceipt(node) {
        const handlerGeneration = this.generation;
        // HB-698 addendum 8: the handler emits on the shared bus
        // (receipt updates, media updates, failure events) and
        // injects peer bundles, none of which a disposed service
        // may do — a receipt that was already queued on the chain
        // when dispose() landed is dropped whole. No frame leaves
        // either way: the send paths were already disposed-guarded,
        // so the harm was the post-dispose emits themselves.
        if (this.disposed) {
            return;
        }
        const receiptType = this.pinnedAttr(node, 'type');
        if (receiptType === 'mediaretry') {
            this.emitMediaRetryUpdate(node);
            return;
        }
        if (receiptType !== 'retry') {
            this.emitReceiptUpdate(node);
            return;
        }
        const toAttr = this.pinnedCleanAttr(node, 'to');
        const fromAttr = this.pinnedCleanAttr(node, 'from');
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
        const messageId = this.pinnedCleanAttr(node, 'id');
        // HB-614 addendum 15: the 1:1 branch is for user peers
        // only. A retry receipt naming a channel, a broadcast
        // or a foreign domain fell into it and injected its
        // bundle under the domain-stripped ghost peer id before
        // the store lookup could miss. Drop it observably,
        // with no injection and no re-send.
        if (fromAttr !== undefined && !isDigitUserAddress(fromAttr) && !isInteropChatAddress(fromAttr)) {
            this.busEmit('messages.retry-not-found', {
                chatId: peerChat ?? fromAttr,
                messageId: messageId ?? '',
                reason: 'not-in-store'
            });
            return;
        }
        if (peerChat === undefined) {
            // HB-1018: a blank or whitespace/control-bearing
            // `from` names no chat at all, so the receipt surfaces
            // nothing — emitting retry-not-found under an empty
            // chatId would announce a ghost peer, the receive-path
            // mirror of the whitespace-identity rejection. The
            // HB-811 observable-drop rule below applies only when
            // a real chat exists to attribute the drop to.
            return;
        }
        if (messageId === undefined) {
            // HB-811 addendum 2: a whitespace/control-bearing
            // id from a real peer used to return silently — no
            // frame, no event. The drop is observable like every
            // other unanswerable retry receipt, under that peer.
            this.busEmit('messages.retry-not-found', {
                chatId: peerChat,
                messageId: '',
                reason: 'not-in-store'
            });
            return;
        }
        // A retry receipt from OURSELVES is dropped whole
        // (HB-684 addendum 3): the 1:1 branch had no self guard,
        // so a companion's retry receipt naming us was processed
        // as a peer request — its bundle injected under OUR OWN
        // peer id, creating a signal session with ourselves that
        // no legitimate path ever builds (the send side refuses
        // one outright, HB-790 addendum 3), spending bundle
        // budget and drawing a false retry-not-found. The
        // recognition is form-blind, like the message path's
        // fromSelf guard: our PN and LID forms are both us.
        if (fromAttr !== undefined && this.isSelfAddress(fromAttr)) {
            return;
        }
        // The receipt may carry the peer's fresh session bundle
        // (HB-614): a `<keys>` + `<registration>` the peer stamped
        // because ITS session is gone. The bundle is parsed now and
        // injected below, BEFORE any re-send (HB-614 addendum 1):
        // the ids peers ask about most — sender-key distribution
        // ids — are never in the store, so a bundle carried by a
        // receipt whose id misses the store is still injected (that
        // is the session material later traffic, above all group
        // distributions, needs). A malformed or engine-rejected
        // bundle is ignored and the existing path runs; parsing and
        // injection never throw out of this handler.
        //
        // Whether the injection is CHARGED to the per-peer budget
        // depends on how answerable the receipt is (HB-614
        // addenda 7–8): a receipt that leads nowhere (unknown id,
        // or a re-send cap already spent) is exactly the flood the
        // budget bounds, so its injection stays charged and capped.
        // A receipt that WILL be answered with a re-send is a
        // legitimate recovery — its injection is never refused for
        // a spent budget (an exhausted budget used to reject the
        // fresh bundle of exactly the recovery that needed it), and
        // a counted unit is returned when that re-send succeeds, so
        // successful recoveries never drain the budget over a long
        // service lifetime either.
        const bundle = this.parseRetryReceiptBundle(node);
        const bundlePeerKey = (0, exports.peerIdFromJid)(peerChat);
        // HB-1045: the injection budget stays keyed by the bare
        // peer name (a flood bound per peer account), but the
        // bundle itself rebuilds the REQUESTING device's session
        // — injecting it under the bare name rebuilt the primary
        // device's slot while the re-send below encrypted for
        // the device that asked. The device is read from the
        // receipt's `from`, which canonicalisation stripped.
        const bundleSessionPeerId = this.canonicalSessionPeerId(fromAttr ?? peerChat);
        let bundleInjected = false;
        let bundleCounted = false;
        const injectBundle = async (counted) => {
            // Disposal during the store lookup (HB-698 addendum 16):
            // the disposed check sat after the injection, so a dead
            // service still rebuilt the peer session via X3DH.
            if (this.disposed || handlerGeneration !== this.generation) {
                return;
            }
            if (bundle === undefined) {
                return;
            }
            if (counted && !this.tryConsumeBundleInjection(bundlePeerKey)) {
                return;
            }
            try {
                await this.signal.processPeerBundle(bundleSessionPeerId, bundle);
                bundleInjected = true;
                bundleCounted = counted;
            }
            catch {
                bundleInjected = false;
            }
        };
        // The store lookup is guarded (HB-703): a host store whose
        // get() throws (locked DB, IO failure) used to be swallowed
        // by the receipt dispatcher's catch-all AFTER the cap below
        // had already been charged — five such receipts burned the
        // whole budget in silence and the sixth was answered with a
        // misleading 'retry-limit' for a message that IS in the
        // store. A store failure is reported on its own event, the
        // cap is not charged, and the receipt stays answerable once
        // the store recovers.
        let stored;
        // The chat the record was actually found under: normally the
        // canonical peer chat, but a record written BEFORE the
        // LID<->PN link was learned sits under the form in use at
        // send time (HB-549 addendum 5) — canonicalising the lookup
        // alone misses it once the link lands, so the linked
        // alternate form is consulted on a canonical miss before
        // the receipt is answered not-in-store.
        let storedChat = peerChat;
        // Whether an inbound record sits under this id in any
        // spelling of the peer chat (HB-910 addendum 1).
        try {
            // The lookup consults every spelling of the peer chat
            // (HB-737 addendum 5): the canonical form, its linked
            // alternates, and the device-stripped form of each — a
            // record committed under the bare form must answer a
            // receipt that arrives from the device form, exactly as
            // the duplicate-id guard now consults the same space.
            const lookupChats = new Set([peerChat, ...this.alternateFormsOf(peerChat)]);
            for (const form of [...lookupChats]) {
                const bare = deviceStrippedJid(form);
                if (bare !== undefined) {
                    lookupChats.add(bare);
                }
            }
            for (const lookupChat of lookupChats) {
                // HB-885 addendum 5: bounded — one lookup that
                // never settles wedged this peer's whole
                // retry-receipt chain; the timeout takes the
                // store-failure path below (cap uncharged).
                const found = await this.storeGetBounded(lookupChat, messageId);
                if (found === undefined) {
                    continue;
                }
                // HB-910 addendum 2: the scan must not stop at an
                // inbound record when another spelling of the peer
                // chat still holds our outbound record for the same
                // id — a receipt names OUR message (HB-694), so the
                // scan keeps going until a fromMe record turns up.
                // An inbound record is kept only as the fallback:
                // when no outbound record exists under any
                // spelling, the receipt is still answered
                // not-in-store below.
                if (found.fromMe) {
                    stored = found;
                    storedChat = lookupChat;
                    break;
                }
                if (stored === undefined) {
                    stored = found;
                    storedChat = lookupChat;
                }
            }
        }
        catch (err) {
            // HB-698 addendum 24: disposal during the lookup await
            // must not let a dead service announce the store failure.
            if (!this.disposed && handlerGeneration === this.generation) {
                this.busEmit('messages.retry-store-failed', { chatId: peerChat, messageId, code: errorCodeOf(err) });
            }
            return;
        }
        // HB-698 addendum 27: a dispose+restart during the
        // lookup leaves `disposed` false again — only the
        // generation snapshot tells this handler it belongs
        // to a dead generation. Nothing past here (cap
        // charge, injection, re-send, emits) may run for it.
        if (this.disposed || handlerGeneration !== this.generation) {
            return;
        }
        if (stored === undefined || !stored.fromMe) {
            // The store holds inbound and outbound messages in one
            // per-chat namespace, but a retry receipt may only be
            // answered for a message WE sent (MS-001 / HB-533 facet):
            // an id that names an INBOUND message is treated exactly
            // like an unknown id, never reflected back to the peer as
            // our own outbound message under the same id. That is
            // the inbound-ONLY case: when our outbound record
            // coexists under the same id (HB-910 addendum 1), the
            // receipt still names OUR message — a peer never asks
            // us to re-send a message it authored — so it is
            // answered from the outbound record below (HB-694 pins
            // the re-send). The fromMe check alone decides.
            //
            // This answer is given BEFORE the cap is charged
            // (HB-810): the charge used to run first, so five
            // receipts for an unknown id burned the whole re-send
            // budget and a real send that later reused the id was
            // refused 'retry-limit' without ever being re-sent.
            // The group branch always gated before charging; the
            // 1:1 branch now mirrors it. A bundle this receipt
            // carried is still injected first (addendum 1) — under
            // the budget, charged and capped (addendum 6): an
            // unanswerable receipt is precisely the flood the
            // budget exists to bound.
            await injectBundle(true);
            // Disposal may have landed during the injection
            // (HB-698 addendum 13): a dead service does not
            // announce receipt outcomes on the shared bus.
            if (this.disposed || handlerGeneration !== this.generation) {
                return;
            }
            this.busEmit('messages.retry-not-found', { chatId: peerChat, messageId, reason: 'not-in-store' });
            return;
        }
        // HB-1018 addendum 50: structured retry key, like the
        // dedup keys — ':' inside a component must not alias.
        // HB-1045 addendum 3: the cap keys on the bare
        // canonical peer name (canonicalPeerId), not the
        // peer chat spelling — a companion-form receipt and
        // a primary-form receipt for one message each drew
        // their own re-send budget (2x frames) and split the
        // HB-905 base-key snapshot, delaying the stale-
        // session reset until both budgets drained. The
        // re-send target below stays device-spelled
        // (withDeviceOfJid); only the bookkeeping unifies.
        const retryKey = JSON.stringify([this.canonicalPeerId(fromAttr ?? peerChat), messageId]);
        const retryCountBefore = this.retryCountOf(retryKey);
        const retryCount = retryCountBefore + 1;
        this.setRetryCount(retryKey, retryCount);
        if (retryCount > MAX_MESSAGE_RETRY_RESENDS) {
            // The loop is over: if the stored base key never
            // changed since the check retry (HB-905), the
            // session behind these re-sends never rebuilt — reset
            // it now, so the next message to this peer starts
            // fresh instead of re-using the diverged ratchet.
            // (Resetting earlier would have failed the remaining
            // re-sends with 'no-session' — v3 never fetches a
            // bundle on the send path — so the reset waits for
            // the cap; see the note above the snapshot call.)
            await this.resetPeerOnStaleBaseKey(retryKey, bundleSessionPeerId, handlerGeneration, node);
            // Disposal during the reset await (HB-698 addendum 15):
            // this was the one branch of the handler whose emit had
            // no post-await check.
            if (this.disposed || handlerGeneration !== this.generation) {
                // HB-698 addendum 30: the charge above is
                // restored on every disposed/generation return
                // past it — the rollback used to run only in
                // the re-send catch, so a disposal in this
                // window stranded the charge exactly like the
                // pre-frame failures the rollback exists for.
                this.restoreRetryCount(retryKey, retryCountBefore);
                return;
            }
            this.busEmit('messages.retry-not-found', { chatId: peerChat, messageId, reason: 'retry-limit' });
            return;
        }
        // Session-staleness checks that must run BEFORE the
        // re-send (HB-614 addendum 12): a bundle-less receipt
        // whose bare <registration> names a different
        // registration id than the stored session's proves the
        // peer reinstalled — the stale session is reset so the
        // re-send below fails with the correct 'no-session'
        // diagnosis instead of leaving under a session the peer
        // can no longer decrypt. Best-effort and evidence-gated;
        // see the helper. The base-key snapshot (HB-905) is
        // taken here, at the check retry — but the reset it
        // arms is DEFERRED to the retry-limit branch below:
        // v3's send path never fetches a bundle from the server,
        // so resetting mid-loop would fail every remaining
        // re-send of this message with 'no-session' and strand
        // the peer (HB-533 pins five re-sends, then
        // retry-limit). The reset lands exactly when the loop
        // is over anyway, so the NEXT message to this peer
        // starts from a fresh session instead of the diverged
        // ratchet.
        await this.resetPeerOnStaleRegistration(node, bundle, bundleSessionPeerId, handlerGeneration);
        await this.snapshotRetryBaseKey(retryKey, retryCount, bundleSessionPeerId, handlerGeneration, node);
        // Disposal may have landed during the staleness checks
        // (HB-698 addendum 13): the head check alone cannot see
        // it, and the handler must not run its remaining awaits —
        // above all the re-send and its failure emits — from a
        // dead service.
        if (this.disposed || handlerGeneration !== this.generation) {
            // HB-698 addendum 30: restore the cap charge —
            // no frame left, so this attempt spent nothing.
            this.restoreRetryCount(retryKey, retryCountBefore);
            return;
        }
        // The receipt will be answered: inject its bundle now, so
        // the re-send below runs under the rebuilt session. The
        // unit is charged when the budget has room; an exhausted
        // budget does not refuse a legitimate recovery
        // (HB-614 addendum 8).
        await injectBundle(this.bundleInjectionCountOf(bundlePeerKey) < MAX_RETRY_BUNDLE_INJECTIONS);
        if (this.disposed || handlerGeneration !== this.generation) {
            // HB-698 addendum 30: restore the cap charge and
            // refund a counted injection the dead generation
            // can no longer put to work.
            this.restoreRetryCount(retryKey, retryCountBefore);
            if (bundleInjected && bundleCounted) {
                this.refundBundleInjection(bundlePeerKey);
            }
            return;
        }
        // The re-send goes through send(), not sendWithRetry directly:
        // send() owns the per-chat lock, so a retry re-send is serialised
        // with any in-flight send to the same chat instead of jumping
        // the queue (spec Bagian 6). The stored envelope rides along,
        // so the re-send rebuilds the same view-once wrapper / secret /
        // label instead of degrading to a plain message (HB-533
        // addendum). The send is AWAITED inside the handler (HB-614
        // addendum 5): the handler itself is serialised on the
        // receipt chain, so awaiting here makes the cap charge above
        // and the refund in the catch below atomic with respect to
        // the next receipt — a fire-and-forget send let a burst of
        // receipts charge 0→N before the first refund ran, and the
        // blind snapshot restores then stranded the counter at N-1.
        // A failed re-send is still reported on the bus, never an
        // orphaned rejection.
        let resendSucceeded = false;
        // HB-1045: the re-send is encrypted for the device that
        // asked — the stored chat keeps the spelling the
        // original send used, so a retry from a companion device
        // re-spells the target with that device, and the
        // re-send encrypts under the session the injected
        // bundle just rebuilt instead of the primary's.
        const resendTarget = withDeviceOfJid(storedChat, fromAttr ?? storedChat);
        await this.send(resendTarget, stored.content, {
            messageId,
            retryResend: true,
            ...(stored.messageSecret !== undefined ? { messageSecret: stored.messageSecret } : {}),
            ...(stored.viewOnce !== undefined ? { viewOnce: stored.viewOnce } : {}),
            ...(stored.aiLabel !== undefined ? { aiLabel: stored.aiLabel } : {}),
            ...(stored.ephemeral !== undefined ? { ephemeral: stored.ephemeral } : {}),
            ...(stored.secureMetaServiceLabel !== undefined ? { secureMetaServiceLabel: stored.secureMetaServiceLabel } : {}),
            // HB-533 addendum 2: replay the persisted addressing,
            // shape and mention decisions with the envelope.
            ...(stored.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: stored.allowLidWhenPnUnknown } : {}),
            ...(stored.legacyInteractive !== undefined ? { legacyInteractive: stored.legacyInteractive } : {}),
            ...(stored.mentionFormat !== undefined ? { mentionFormat: stored.mentionFormat } : {}),
            // HB-1057: replay the fan-out decisions so the
            // re-send reaches the same devices and audience.
            ...(stored.peerDevices !== undefined ? { peerDevices: stored.peerDevices } : {}),
            ...(stored.ownDevices !== undefined ? { ownDevices: stored.ownDevices } : {}),
            ...(stored.statusAudience !== undefined ? { statusAudience: stored.statusAudience } : {})
        })
            .then(() => {
            resendSucceeded = true;
        })
            .catch((err) => {
            const code = errorCodeOf(err);
            // HB-614 addendum 18: a disposed refusal raised
            // AFTER the re-send's frame flushed is not a
            // pre-send failure — the re-send happened, so
            // its cap charge stands and no rollback runs.
            // The flushed marker on the error context is
            // the only thing that tells it from a dispose
            // that landed before any frame left.
            const flushedBeforeFailure = (0, safe_render_js_1.safeErrorContext)(err)['flushed'] === true;
            if (!flushedBeforeFailure && (isPreSendFailure(code) || err instanceof errors_js_1.SignalError || err instanceof errors_js_1.TransportError || err instanceof errors_js_1.SessionError)) {
                // The re-send never ran (HB-614 addendum 2): no frame
                // left — the per-chat lock timed out, the input or
                // addressing was refused, or there is no session to
                // encrypt under. A TransportError/SessionError from a
                // tracked send is likewise pre-frame (HB-614
                // addendum 4): the frame was never flushed, so a
                // transport outage must not burn the cap either. A SignalError is likewise pre-frame
                // (HB-614 addendum 3): the encrypt threw before any
                // frame left, so it rolls the cap back exactly like
                // the group branch already does — without this, five
                // receipts against a failing encrypt spent the whole
                // budget without one frame leaving. A cap is a budget
                // of re-sends that actually happened, so the charge is
                // rolled back and the dead-letter record this attempt
                // just made is dropped, for EVERY pre-send failure
                // class — the original HB-614 rollback covered only
                // no-session and left lock-timeout burning the whole
                // budget while the chat was merely busy.
                this.restoreRetryCount(retryKey, retryCountBefore);
                this.dropDeadLetter(storedChat, stored.content, code);
                // Disposal may have landed while the re-send was in
                // flight (HB-698 addendum 13): the rollback above is
                // internal bookkeeping, but a dead service announces
                // nothing on the shared bus.
                if (this.disposed || handlerGeneration !== this.generation) {
                    return;
                }
                if (code === 'messages/no-session' && !bundleInjected) {
                    // No session and no usable bundle (HB-614): the
                    // stored message stays resendable — a later
                    // receipt carrying a bundle can still be
                    // answered — and the unresolvable state is
                    // surfaced instead of a send failure.
                    this.busEmit('messages.retry-unresolvable', { chatId: peerChat, messageId, peerId: bundleSessionPeerId });
                    return;
                }
                this.busEmit('messages.receipt-failed', { chatId: peerChat, id: messageId, code });
                return;
            }
            if (!this.disposed && handlerGeneration === this.generation) {
                this.busEmit('messages.receipt-failed', { chatId: peerChat, id: messageId, code });
            }
        });
        if (resendSucceeded && bundleInjected && bundleCounted) {
            // The injection did its work (HB-614 addendum 7): the
            // re-send it enabled succeeded, so its budget unit is
            // returned — a peer whose session is rebuilt by
            // successful recoveries again and again must not run
            // dry over one long service lifetime.
            this.refundBundleInjection(bundlePeerKey);
        }
    }
    // ---- two-tier bookkeeping helpers (HB-825 / HB-826 / HB-609 add. 9 / HB-609 add. 10 / HB-614 add. 10) ----
    //
    // Every protected collection is read through both tiers and
    // written through the primary tier (clearing the evicted tier's
    // stale copy), so an entry a flood pushed out of the primary map
    // keeps its effect until the second tier also fills.
    /** Dedup membership across both tiers (HB-826). */
    dedupHas(key) {
        return this.dedup.has(key) || this.dedupEvicted.has(key);
    }
    /** Record a dedup key in the primary tier, superseding any evicted-tier copy. */
    dedupSet(key) {
        this.dedupEvicted.delete(key);
        this.dedup.set(key, true);
    }
    /** Mark dedup keys announced (HB-698 addendum 33): their upsert (or bot announce) has left. */
    markAnnounced(keys) {
        for (const key of keys) {
            this.announcedKeys.set(key, true);
        }
    }
    /**
     * Record an announce a post-commit dispose check is
     * about to skip (HB-698 addendum 33). A full announce
     * already marked announced is never re-owed; a
     * content-stage entry (upsert gone, hook skipped) is.
     */
    recordAnnounceOwed(entry) {
        if (entry.stage === 'full' && entry.keys.some((key) => this.announcedKeys.has(key))) {
            return;
        }
        for (const key of entry.keys) {
            this.announceOwed.set(key, entry);
        }
    }
    /**
     * Discharge an owed announce on the redelivery dedup
     * caught (HB-698 addendum 33): the committed record is
     * announced exactly as the original delivery would
     * have — receipt (when still owed), upsert, interop,
     * bot payload, reaction/delete, edit, content hook —
     * instead of the receipt-only swallow that lost the
     * message for the host. Returns true when an owed
     * entry governed this delivery. A bot payload already
     * attempted and still pending is left to
     * retryPendingBotMsmsg, which owns its receipt.
     */
    async dischargeAnnounceOwed(keys, botNode, botChatId) {
        let entry;
        for (const key of keys) {
            entry = this.announceOwed.get(key);
            if (entry !== undefined) {
                break;
            }
        }
        if (entry === undefined) {
            return false;
        }
        for (const key of entry.keys) {
            this.announceOwed.delete(key);
        }
        if (this.disposed) {
            this.recordAnnounceOwed(entry);
            return true;
        }
        const stored = entry.stored;
        const parsed = entry.parsed ?? { content: stored.content };
        if (entry.stage === 'content') {
            this.invokeOnContent({ message: stored, parsed });
            return true;
        }
        if (entry.kind === 'newsletter') {
            this.markAnnounced(entry.keys);
            this.busEmit('messages.upsert', { message: stored });
            this.announceInteropMessages([stored]);
            this.invokeOnContent({ message: stored, parsed });
            return true;
        }
        if (entry.kind === 'bot') {
            this.markAnnounced(entry.keys);
            if (!entry.fromSelf) {
                if (!entry.keys.some((key) => this.receipted.has(key))) {
                    this.sendReceipt(stored.chatId, stored.id, entry.sender, entry.groupOrBroadcast, entry.keys);
                }
                if (entry.botOutcome !== undefined && entry.botOutcome !== 'failed') {
                    this.announceBotMsmsg(entry.botOutcome, stored.chatId, stored.id, entry.sender);
                }
            }
            return true;
        }
        let botOutcome = entry.botOutcome;
        let botPending = false;
        let botDeferred = false;
        if (botNode !== undefined && botNode.content instanceof Uint8Array) {
            if (!entry.botAttempted) {
                botOutcome = await this.decryptBotMsmsg(botNode, botChatId, stored.id, entry.sender);
                if (this.disposed) {
                    this.recordAnnounceOwed({ ...entry, botAttempted: true, botOutcome });
                    return true;
                }
                botPending = this.botMessageSecret !== undefined && (botOutcome === undefined || botOutcome === 'failed');
                if (botPending) {
                    this.botPendingSenders.set(this.botPendingKeyOf(stored.chatId, entry.canonicalSender, stored.id), true);
                    try {
                        await this.storeUpsert(stored.chatId, { ...stored, botMsmsgPending: true });
                        // HB-1038 addendum 3: the flag rides the
                        // bare-form mirror slot too, as on the
                        // original delivery, so a bare-form
                        // redelivery finds the pending payload.
                        const bareStoredChat = deviceStrippedJid(stored.chatId);
                        if (bareStoredChat !== undefined) {
                            await this.storeUpsert(bareStoredChat, { ...stored, chatId: bareStoredChat, botMsmsgPending: true });
                        }
                    }
                    catch {
                        // The flag is best-effort durability, as
                        // on the original delivery.
                    }
                    if (this.disposed) {
                        this.recordAnnounceOwed({ ...entry, botAttempted: true, botOutcome });
                        return true;
                    }
                }
            }
            else {
                botPending = this.botMessageSecret !== undefined && (botOutcome === undefined || botOutcome === 'failed');
                botDeferred = botPending;
            }
        }
        this.markAnnounced(entry.keys);
        if (!entry.fromSelf && !botPending && !entry.keys.some((key) => this.receipted.has(key))) {
            this.sendReceipt(stored.chatId, stored.id, entry.sender, entry.groupOrBroadcast, entry.keys);
        }
        // HB-698 addendum 37: a history chunk committed in the
        // dispose window draws its hist_sync receipt and the
        // core resync trigger here, exactly as the original
        // delivery would have after its commit — the discharge
        // used to send only the delivery receipt and upsert,
        // and because it reported the announce discharged, the
        // dedup branch's hist_sync retry (gated on the history
        // commit marks this discharge never recorded) stayed
        // shut forever: the chunk sat committed with no sync
        // progress ack and no resync trigger. Own-device
        // history draws hist_sync too (HB-1035 addendum 14);
        // a bot-pending chunk waits for its payload, like its
        // delivery receipt above.
        if ('historySyncNotification' in parsed.content && !botPending) {
            this.sendHistSyncReceipt(stored.chatId, stored.id, entry.sender, entry.groupOrBroadcast, entry.keys);
            this.noteHistoryCommitted(entry.keys);
        }
        this.busEmit('messages.upsert', { message: stored });
        this.announceInteropMessages([stored]);
        // HB-684 addendum 4: the signal-kind discharge takes
        // the bot kind's fromSelf guard — an owed echo announce
        // upserts our own message but never announces its bot
        // payload as a peer's, and the announce names the
        // stored commit chat, not the redelivery's raw form.
        if (!entry.fromSelf && !botDeferred && botOutcome !== undefined && botOutcome !== 'failed') {
            this.announceBotMsmsg(botOutcome, stored.chatId, stored.id, entry.sender);
        }
        if ('reaction' in parsed.content) {
            const reaction = parsed.content.reaction;
            if (this.reactionKeyBound(reaction.key, stored.chatId, entry.sender, entry.canonicalSender, entry.groupOrBroadcast)) {
                this.emitService('messages.reaction', { reactions: [{ key: reaction.key, text: reaction.text }] });
            }
        }
        if ('delete' in parsed.content) {
            const deletion = parsed.content.delete;
            if (this.deleteKeyBound(deletion.key, stored.chatId, entry.sender, entry.canonicalSender, entry.groupOrBroadcast, entry.fromSelf)) {
                this.emitService('messages.delete', { keys: [deletion.key] });
            }
        }
        await this.processEncryptedEdit(parsed, stored, entry.sender);
        if (this.disposed) {
            this.recordAnnounceOwed({ ...entry, stage: 'content', botAttempted: true, botOutcome });
            return true;
        }
        this.invokeOnContent({ message: stored, parsed });
        return true;
    }
    /** Parse-failure record membership across both tiers (HB-609 addendum 9). */
    parseFailedHas(key) {
        return this.parseFailedIds.has(key) || this.parseFailedIdsEvicted.has(key);
    }
    /** Record a parse-failed id in the primary tier, superseding any evicted-tier copy. */
    parseFailedSet(key) {
        this.parseFailedIdsEvicted.delete(key);
        this.parseFailedIds.set(key, true);
    }
    /** Commit-failure record membership across both tiers (HB-609 addendum 10). */
    commitFailedHas(key) {
        return this.commitFailedIds.has(key) || this.commitFailedIdsEvicted.has(key);
    }
    /** Record a commit-failed id in the primary tier, superseding any evicted-tier copy. */
    commitFailedSet(key) {
        this.commitFailedIdsEvicted.delete(key);
        this.commitFailedIds.set(key, true);
    }
    /** Timed-out record membership across both tiers (HB-609 addendum 5 facet 2). */
    timedOutHas(key) {
        return this.timedOutIds.has(key) || this.timedOutIdsEvicted.has(key);
    }
    /** Record a timed-out id in the primary tier, superseding any evicted-tier copy. */
    timedOutSet(key) {
        this.timedOutIdsEvicted.delete(key);
        this.timedOutIds.set(key, true);
    }
    /** Decrypt-failure strike count across both tiers (HB-609 addendum 9). */
    decryptFailureCountOf(failureKey) {
        return this.decryptFailures.get(failureKey) ?? this.decryptFailuresEvicted.get(failureKey) ?? 0;
    }
    setDecryptFailureCount(failureKey, failures) {
        this.decryptFailuresEvicted.delete(failureKey);
        this.decryptFailures.set(failureKey, failures);
    }
    deleteDecryptFailureCount(failureKey) {
        this.decryptFailures.delete(failureKey);
        this.decryptFailuresEvicted.delete(failureKey);
    }
    /** MAC-failure persistence count across both tiers (HB-609 addendum 79). */
    macFailureCountOf(failureKey) {
        return this.macFailures.get(failureKey) ?? this.macFailuresEvicted.get(failureKey) ?? 0;
    }
    setMacFailureCount(failureKey, failures) {
        this.macFailuresEvicted.delete(failureKey);
        this.macFailures.set(failureKey, failures);
    }
    deleteMacFailureCount(failureKey) {
        this.macFailures.delete(failureKey);
        this.macFailuresEvicted.delete(failureKey);
    }
    /** Retry re-send count across both tiers (HB-825). */
    retryCountOf(retryKey) {
        return this.retryCounts.get(retryKey) ?? this.retryCountsEvicted.get(retryKey) ?? 0;
    }
    setRetryCount(retryKey, count) {
        this.retryCountsEvicted.delete(retryKey);
        this.retryCounts.set(retryKey, count);
    }
    deleteRetryCount(retryKey) {
        this.retryCounts.delete(retryKey);
        this.retryCountsEvicted.delete(retryKey);
    }
    /** Bundle-injection budget consumption across both tiers (HB-614 addendum 10). */
    bundleInjectionCountOf(peerKey) {
        return this.retryBundleInjections.get(peerKey) ?? this.retryBundleInjectionsEvicted.get(peerKey) ?? 0;
    }
    setBundleInjectionCount(peerKey, used) {
        this.retryBundleInjectionsEvicted.delete(peerKey);
        this.retryBundleInjections.set(peerKey, used);
    }
    deleteBundleInjectionCount(peerKey) {
        this.retryBundleInjections.delete(peerKey);
        this.retryBundleInjectionsEvicted.delete(peerKey);
    }
    /**
     * Return one bundle-injection budget unit to a peer (HB-614
     * addendum 7): a counted unit is returned when the re-send the
     * injection enabled SUCCEEDED, so a peer whose session keeps
     * being rebuilt by successful recoveries never runs dry over a
     * long service lifetime. Refunding also re-arms the exhaustion
     * announcement for the next episode.
     */
    refundBundleInjection(peerKey) {
        const used = this.bundleInjectionCountOf(peerKey);
        if (used <= 0) {
            return;
        }
        if (used === 1) {
            this.deleteBundleInjectionCount(peerKey);
        }
        else {
            this.setBundleInjectionCount(peerKey, used - 1);
        }
        this.bundleBudgetExhaustedNotified.delete(peerKey);
    }
    /**
     * Consume one bundle-injection budget unit for a peer (HB-614
     * addendum 6): true while the peer is under
     * MAX_RETRY_BUNDLE_INJECTIONS. The budget is deliberately
     * separate from the re-send cap — the addendum-1 rule (inject
     * before the store lookup, because distribution ids are never
     * in the store) still holds; what changes is that a flood of
     * bundle-carrying receipts can no longer rebuild the session
     * without bound. A refusal is announced once per episode
     * (HB-614 addendum 7).
     */
    tryConsumeBundleInjection(peerKey) {
        const used = this.bundleInjectionCountOf(peerKey);
        if (used >= MAX_RETRY_BUNDLE_INJECTIONS) {
            if (!this.bundleBudgetExhaustedNotified.has(peerKey)) {
                this.bundleBudgetExhaustedNotified.set(peerKey, true);
                this.busEmit('messages.retry-bundle-budget-exhausted', { peerId: peerKey });
            }
            return false;
        }
        this.setBundleInjectionCount(peerKey, used + 1);
        return true;
    }
    /** Undo one retry-cap charge (HB-614 addendum 2): restore the count a receipt held before it was charged. */
    restoreRetryCount(retryKey, countBefore) {
        if (countBefore > 0) {
            this.setRetryCount(retryKey, countBefore);
        }
        else {
            this.deleteRetryCount(retryKey);
        }
    }
    /**
     * The registration id a retry receipt stamps as a bare
     * `<registration>` child, outside any `<keys>` bundle
     * (HB-614 addendum 12): the peer's registration id as
     * big-endian bytes. Shape-guarded like the bundle parser —
     * any malformation answers undefined; this never throws.
     */
    parseRetryReceiptRegistrationId(node) {
        try {
            // HB-609 addendum 53: <registration> candidates are
            // tried in order until one lands in the domain — an
            // empty or malformed first candidate used to shadow
            // a valid second one and the stale session the
            // receipt proved was never reset.
            for (const registrationNode of nodeChildrenByTag(node, REGISTRATION_TAGS, 64, MAX_BUNDLE_CHILDREN_EXAMINED)) {
                // HB-974 addendum 8: the bare registration takes
                // the shared 1..16383 domain — a wider wire value
                // read as positive evidence of staleness and
                // reset a healthy session.
                const candidate = uintFromBytesBE(registrationNode.content);
                if (candidate !== undefined && candidate >= 1 && candidate <= 16383) {
                    return candidate;
                }
            }
            return undefined;
        }
        catch {
            return undefined;
        }
    }
    /**
     * Persist the group's delivery record as the provider's
     * holder snapshot (HB-1044 addendum 1): the record is the
     * departure-detection baseline, and keeping it only in
     * service memory meant a restart forgot every holder — a
     * member who left while the service was down was never
     * detected and kept decrypting under the unrotated chain.
     * The snapshot carries the chain key id, the current
     * holders and the previous chain's owed set, exactly the
     * record's shape. A provider without the surface resolves
     * through the no-op stand-in; a real persistence failure
     * propagates structured so the caller can fail closed.
     */
    async persistHoldersSnapshot(groupId) {
        const record = this.distributionDelivered.get(groupId);
        if (record === undefined) {
            return;
        }
        // The snapshot is captured now, at call time (HB-1044
        // addendum 6): the save below may wait behind an older
        // save on the group's chain, and it must still write
        // the record as of this call — reading the live record
        // when its turn came would let a later mutation ride
        // an earlier snapshot's place in the order.
        const snapshot = {
            keyId: record.keyId,
            holders: [...record.members],
            ...(record.previousMembers !== undefined ? { previousHolders: [...record.previousMembers] } : {})
        };
        const previous = this.holdersPersistChains.get(groupId) ?? Promise.resolve();
        const run = previous.then(async () => {
            try {
                await this.signal.saveGroupSenderKeyHolders?.(groupId, snapshot);
            }
            catch (err) {
                // HB-1044 addendum 5: the provider is a host
                // surface, and a raw throw from its save used
                // to escape send() uncoded and unretried after
                // the distribution had already succeeded. A
                // foreign throw is the transient store failure
                // the in-tree provider already reports coded,
                // so it takes the same code and the send
                // budget retries it; structured errors pass
                // through as themselves.
                // HB-1004 addendum 245: guarded — instanceof on
                // a revoked thrown value throws afresh inside
                // this catch.
                if (isKernelErrorValue(err)) {
                    throw err;
                }
                throw new errors_js_1.SignalError('store-failed', `failed to persist the group sender-key holders: ${safeErrorMessage(err)}`, {
                    chatId: groupId,
                    cause: safeErrorMessage(err)
                });
            }
        });
        const tail = run.catch(() => undefined);
        this.holdersPersistChains.set(groupId, tail);
        void tail.then(() => {
            if (this.holdersPersistChains.get(groupId) === tail) {
                this.holdersPersistChains.delete(groupId);
            }
        });
        await run;
    }
    /**
     * Hydrate the group's delivery record from the persisted
     * holder snapshot on first group use (HB-1044 addendum 1):
     * after a restart the in-memory record is empty, and the
     * snapshot is the only memory of who held the chain before
     * the restart — without it the shrink comparison in
     * ensureGroupDistributionLocked has no baseline and a
     * departure during downtime never rotates. The snapshot is
     * shape-validated here (the provider is host-supplied): a
     * malformed snapshot is a structured refusal, never a
     * silently trusted baseline. A transient load failure
     * answers no record and leaves the group unhydrated, so
     * the next group use retries the load.
     */
    async hydrateHoldersRecord(groupId, generations) {
        if (this.holdersHydrated.has(groupId)) {
            return this.distributionDelivered.get(groupId);
        }
        this.holdersHydrated.add(groupId);
        while (this.holdersHydrated.size > MAX_DISTRIBUTION_GROUPS) {
            const oldest = this.holdersHydrated.values().next().value;
            if (oldest === undefined || oldest === groupId) {
                break;
            }
            this.holdersHydrated.delete(oldest);
        }
        let snapshot;
        try {
            snapshot = await this.signal.loadGroupSenderKeyHolders?.(groupId);
        }
        catch (err) {
            if (errorCodeOf(err).startsWith('signal/corrupt')) {
                // HB-1044 addendum 2: the corrupt verdict must
                // not leave the group marked hydrated — the
                // next attempt would answer no baseline from
                // the memo and send under the unrotated chain
                // a departed member still holds. Unhydrated,
                // every attempt re-loads and refuses closed.
                this.holdersHydrated.delete(groupId);
                throw err;
            }
            this.holdersHydrated.delete(groupId);
            return undefined;
        }
        if (snapshot === undefined) {
            return undefined;
        }
        // A dispose+restart during the load must not let the
        // stale generation plant its baseline in the new one
        // (the HB-698 addendum 20 discipline at this site).
        if (this.disposed || generations.some((generation) => generation !== this.generation)) {
            this.holdersHydrated.delete(groupId);
            return undefined;
        }
        const validated = validatedHoldersSnapshot(snapshot);
        if (validated === undefined) {
            // HB-1044 addendum 2: the malformed-snapshot
            // refusal unhydrates too, exactly like the
            // corrupt-record path above.
            this.holdersHydrated.delete(groupId);
            throw new errors_js_1.KernelError('messages/invalid-holders-snapshot', 'the signal provider returned a malformed group holder snapshot; refusing to trust it as the departure-detection baseline', { chatId: groupId });
        }
        if (this.distributionDelivered.size >= MAX_DISTRIBUTION_GROUPS && !this.distributionDelivered.has(groupId)) {
            const oldest = this.distributionDelivered.keys().next().value;
            if (oldest !== undefined) {
                this.distributionDelivered.delete(oldest);
            }
        }
        const record = {
            keyId: validated.keyId,
            members: new Set(validated.holders),
            ...(validated.previousHolders !== undefined ? { previousMembers: new Set(validated.previousHolders) } : {})
        };
        pruneDistributionMembers(record.members);
        if (record.previousMembers !== undefined) {
            pruneDistributionMembers(record.previousMembers);
        }
        this.distributionDelivered.set(groupId, record);
        return record;
    }
    /**
     * Whether an alternate-form fallback slot may attempt a 1:1
     * decrypt (HB-1039 addendum 1): a pre-key message succeeding
     * in a slot that holds no session can only do so by
     * building a fresh session and TOFU-pinning the envelope
     * identity under that alternate form — exactly the
     * unverified pin write the fallback must never perform, and
     * the bypass that let a new identity slip past the
     * canonical slot's trust refusal. A slot that already holds
     * a session carries its own pin, so its trust check speaks
     * for the attempt and no new pin is written. Ratchet
     * messages never stage a pin, so they are ungated. Without
     * the introspection surface the slot's state cannot be
     * proven, and a pre-key fallback is refused outright.
     */
    async fallbackSlotMayDecrypt(peerId, encType) {
        if (encType !== 'pkmsg') {
            return true;
        }
        if (!this.peerSessionInfoAvailable) {
            return false;
        }
        return (await this.peerSessionInfoGuarded(peerId)) !== undefined;
    }
    /**
     * Read the stored session's introspection facts for a peer,
     * guarded (HB-614 addendum 12 / HB-905): a signal provider
     * that cannot answer (a throwing store read inside the
     * engine, an unconnected provider) degrades to "no evidence"
     * — the recovery checks below act only on positive evidence
     * of staleness, never on a failed read.
     */
    async peerSessionInfoGuarded(peerKey) {
        try {
            const info = await this.signal.peerSessionInfo(peerKey);
            // Shape-validated, not only throw-guarded (HB-1011
            // addendum 1): a malformed answer — a string
            // registration id from a host store, NaN, a negative or
            // fractional id, a non-string base key — passed both
            // mismatch checks and reset a healthy session on
            // non-evidence, against this guard's own positive-
            // evidence-only contract. Anything malformed is no
            // evidence.
            if (info === null || typeof info !== 'object' || Array.isArray(info)) {
                return undefined;
            }
            const { registrationId, baseKey } = info;
            // HB-974 addendum 8: the shared registration domain
            // is 1..16383 — an uncapped id (999999999) used to
            // pass as positive evidence and reset a healthy
            // session, and 0 is the no-evidence sentinel.
            if (!Number.isInteger(registrationId) || registrationId < 1 || registrationId > 16383) {
                return undefined;
            }
            // HB-982 addendum 76: the base key is retained in
            // the bounded retry snapshot map, so its length is
            // capped like every other retained identifier — a
            // multi-megabyte host string was accepted as
            // session evidence and held per snapshot entry.
            // The in-tree engine reports a 44-character base64
            // key; the shared identifier cap leaves every
            // honest encoding room.
            if (typeof baseKey !== 'string' || baseKey.length === 0 || baseKey.length > MAX_CLEAN_ATTR_LENGTH) {
                return undefined;
            }
            return { registrationId: registrationId, baseKey };
        }
        catch {
            return undefined;
        }
    }
    /**
     * Every session slot a retry receipt's evidence speaks for
     * (HB-1045): the canonical per-device slot, its legacy bare
     * name, and the peer's alternate address forms at the
     * receipt sender's device (per-device slot + legacy name
     * each). HB-1045 addendum 1 widened the stale-registration
     * reset to this set — a session established under the linked
     * LID form sat outside the canonical+legacy pair and kept
     * serving re-sends after the reset. HB-1045 addendum 2 puts
     * the base-key snapshot/reset on the same set: a session
     * living only in the alternate-form slot was never
     * snapshotted, so the stuck-ratchet guard never reset it.
     * The requester is named the way the group branch names it
     * (participant, else from); other devices of the account
     * keep their own evidence and are not condemned by this
     * device's receipt.
     */
    sessionCandidatesFor(peerKey, node) {
        const candidateSet = new Set([peerKey, peerKey.replace(/\.\d+$/, '')]);
        const requesterJid = this.pinnedCleanAttr(node, 'participant') ?? this.pinnedCleanAttr(node, 'from');
        if (requesterJid !== undefined) {
            const requesterDevice = deviceIndexOf(requesterJid);
            const formNames = new Set([(0, exports.peerIdFromJid)(requesterJid), this.canonicalPeerId(requesterJid)]);
            for (const form of this.alternateFormsOf(requesterJid)) {
                formNames.add((0, exports.peerIdFromJid)(form));
            }
            for (const name of formNames) {
                candidateSet.add(sessionPeerIdOfName(name, requesterDevice));
                candidateSet.add(legacySessionPeerIdOfName(name));
            }
        }
        return [...candidateSet];
    }
    /**
     * Reset a peer's stored session when a bundle-less retry
     * receipt proves it stale (HB-614 addendum 12): the receipt
     * carries a bare `<registration>` — the peer reinstalled and
     * stamps its NEW registration id — while the session we hold
     * was established under a DIFFERENT, non-zero one. The donor
     * behaviour is deleteSession on exactly this mismatch; the
     * reset here is the v3 equivalent (session + identity pin,
     * HB-570). A receipt WITH a bundle never reaches this check:
     * the bundle path rebuilds the session itself. A stored
     * registration of 0 (or no stored session at all) is no
     * evidence — nothing is reset. The reset is best-effort: if
     * it fails, the stale session stays and the caller's re-send
     * runs under it exactly as before, so a broken reset surface
     * never becomes a new failure mode for the receipt path.
     *
     * Deleting alone would lock the peer out (the architecture
     * note on the entry): this service's send path never fetches
     * a bundle from the server, so the re-send after a successful
     * reset fails 'messages/no-session' — which the callers
     * already roll back (the cap charge is restored) and surface
     * as 'messages.retry-unresolvable', the correct diagnosis:
     * the session is now CLEAN, and the next receipt the peer
     * sends — carrying the bundle its reinstall minted — is
     * answered by injecting that bundle and re-sending under the
     * rebuilt session.
     */
    async resetPeerOnStaleRegistration(node, bundle, peerKey, handlerGeneration) {
        if (bundle !== undefined) {
            return;
        }
        const receiptRegistrationId = this.parseRetryReceiptRegistrationId(node);
        if (receiptRegistrationId === undefined || receiptRegistrationId === 0) {
            return;
        }
        // HB-1045: the registration-change evidence condemns the
        // peer's session identity as a whole, not one slot — a
        // pre-fix store may hold the session only under the
        // legacy bare-name candidate, and resetting just the
        // per-device slot would let the encrypt fallback
        // resurrect the stale legacy session for the re-send
        // (HB-614 addendum 13: no re-send under the stale
        // session). When any candidate's stored registration
        // disagrees with the receipt, every candidate is reset
        // (resetting a slot with no session is a no-op delete).
        const candidates = this.sessionCandidatesFor(peerKey, node);
        let stale = false;
        for (const candidate of candidates) {
            const info = await this.peerSessionInfoGuarded(candidate);
            if (info !== undefined && info.registrationId !== 0 && info.registrationId !== receiptRegistrationId) {
                stale = true;
            }
        }
        if (!stale) {
            return;
        }
        // HB-698 addendum 30: the staleness helpers take the
        // handler's generation snapshot — checking `disposed`
        // alone let a dispose+restart landing during the
        // session-info await revive the check, so a handler
        // from a dead generation started resetPeer (and the
        // base-key snapshot below) inside the new generation.
        if (this.disposed || handlerGeneration !== this.generation) {
            return;
        }
        for (const candidate of candidates) {
            try {
                await this.signal.resetPeer(candidate);
            }
            catch {
                // Best-effort, per the contract above.
            }
        }
    }
    /**
     * The base-key collision guard for 1:1 retry receipts
     * (HB-905): at BASE_KEY_CHECK_RETRY the stored session's base
     * key is snapshotted for this (peer, message) series; at
     * every higher count the current base key is compared — a
     * peer whose session was genuinely rebuilt in the meantime
     * answers under a NEW base key, so a snapshot that still
     * matches proves the ratchet never moved and every re-send
     * went out under the same broken session state. The session
     * is reset (and the snapshot dropped) so the NEXT retry can
     * rebuild it — the current re-send still runs, exactly as
     * the donor's deleteSession lets its own flow continue. A
     * missing session or an unreadable record is no evidence and
     * never resets.
     */
    /**
     * Snapshot the stored session's base key at the check retry
     * (HB-905, `BASE_KEY_CHECK_RETRY = 2` — the donor's check
     * point): the reset itself is deferred to the retry-limit
     * branch, but the evidence must be captured while the loop
     * is still running — by the time the cap is spent the
     * session may already be gone and there is nothing left to
     * compare. A missing session reads as "no evidence" and
     * snapshots nothing; this never throws.
     */
    async snapshotRetryBaseKey(retryKey, retryCount, peerKey, handlerGeneration, node) {
        if (retryCount !== BASE_KEY_CHECK_RETRY) {
            return;
        }
        // HB-1045: snapshot every session candidate (per-device
        // slot + legacy bare name) — a pre-fix store may hold
        // the session only under the legacy candidate, and
        // snapshotting just the per-device slot would leave
        // the stuck-ratchet evidence unobserved. Addendum 2:
        // the candidate set is the stale-registration reset's
        // own — a session living only in the alternate-form
        // slot was never snapshotted, so the limit branch had
        // no evidence to reset it with.
        const candidates = this.sessionCandidatesFor(peerKey, node);
        const snapshots = [];
        for (const candidate of candidates) {
            const info = await this.peerSessionInfoGuarded(candidate);
            if (info !== undefined) {
                snapshots.push([candidate, info.baseKey]);
            }
        }
        if (snapshots.length === 0) {
            return;
        }
        // HB-698 addendum 30: a snapshot taken by a dead
        // generation would arm the new generation's limit
        // branch on evidence it never gathered.
        if (this.disposed || handlerGeneration !== this.generation) {
            return;
        }
        for (const [candidate, baseKey] of snapshots) {
            this.retryBaseKeySnapshots.set(`${retryKey}\n${candidate}`, baseKey);
        }
    }
    /**
     * Reset a session whose stored base key never changed across
     * the retry loop (HB-905, deferred form): called only from
     * the retry-limit branch, when the loop is over and no
     * further re-send of this message will run. A snapshot that
     * equals the current base key proves the ratchet never
     * rebuilt across the whole series — the session is reset so
     * the next message starts fresh; a changed base key, or no
     * snapshot at all, means the session did rebuild (or was
     * never observed stuck) and nothing is reset. The snapshot
     * is deleted either way — one reset per loop, never more.
     * Best-effort: a reset that throws leaves the session as
     * it was.
     */
    async resetPeerOnStaleBaseKey(retryKey, peerKey, handlerGeneration, node) {
        // HB-698 addendum 30: a dead generation neither resets
        // nor consumes the snapshot — deleting it here would
        // spend the evidence the live generation's limit
        // branch still needs.
        if (this.disposed || handlerGeneration !== this.generation) {
            return;
        }
        // HB-1045: each candidate's snapshot is spent either
        // way; a candidate whose base key never moved is reset.
        // Addendum 2: the candidates are the shared
        // sessionCandidatesFor set, alternate forms included.
        const candidates = this.sessionCandidatesFor(peerKey, node);
        const stuck = [];
        for (const candidate of candidates) {
            const snapshot = this.retryBaseKeySnapshots.get(`${retryKey}\n${candidate}`);
            this.retryBaseKeySnapshots.delete(`${retryKey}\n${candidate}`);
            if (snapshot === undefined) {
                continue;
            }
            const info = await this.peerSessionInfoGuarded(candidate);
            if (info !== undefined && info.baseKey === snapshot) {
                stuck.push(candidate);
            }
        }
        if (stuck.length === 0) {
            return;
        }
        if (this.disposed || handlerGeneration !== this.generation) {
            return;
        }
        for (const candidate of stuck) {
            try {
                await this.signal.resetPeer(candidate);
            }
            catch {
                // Best-effort: the loop is over either way.
            }
        }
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
            const children = nodeChildrenByTag(node, BUNDLE_TAGS, 64, MAX_BUNDLE_CHILDREN_EXAMINED);
            // HB-609 addendum 46: same-tag candidates are tried
            // in order until one parses whole — a malformed
            // first <keys> (or <registration>, <identity>,
            // <skey>, <prekey>) used to shadow a valid second
            // one and the receipt fell through bundle-less.
            const registrationId = (() => {
                for (const registrationNode of children.filter((child) => child.tag === 'registration')) {
                    const candidate = uintFromBytesBE(registrationNode.content);
                    // HB-614 addendum 13: the engine caps
                    // registration ids at 16383; a wider wire
                    // value parsed here built a bundle the
                    // engine refused only after it had
                    // suppressed the stale-registration reset
                    // and burned injection budget. Reject at
                    // parse time so the receipt is treated as
                    // bundle-less, exactly like a bare
                    // registration mismatch.
                    // HB-974 addendum 8: the shared domain is
                    // 1..16383 — a 0 registration built a
                    // bundle that injected a session under
                    // the no-registration sentinel.
                    if (candidate !== undefined && candidate >= 1 && candidate <= 16383) {
                        return candidate;
                    }
                }
                return undefined;
            })();
            if (registrationId === undefined) {
                return undefined;
            }
            for (const keysNode of children.filter((child) => child.tag === 'keys')) {
                const bundle = this.parseRetryReceiptKeys(keysNode, registrationId);
                if (bundle !== undefined) {
                    return bundle;
                }
            }
            return undefined;
        }
        catch {
            return undefined;
        }
    }
    /** One <keys> candidate of a retry-receipt bundle; undefined when this candidate does not parse whole (HB-609 addendum 46). */
    parseRetryReceiptKeys(keysNode, registrationId) {
        const keysChildren = nodeChildrenByTag(keysNode, BUNDLE_KEYS_TAGS, 64, MAX_BUNDLE_CHILDREN_EXAMINED);
        // HB-614 addendum 17: the type must be stated as
        // exactly [5] — an empty or non-bytes <type> stated
        // nothing and was ignored, and a multi-byte value
        // starting with 5 passed on its first byte; both
        // built bundles the engine refused after the
        // injection budget was spent. A candidate stating
        // exactly [5] validates the bundle (same-tag
        // candidate discipline); no such candidate, no bundle.
        const typeOk = keysChildren.some((child) => child.tag === 'type' && child.content instanceof Uint8Array && actualByteLength(child.content) === 1 && child.content[0] === 5);
        if (!typeOk) {
            return undefined;
        }
        let identityKey;
        for (const identityNode of keysChildren.filter((child) => child.tag === 'identity')) {
            identityKey = prefixedKeyBytes(identityNode.content);
            if (identityKey !== undefined) {
                break;
            }
        }
        if (identityKey === undefined) {
            return undefined;
        }
        // HB-609 addendum 50: the same-tag discipline reaches
        // INSIDE an <skey>/<prekey> candidate — its id/value/
        // signature children are tried in order until one of
        // each passes shape, so a malformed first <id> no
        // longer shadows a valid second one.
        const firstValidId = (children) => {
            for (const idNode of children.filter((child) => child.tag === 'id')) {
                const candidate = uintFromBytesBE(idNode.content);
                if (candidate !== undefined && isKeyId(candidate)) {
                    return candidate;
                }
            }
            return undefined;
        };
        const firstValidKeyValue = (children) => {
            for (const valueNode of children.filter((child) => child.tag === 'value')) {
                const candidate = prefixedKeyBytes(valueNode.content);
                if (candidate !== undefined) {
                    return candidate;
                }
            }
            return undefined;
        };
        let signedPreKey;
        for (const skeyNode of keysChildren.filter((child) => child.tag === 'skey')) {
            const skeyChildren = nodeChildrenByTag(skeyNode, BUNDLE_SKEY_TAGS, 64, MAX_BUNDLE_CHILDREN_EXAMINED);
            const skeyId = firstValidId(skeyChildren);
            const skeyPublic = firstValidKeyValue(skeyChildren);
            let skeySignature;
            for (const signatureNode of skeyChildren.filter((child) => child.tag === 'signature')) {
                // HB-1004 addendum 168: pin the pinned content
                // once and validate the copy that will be
                // injected — the shape check and the injected
                // bytes must be the same bytes.
                const signatureContent = signatureNode.content;
                if (!(signatureContent instanceof Uint8Array) || actualByteLength(signatureContent) !== 64) {
                    continue;
                }
                let signatureCopy;
                try {
                    signatureCopy = new Uint8Array(signatureContent);
                }
                catch {
                    continue;
                }
                // HB-614 addendum 17: an all-zero signature
                // verifies under no identity — refuse the
                // candidate here instead of spending the
                // injection budget on the engine's refusal.
                if (!signatureCopy.every((byte) => byte === 0)) {
                    skeySignature = signatureCopy;
                    break;
                }
            }
            if (skeyId !== undefined && skeyPublic !== undefined && skeySignature !== undefined) {
                signedPreKey = { keyId: skeyId, publicKey: skeyPublic, signature: new Uint8Array(skeySignature) };
                break;
            }
        }
        if (signedPreKey === undefined) {
            return undefined;
        }
        const bundle = { registrationId, identityKey, signedPreKey };
        const prekeyCandidates = [
            ...keysChildren.filter((child) => child.tag === 'prekey'),
            ...keysChildren.filter((child) => child.tag === 'key')
        ];
        if (prekeyCandidates.length > 0) {
            let oneTimePreKey;
            for (const prekeyNode of prekeyCandidates) {
                const prekeyChildren = nodeChildrenByTag(prekeyNode, BUNDLE_PREKEY_TAGS, 64, MAX_BUNDLE_CHILDREN_EXAMINED);
                const prekeyId = firstValidId(prekeyChildren);
                const prekeyPublic = firstValidKeyValue(prekeyChildren);
                if (prekeyId !== undefined && prekeyPublic !== undefined) {
                    oneTimePreKey = { keyId: prekeyId, publicKey: prekeyPublic };
                    break;
                }
            }
            // HB-609 addendum 50: the one-time pre-key is
            // OPTIONAL bundle material — a malformed <prekey>
            // is skipped, never allowed to kill the whole
            // bundle the receipt carried.
            if (oneTimePreKey !== undefined) {
                bundle.oneTimePreKey = oneTimePreKey;
            }
        }
        return bundle;
    }
    /** Remove the most recent dead-letter record matching a chat, content reference and error code (HB-614 rollback). */
    dropDeadLetter(chatId, content, errorCode) {
        // Match by canonical content, not object identity: dead
        // letters hold a snapshot copy (HB-1004 addendum 4), so
        // identity against the stored record's content never
        // matches and the false dead letter would stand.
        const contentKey = canonicalContentKey(content);
        for (let i = this.deadLetterList.length - 1; i >= 0; i--) {
            const entry = this.deadLetterList[i];
            if (entry !== undefined &&
                entry.chatId === chatId &&
                entry.errorCode === errorCode &&
                (entry.content === content || (contentKey !== undefined && canonicalContentKey(entry.content) === contentKey))) {
                this.deadLetterList.splice(i, 1);
                // The entry was already announced when it landed
                // (HB-614 addendum 9): retract it on the same bus so
                // the event stream and the list never disagree — a
                // host correlating the two must not chase an entry
                // the rollback removed.
                this.busEmit('messages.dead-letter-retracted', { entry: this.copyDeadLetterEntry(entry) });
                return;
            }
        }
    }
    /** Group branch of handleRetryReceipt: re-send the sender-key distribution to a recorded member. */
    async handleGroupRetryReceipt(node, groupId) {
        // This branch had NO disposal check at all (HB-698
        // addendum 13): the head check mirrors the 1:1 branch, and
        // the generation snapshot (HB-698 addendum 12) is taken
        // here, before any await — a dispose+restart during the
        // distribution encrypt below must not let this handler's
        // frame leave under the new generation.
        if (this.disposed) {
            return;
        }
        const handlerGenerations = [this.generation];
        // An EMPTY participant is no participant (HB-811 addendum
        // 1): it used to win over the `from` fallback and then hit
        // the empty-requester return below — a silent drop with no
        // frame and no event, against the HB-811 observable-drop
        // doctrine. Only a non-empty participant names the member.
        // HB-811 addendum 2: a whitespace/control-bearing
        // participant is no participant either — it used to win
        // over the `from` fallback and then hit the silent
        // return below. Fall back like an empty participant;
        // when neither names a requester the drop is observable.
        const requester = this.pinnedCleanAttr(node, 'participant') ?? this.pinnedCleanAttr(node, 'from') ?? '';
        if (requester.length === 0) {
            this.busEmit('messages.retry-not-found', {
                chatId: groupId,
                messageId: this.pinnedCleanAttr(node, 'id') ?? '',
                reason: 'distribution-record-missing'
            });
            return;
        }
        // A group retry receipt naming OURSELVES as the requester
        // is dropped whole (HB-684 addendum 3): it drew a false
        // distribution-record-missing event for a member that is
        // us, and past the gate it would have spent injection
        // budget and distribution attempts on ourselves.
        if (this.isSelfAddress(requester)) {
            return;
        }
        // A group retry receipt can also carry the requester's fresh
        // session bundle (HB-614 addendum 1): this branch never read
        // it at all, so a member who had lost their 1:1 session got
        // the distribution re-encrypted under the stale session
        // forever. The bundle is parsed now and injected below —
        // after the membership gate and the cap, before the re-send
        // (HB-614 addendum 8: the gate comes first here, exactly as
        // the addendum prescribes — a receipt the gate will reject
        // never spends an injection on it). A malformed or rejected
        // bundle is ignored.
        const bundle = this.parseRetryReceiptBundle(node);
        const bundlePeerKey = this.canonicalPeerId(requester);
        // HB-1045: as on the 1:1 branch, the budget key stays
        // the bare peer name while the bundle rebuilds the
        // requesting device's session slot.
        const bundleSessionPeerId = this.canonicalSessionPeerId(requester);
        let bundleInjected = false;
        let bundleCounted = false;
        let record = this.distributionDelivered.get(groupId);
        if (!record) {
            // HB-1044 addendum 1: the persisted holder snapshot
            // is the record's restart memory — hydrate it so a
            // holder's retry receipt is still answerable after
            // a restart instead of reading as record-missing. A
            // hydration failure degrades to the same observable
            // record-missing drop below.
            try {
                record = await this.hydrateHoldersRecord(groupId, handlerGenerations);
            }
            catch {
                record = undefined;
            }
        }
        // The gate compares CANONICAL peer ids (HB-549 addendum 3),
        // exactly like the 1:1 branch canonicalises its peer chat:
        // the delivery record is keyed by the canonical peer, so a
        // requester naming themselves by their linked alternate
        // address form missed the gate and their receipt was dropped
        // in silence while they held no current chain.
        const requesterId = this.canonicalPeerId(requester);
        const requesterSessionId = bundleSessionPeerId;
        // The gate consults BOTH address forms of the requester
        // (HB-549 addendum 5): a distribution delivered before the
        // LID<->PN link was learned recorded the member under the
        // form in use then, so a canonical-only gate drops that
        // member's receipt in silence once the link lands.
        // HB-1045: the delivery record is keyed by session peer
        // id, so the gate consults the requester's session forms
        // (canonical, raw, alternates carrying the requester's
        // device) alongside the bare names.
        const requesterDevice = deviceIndexOf(requester);
        const requesterForms = new Set([
            requesterSessionId,
            (0, exports.sessionPeerIdFromJid)(requester),
            requesterId,
            (0, exports.peerIdFromJid)(requester)
        ]);
        for (const alternate of this.alternateFormsOf(requester)) {
            requesterForms.add(sessionPeerIdOfName((0, exports.peerIdFromJid)(alternate), requesterDevice));
            requesterForms.add((0, exports.peerIdFromJid)(alternate));
        }
        // HB-1045 addendum 4: membership is per ACCOUNT, like
        // the departure detection in ensureGroupDistribution —
        // the record holds the device the distribution was
        // encrypted for, but the server fans group ciphertext
        // out to every device of a holder account, so a
        // companion device's retry receipt names a holder the
        // exact-device comparison refused as
        // distribution-record-missing. A holder entry matches
        // when its account name (device stripped) is one of
        // the requester's names, canonical or alternate; the
        // re-supply below still encrypts for the requesting
        // device's own slot and records that device.
        const requesterNames = new Set([requesterId, (0, exports.peerIdFromJid)(requester)]);
        for (const alternate of this.alternateFormsOf(requester)) {
            requesterNames.add((0, exports.peerIdFromJid)(alternate));
        }
        const isRecordedMember = (members) => members !== undefined &&
            [...members].some((holder) => requesterForms.has(holder) || requesterNames.has(holder.replace(/\.\d+$/, '')));
        // HB-1018 addendum 10: a whitespace-bearing id is no id,
        // exactly as the 1:1 branch already treats it — the
        // length-only check emitted it as a ghost messageId.
        const messageId = this.pinnedCleanAttr(node, 'id');
        // A member is answerable if they hold the current chain
        // (`members`) or held the previous one and are still owed the
        // new chain (`previousMembers`, HB-541 addendum 1): after a
        // rotation the record no longer lists them in `members`, but
        // their retry receipt is the legitimate way to supply them.
        if (!record || (!isRecordedMember(record.members) && !isRecordedMember(record.previousMembers))) {
            // The drop is observable (HB-811): the record can be
            // gone because the group aged out of the bounded
            // distribution map or was never recorded, and the
            // member who lost their session then got NO signal of
            // any kind — no frame, no event — while the 1:1 branch
            // answers the equivalent case with 'retry-not-found'.
            // The group branch answers the same way, with the
            // reason naming the missing record.
            this.busEmit('messages.retry-not-found', {
                chatId: groupId,
                messageId: messageId ?? '',
                reason: 'distribution-record-missing'
            });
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
        const retryKey = JSON.stringify([groupId, requesterId]);
        const retryCountBefore = this.retryCountOf(retryKey);
        const retryCount = retryCountBefore + 1;
        this.setRetryCount(retryKey, retryCount);
        if (retryCount > MAX_MESSAGE_RETRY_RESENDS) {
            this.busEmit('messages.retry-not-found', { chatId: groupId, messageId: messageId ?? '', reason: 'retry-limit' });
            return;
        }
        // The same bare-registration staleness check as the 1:1
        // branch (HB-614 addendum 12): a member who reinstalled
        // stamps their new registration id on the receipt, and a
        // distribution re-encrypted under their stale 1:1 session
        // can never be decrypted by them — reset it first, so the
        // re-send below fails with the correct no-session
        // diagnosis (and the cap charge is rolled back by the
        // existing catch) instead of silently re-supplying an
        // unusable chain.
        await this.resetPeerOnStaleRegistration(node, bundle, bundleSessionPeerId, handlerGenerations[0] ?? -1);
        // Disposal may have landed during the staleness check
        // (HB-698 addendum 13): no injection, no distribution and
        // no event from a dead service past this point.
        // HB-698 addendum 27: the generation snapshot joins
        // the check — a restart in the same window revives
        // `disposed` but not this handler.
        if (this.disposed || handlerGenerations[0] !== this.generation) {
            // HB-698 addendum 30: restore the group cap
            // charge, exactly as the 1:1 branch does — no
            // distribution frame left.
            this.restoreRetryCount(retryKey, retryCountBefore);
            return;
        }
        // The receipt will be answered: inject its bundle now, so
        // the distribution re-send below runs under the rebuilt
        // session. The unit is charged when the budget has room;
        // an exhausted budget does not refuse a legitimate
        // recovery (HB-614 addenda 7–8, mirroring the 1:1 branch).
        if (bundle !== undefined) {
            bundleCounted = this.bundleInjectionCountOf(bundlePeerKey) < MAX_RETRY_BUNDLE_INJECTIONS;
            if (!bundleCounted || this.tryConsumeBundleInjection(bundlePeerKey)) {
                try {
                    await this.signal.processPeerBundle(bundleSessionPeerId, bundle);
                    bundleInjected = true;
                }
                catch {
                    bundleInjected = false;
                }
            }
        }
        if (this.disposed || handlerGenerations[0] !== this.generation) {
            // HB-698 addendum 30: restore the charge and
            // refund a counted injection, as on the 1:1 side.
            this.restoreRetryCount(retryKey, retryCountBefore);
            if (bundleInjected && bundleCounted) {
                this.refundBundleInjection(bundlePeerKey);
            }
            return;
        }
        try {
            const { distributionMessage, keyId } = validatedGroupSession(await this.signalCall('group-crypto-failed', 'failed to create the group sender-key session', () => this.signal.createGroupSession(groupId)));
            if (this.disposed || handlerGenerations[0] !== this.generation) {
                // HB-698 addendum 30: the session was created
                // but no distribution frame left — the charge
                // and a counted injection come back.
                this.restoreRetryCount(retryKey, retryCountBefore);
                if (bundleInjected && bundleCounted) {
                    this.refundBundleInjection(bundlePeerKey);
                }
                return;
            }
            await this.sendDistributionToMember(groupId, requester, distributionMessage, undefined, handlerGenerations, keyId);
            // HB-698 addendum 31: the distribution await is a
            // generation boundary too — a dispose+restart landing
            // while it was in flight means the record write and the
            // budget refund below would land in a generation this
            // handler no longer belongs to (the addendum 20 rule at
            // the send site). The frame already left, so nothing is
            // rolled back; the new generation simply records
            // nothing for a distribution it did not make.
            const stillCurrent = !this.disposed && handlerGenerations[0] === this.generation;
            if (!stillCurrent) {
                return;
            }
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
                // HB-1045: the requester is recorded under its
                // session peer id, and every form it may have
                // been carried under leaves the owed set.
                for (const form of requesterForms) {
                    previousMembers.delete(form);
                }
                pruneDistributionMembers(previousMembers);
                this.distributionDelivered.set(groupId, { keyId, members: new Set([requesterSessionId]), previousMembers });
            }
            else if (isRecordedMember(record.members)) {
                // HB-1045 addendum 4: the requesting device now
                // holds the chain itself — record its slot, so
                // the next group send's per-device pending
                // filter supplies it directly instead of
                // leaving it to another retry receipt. The
                // record is re-read first, like the promotion
                // branch below: it may have been replaced
                // while the send was in flight.
                const current = this.distributionDelivered.get(groupId);
                if (current && current.keyId === keyId) {
                    current.members.add(requesterSessionId);
                    pruneDistributionMembers(current.members);
                }
            }
            else if (isRecordedMember(record.previousMembers)) {
                // A member owed the new chain from an earlier rotation
                // has now received it via this retry: promote them into
                // the current holders, so the next group send does not
                // re-supply them. The stored record is re-read first:
                // it may have been replaced while the send was in
                // flight, and mutating a detached copy would be lost.
                const current = this.distributionDelivered.get(groupId);
                if (current && current.keyId === keyId) {
                    for (const form of requesterForms) {
                        current.previousMembers?.delete(form);
                    }
                    current.members.add(requesterSessionId);
                    pruneDistributionMembers(current.members);
                }
            }
            // HB-1044 addendum 1: the record write above is also
            // the restart baseline — persist it so the next
            // restart hydrates the same holders. HB-1044
            // addendum 4: the persist is separated from the
            // distribution verdict — the frame already left,
            // so a store failure here must not fall into the
            // catch below and be judged a failed distribution
            // (which refunded the cap charge and emitted
            // distribution-failed for a delivered re-supply).
            // Like the ack branch, the failure is healed by
            // the next persist, which rewrites the snapshot
            // from the in-memory record.
            await this.persistHoldersSnapshot(groupId).catch(() => undefined);
            if (bundleInjected && bundleCounted) {
                // The distribution re-send the injection enabled
                // succeeded (HB-614 addendum 7): return its budget
                // unit, as the 1:1 branch does.
                this.refundBundleInjection(bundlePeerKey);
            }
            // NOTE (HB-555 facet 3): a successful distribution
            // re-send does NOT refund the retry-cap unit here. A
            // per-success refund made the cap unreachable for any
            // burst — five rapid receipts, all answered, never
            // spent a unit — which contradicts the cap the
            // HB-555 / MS-004 tests pin. The bounded form lives
            // at the group-send site instead (sendOnce): a group
            // send that succeeds resets the cap for every member
            // it included, so recoveries spaced by genuine group
            // traffic never exhaust a lifetime budget, while a
            // burst with no traffic between receipts still caps.
            // (Failure paths keep the charge, or roll it back
            // via restoreRetryCount in the catch below, exactly
            // as before.)
        }
        catch (err) {
            // A distribution re-send that failed before any frame
            // left (above all 'messages/no-session' — the member's
            // 1:1 session is gone, the very case the 1:1 branch rolls
            // back) must not burn the group cap either (HB-614
            // addendum 2): this branch used to have no rollback at
            // all, so five receipts against a missing session spent
            // the whole budget without one distribution leaving.
            if (isPreSendFailure(errorCodeOf(err)) || err instanceof errors_js_1.SignalError || err instanceof errors_js_1.TransportError || err instanceof errors_js_1.SessionError) {
                this.restoreRetryCount(retryKey, retryCountBefore);
            }
            // A failure settling after disposal is not announced
            // (HB-698 addendum 13): the rollback above stands, the
            // event does not leave a dead service.
            // HB-698 addendum 31: the generation snapshot joins
            // the check — a restart in the distribution window
            // revives `disposed` but not this handler, and its
            // failure must not be announced into the new
            // generation's bus.
            if (!this.disposed && handlerGenerations[0] === this.generation) {
                this.busEmit('messages.distribution-failed', { chatId: groupId, member: requester, code: errorCodeOf(err) });
            }
        }
    }
    // ---- read receipts -----------------------------------------------------------
    /**
     * Send read receipts for messages present in the store. Ids with no
     * committed message are skipped; the return value is the number of
     * receipts actually sent, so the skip stays observable. With an
     * asynchronous store (HB-676 addendum 28) the count settles
     * asynchronously and a Promise of it is returned instead — an
     * unawaited read used to fabricate a receipt for a message that
     * was never shown to exist.
     */
    readMessages(chatId, ids) {
        // A disposed service sends nothing (HB-698 addendum 10):
        // readMessages used to walk the whole batch and put delivery
        // receipts on the wire after dispose(), while the send path
        // refused with 'messages/disposed' — the receipt is a wire
        // send like any other, so it takes the same refusal.
        if (this.disposed) {
            throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed before readMessages ran', {
                chatId
            });
        }
        // The id list is shape-validated first (HB-770): a null or
        // non-array `ids` used to throw a raw TypeError out of the
        // iteration, a string silently iterated its characters and
        // reported 0, and a non-string element was silently coerced
        // by the store key — all refused here with the structured
        // invalid-input error, mirroring send()'s messageId check.
        if (!Array.isArray(ids)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'readMessages requires an array of message ids', {
                idsType: typeof ids
            });
        }
        // HB-1018 addendum 10: the chat id joins the boundary
        // checks — an unvalidated whitespace chat put a receipt on
        // the wire addressed to ' ', and whitespace-bearing ids
        // passed the length-only check the same way. Both take the
        // structured invalid-input refusal, like an empty id.
        // HB-982 addendum 33: the chat id and each message id are
        // length-capped like send()'s identifiers (addendum 28
        // capped the send path; this receipt path still framed
        // and stored 100,000-character ids verbatim).
        if (typeof chatId !== 'string' || chatId.length > MAX_CALLER_STRING_LENGTH || chatId.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatId)) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'readMessages requires a non-empty chat id without whitespace', {
                chatIdType: typeof chatId
            });
        }
        // HB-795 addendum 37: the chat id is canonicalised
        // and bound here — the store lookup, the wire
        // receipt and every event below carry the
        // canonical form, so a leading-zero or device
        // spelling finds the record committed under the
        // canonical id instead of resolving as a silent
        // 0, and a ghost domain refuses at the boundary.
        const boundChatId = canonicalReadChatId(chatId);
        if (boundChatId === undefined) {
            throw new errors_js_1.KernelError('messages/invalid-input', 'readMessages requires a recorded chat address with a canonical decimal userpart', {
                chatIdType: typeof chatId
            });
        }
        // Materialise once (HB-1004 addendum 33): validating the
        // caller's array and then re-reading its elements let a
        // getter-backed element swap a validated id for a
        // non-string that landed on the wire.
        // HB-982 addendum 13: bounded snapshot — a 20,000-id
        // batch sent 20,000 receipt stanzas. The batch cap
        // mirrors the receipt-participants bound.
        // HB-982 addendum 65: validation and dedupe run during
        // the snapshot walk and the cap counts unique validated
        // ids — capping the raw snapshot first refused 1025
        // copies of one id, and duplicates under the cap each
        // drew their own receipt stanza. A separate examined
        // budget keeps a lying iterator bounded.
        const snapshotIds = [];
        const seenIds = new Set();
        let examinedIds = 0;
        try {
            for (const entry of ids) {
                examinedIds++;
                if (examinedIds > MAX_RECEIPT_PARTICIPANTS * 64) {
                    throw new errors_js_1.KernelError('messages/invalid-input', `readMessages ids must contain at most ${MAX_RECEIPT_PARTICIPANTS} ids`, {
                        idCount: examinedIds
                    });
                }
                if (typeof entry !== 'string' || entry.length > MAX_CALLER_STRING_LENGTH || entry.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(entry)) {
                    throw new errors_js_1.KernelError('messages/invalid-input', 'readMessages ids must contain only non-empty strings within the length cap', {
                        idType: typeof entry
                    });
                }
                if (seenIds.has(entry)) {
                    continue;
                }
                if (snapshotIds.length >= MAX_RECEIPT_PARTICIPANTS) {
                    throw new errors_js_1.KernelError('messages/invalid-input', `readMessages ids must contain at most ${MAX_RECEIPT_PARTICIPANTS} ids`, {
                        idCount: snapshotIds.length + 1
                    });
                }
                seenIds.add(entry);
                snapshotIds.push(entry);
            }
        }
        catch (error) {
            // HB-1004 addendum 132: a throwing element/iterator
            // getter on the caller's id list takes the same
            // structured refusal as a malformed id.
            // HB-1004 addendum 245: guarded — instanceof on a
            // revoked thrown value throws afresh inside this
            // catch.
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('messages/invalid-input', 'readMessages ids could not be read (an accessor threw)');
        }
        // The receipt type follows the 'readreceipts' privacy setting:
        // anything other than 'all' means the peer must not learn the
        // messages were read, so the self-only form is sent instead.
        // Until the setting is known the default stays 'read'.
        const type = this.readReceiptsPrivacy !== undefined && this.readReceiptsPrivacy !== 'all' ? 'read-self' : 'read';
        const isGroupChat = (0, identity_js_1.classifyAddress)(boundChatId) === 'group';
        const isBroadcastChat = (0, identity_js_1.classifyAddress)(boundChatId) === 'broadcast';
        const sendOne = (id, stored) => {
            // A group read receipt names the message's author in
            // `participant` (HB-696) — one receipt stanza carries one
            // participant, and the delivery receipts this service
            // itself sends (buildReceiptNode) already stamp it for
            // groups; without it the author never learns the message
            // was read. The `t` (unix seconds) rides along, as on
            // every other read receipt shape. 1:1 receipts carry no
            // participant. A BROADCAST chat stamps it too
            // (HB-696 addendum 1): the delivery path already treats
            // broadcast like group here (sendReceipt's
            // `isGroup || isBroadcast`), so a status read receipt
            // without the participant left the poster unmarked
            // while its own delivery receipt had carried it.
            const attrs = { id, to: boundChatId, type, t: `${Math.floor(this.safeNow() / 1000)}` };
            // HB-982 addendum 77: the echoed participant takes the
            // same clean-attr length cap as the neighbouring
            // receipt attrs — an overlong stored author is left
            // unstamped instead of riding the wire verbatim.
            if ((isGroupChat || isBroadcastChat) && !stored.fromMe && typeof stored.from === 'string' && stored.from.length > 0 && stored.from.length <= MAX_CLEAN_ATTR_LENGTH && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(stored.from)) {
                attrs['participant'] = stored.from;
            }
            let result;
            try {
                result = this.portSendNode({ tag: 'receipt', attrs });
                // HB-676 addendum 29: an async port rejection surfaces
                // on receipt-failed instead of orphaning; the handoff
                // itself counts as sent, like a synchronous one.
                // HB-1004 addendum 51: the thenable check sits inside
                // the same try — a throwing `then` getter on the port
                // return used to escape readMessages raw.
                // HB-676 addendum 114: the check is the single
                // pinned read adoption consumes — a flipping
                // getter confirmed the read receipt while its
                // thenable never ran.
                const pinned = pinnedThenableOf(result);
                if (pinned !== undefined) {
                    settleThenable(pinned, undefined, (err) => {
                        this.busEmit('messages.receipt-failed', { chatId: boundChatId, id, code: errorCodeOf(err) });
                    });
                }
            }
            catch (err) {
                this.busEmit('messages.receipt-failed', { chatId: boundChatId, id, code: errorCodeOf(err) });
                return false;
            }
            return true;
        };
        // HB-676 addendum 114: the store verdict pins its one
        // `then` read — the verdict read and the adoption read
        // below were two, and a flipping getter resolved the
        // thenable object itself as the "record", silently
        // skipping the read receipt. HB-1004 addendum 51: a
        // store return whose `then` getter throws is a store
        // failure — reported on the store-failed event, not a
        // raw throw out of readMessages and not a silent skip.
        const pinnedStoreThenable = (value) => {
            try {
                return pinnedThenableOf(value);
            }
            catch (err) {
                return { failedCode: errorCodeOf(err) };
            }
        };
        // HB-696 addendum 3: read receipts answer for INBOUND
        // records only. The lookup read get() — outbound-wins
        // (HB-910) — so our own outbound record drew a read
        // receipt to the peer, and a group id collision lost
        // the inbound author the participant stamp needs.
        // Prefer the inbound side explicitly; stores without
        // getInbound fall back to get() with the fromMe skip
        // in sendOne's callers below.
        const lookupFn = this.storeGetInboundFn ?? this.storeGetFn;
        let sent = 0;
        for (let index = 0; index < snapshotIds.length; index++) {
            const id = snapshotIds[index];
            // The store lookup is guarded per id (HB-703 addendum 1 /
            // HB-760): a host store whose get() throws used to abort
            // the whole batch and throw raw to the caller, losing
            // every later id's receipt and the sent count. The
            // failure is reported on its own event and the batch
            // continues with the next id.
            let stored;
            try {
                stored = lookupFn(boundChatId, id);
            }
            catch (err) {
                this.busEmit('messages.read-store-failed', { chatId: boundChatId, id, code: errorCodeOf(err) });
                continue;
            }
            const pinnedStored = pinnedStoreThenable(stored);
            if (pinnedStored !== undefined && 'failedCode' in pinnedStored) {
                this.busEmit('messages.read-store-failed', { chatId: boundChatId, id, code: pinnedStored.failedCode });
                continue;
            }
            if (pinnedStored !== undefined) {
                // Async store (HB-676 addendum 28): finish this id and
                // the rest of the batch on the settled reads.
                const firstPending = pinnedStored;
                const firstIndex = index;
                const sentSoFar = sent;
                return (async () => {
                    let total = sentSoFar;
                    for (let rest = firstIndex; rest < snapshotIds.length; rest++) {
                        const restId = snapshotIds[rest];
                        let record;
                        try {
                            const settled = rest === firstIndex ? await (0, thenable_js_1.adoptThenable)(firstPending) : await this.storeGetInbound(boundChatId, restId);
                            record = this.validatedStoredRecord(settled, boundChatId, restId);
                        }
                        catch (err) {
                            this.busEmit('messages.read-store-failed', { chatId: boundChatId, id: restId, code: errorCodeOf(err) });
                            continue;
                        }
                        // HB-698 addendum 17: disposal during the
                        // async store reads stops the batch — a dead
                        // service sends no further receipts.
                        if (this.disposed) {
                            return total;
                        }
                        if (record !== undefined && record.fromMe === false && sendOne(restId, record)) {
                            total += 1;
                        }
                    }
                    return total;
                })();
            }
            const record = this.validatedStoredRecord(stored, boundChatId, id);
            if (record !== undefined && record.fromMe === false && sendOne(id, record)) {
                sent += 1;
            }
        }
        return sent;
    }
    // ---- internals -----------------------------------------------------------------
    /** Structured chat+id key for the ack-rejection tables (HB-1043), the retry-key discipline: a separator join would let one chat+id pair alias another. */
    ackRejectionKey(chatId, id) {
        return JSON.stringify([chatId, id]);
    }
    /** Parked ack rejection across both tiers (HB-1043 addendum 5). */
    pendingAckRejectionGet(key) {
        return this.pendingAckRejections.get(key) ?? this.pendingAckRejectionsEvicted.get(key);
    }
    pendingAckRejectionSet(key, rejection) {
        this.pendingAckRejectionsEvicted.delete(key);
        this.pendingAckRejections.set(key, rejection);
    }
    pendingAckRejectionDelete(key) {
        this.pendingAckRejections.delete(key);
        this.pendingAckRejectionsEvicted.delete(key);
    }
    /** Surfaced-rejection frame mark across both tiers (HB-1043 addendum 5). */
    surfacedAckRejectionGet(key) {
        return this.surfacedAckRejections.get(key) ?? this.surfacedAckRejectionsEvicted.get(key);
    }
    surfacedAckRejectionSet(key, frame) {
        this.surfacedAckRejectionsEvicted.delete(key);
        this.surfacedAckRejections.set(key, frame);
    }
    surfacedAckRejectionDelete(key) {
        this.surfacedAckRejections.delete(key);
        this.surfacedAckRejectionsEvicted.delete(key);
    }
    /** Outbound flush count across both tiers (HB-1043 addendum 5). */
    ackFlushCountGet(key) {
        return this.ackFlushCounts.get(key) ?? this.ackFlushCountsEvicted.get(key) ?? 0;
    }
    ackFlushCountSet(key, frame) {
        this.ackFlushCountsEvicted.delete(key);
        this.ackFlushCounts.set(key, frame);
    }
    /** Distribution ack tracking across both tiers (HB-1043 addendum 5). */
    distributionAckTrackingGet(key) {
        return this.distributionAckTracking.get(key) ?? this.distributionAckTrackingEvicted.get(key);
    }
    distributionAckTrackingSet(key, tracking) {
        this.distributionAckTrackingEvicted.delete(key);
        this.distributionAckTracking.set(key, tracking);
    }
    distributionAckTrackingDelete(key) {
        this.distributionAckTracking.delete(key);
        this.distributionAckTrackingEvicted.delete(key);
    }
    /** Register one in-flight outbound commit's chat+id keys (HB-1043 addendum 5); the returned token owns the registration. */
    markAckCommitInFlight(forms, id) {
        const token = { keys: [...forms].map((form) => this.ackRejectionKey(form, id)) };
        for (const key of token.keys) {
            const holders = this.ackCommitInFlight.get(key);
            if (holders === undefined) {
                this.ackCommitInFlight.set(key, new Set([token]));
            }
            else {
                holders.add(token);
            }
        }
        return token;
    }
    unmarkAckCommitInFlight(token) {
        for (const key of token.keys) {
            const holders = this.ackCommitInFlight.get(key);
            if (holders === undefined) {
                continue;
            }
            holders.delete(token);
            if (holders.size === 0) {
                this.ackCommitInFlight.delete(key);
            }
        }
    }
    /**
     * Surface one server ack rejection (HB-1043): the dead letter
     * lands first, then the event, so a host hearing the event
     * already finds the entry in deadLetters(). A rejection
     * surfaces once per chat+id — a repeated ack finds the
     * surfaced mark and records nothing twice. The stored
     * record itself stands: it is the host's resend source,
     * and only the server's verdict is new information.
     */
    surfaceAckRejection(chatId, id, content, rejection) {
        // HB-1043 addendum 4: the surfaced mark names the
        // FRAME it surfaced, not just the chat+id — a mark
        // left by an earlier frame's rejection (surfaced
        // late, after the re-send flushed) must not swallow
        // the new frame's own rejection.
        // Addendum 6: the mark is read and written across
        // every address form of the chat. A mark planted
        // only under the device spelling was invisible to a
        // repeated ack in the bare spelling (the bare form's
        // address forms cannot name the device), so the same
        // frame surfaced a second event and dead letter;
        // the pending cleanup below already spanned the
        // forms, and the mark now matches it.
        const forms = this.addressFormsOf(chatId);
        for (const form of forms) {
            if (this.surfacedAckRejectionGet(this.ackRejectionKey(form, id)) === rejection.frame) {
                return;
            }
        }
        for (const form of forms) {
            this.surfacedAckRejectionSet(this.ackRejectionKey(form, id), rejection.frame);
            this.pendingAckRejectionDelete(this.ackRejectionKey(form, id));
        }
        const err = new errors_js_1.KernelError('messages/server-rejected', `the server rejected outbound message ${id} after its frame was flushed; no peer received it`, {
            chatId,
            id,
            ...(rejection.stanzaCode !== undefined ? { stanzaCode: rejection.stanzaCode } : {}),
            ...(rejection.stanzaText !== undefined ? { stanzaText: rejection.stanzaText } : {})
        });
        this.recordDeadLetter(chatId, content, err, 1);
        this.busEmit('messages.send-rejected', {
            chatId,
            id,
            code: 'messages/server-rejected',
            ...(rejection.stanzaCode !== undefined ? { stanzaCode: rejection.stanzaCode } : {})
        });
    }
    /**
     * Consume parked ack rejections at the outbound commit
     * (HB-1043): an ack may have arrived while the commit was
     * still in flight, before any record existed for the ack
     * handler's lookup to find. HB-1043 addendum 4: the
     * commit takes every parked rejection stamped at or
     * before this frame's index, oldest frame first — a
     * rejection stamped with an earlier index names that
     * earlier frame and surfaces as ITS rejection (the
     * frame-scoped surfaced mark keeps it from swallowing
     * this frame's own ack), and only the rejection stamped
     * with this frame's index names this send. The old
     * wall-clock comparison charged an earlier frame's
     * rejection to this commit whenever both landed inside
     * one millisecond.
     */
    takePendingAckRejection(target, callerTarget, id, flushedFrame) {
        const forms = new Set([...this.addressFormsOf(target), ...this.addressFormsOf(callerTarget)]);
        const byFrame = new Map();
        for (const form of forms) {
            const key = this.ackRejectionKey(form, id);
            const parked = this.pendingAckRejectionGet(key);
            if (parked === undefined) {
                continue;
            }
            this.pendingAckRejectionDelete(key);
            if (parked.frame <= flushedFrame && !byFrame.has(parked.frame)) {
                byFrame.set(parked.frame, parked);
            }
        }
        return [...byFrame.values()].sort((a, b) => a.frame - b.frame);
    }
    /**
     * A server ack stanza (HB-1043): only an error ack of
     * class=message naming a committed outbound message is
     * this service's business — every other ack (another
     * class, an id we never committed) is left exactly as
     * silent as before. The rejection is parked BEFORE the
     * store lookup, so a commit racing this ack either finds
     * the parked rejection at its commit point or has already
     * landed the record this lookup finds; no interleaving
     * loses it. A store failure keeps the parked rejection
     * for the commit point instead of guessing. Addendum 5:
     * a clean ack retires the distribution tracking it names
     * (the frame's verdict is in), and parking is gated —
     * an in-flight commit parks before the lookup, a store
     * failure or a flushed frame with no findable record
     * parks at the lookup, and an ack naming an id this
     * service never flushed parks nowhere.
     */
    async handleServerAck(node) {
        if (this.disposed || this.pinnedAttr(node, 'class') !== 'message') {
            return;
        }
        const generation = this.generation;
        const info = (0, iq_js_1.stanzaErrorOf)(node);
        const id = this.pinnedCleanAttr(node, 'id');
        if (id === undefined) {
            return;
        }
        const candidates = new Set();
        for (const name of ['from', 'to', 'recipient']) {
            const candidate = this.pinnedCleanAttr(node, name);
            if (candidate !== undefined) {
                candidates.add(candidate);
            }
        }
        if (candidates.size === 0) {
            return;
        }
        const lookupChats = new Set();
        for (const candidate of candidates) {
            for (const form of this.addressFormsOf(candidate)) {
                lookupChats.add(form);
            }
        }
        if (info === undefined) {
            // HB-1043 addendum 5: a clean ack is the
            // distribution frame's acceptance verdict —
            // retire its tracking now instead of leaving it
            // to accumulate until eviction forgets a frame
            // whose error ack may still arrive. A clean ack
            // naming no tracked distribution changes
            // nothing.
            for (const chat of lookupChats) {
                const found = this.distributionAckTrackingGet(this.ackRejectionKey(chat, id));
                if (found !== undefined) {
                    for (const form of this.addressFormsOf(found.member)) {
                        this.distributionAckTrackingDelete(this.ackRejectionKey(form, id));
                    }
                }
                this.distributionAckTrackingDelete(this.ackRejectionKey(chat, id));
            }
            return;
        }
        // HB-1043 addendum 4: stamp the rejection with the
        // frame index current for this chat+id — the latest
        // frame flushed when the ack arrived is the frame it
        // names. The surfaced-mark check is frame-scoped
        // for the same reason: a mark left by an earlier
        // frame's rejection does not retire this ack.
        let frame = 0;
        for (const chat of lookupChats) {
            frame = Math.max(frame, this.ackFlushCountGet(this.ackRejectionKey(chat, id)));
        }
        const rejection = {
            at: this.safeNow(),
            frame,
            ...(info.code !== undefined && info.code.length > 0 ? { stanzaCode: info.code.slice(0, 32) } : {}),
            ...(info.text !== undefined && info.text.length > 0 ? { stanzaText: info.text.slice(0, 512) } : {})
        };
        for (const chat of lookupChats) {
            if (this.surfacedAckRejectionGet(this.ackRejectionKey(chat, id)) === frame) {
                return;
            }
        }
        // HB-1043 addendum 5: park only while a commit for
        // this chat+id is in flight — the one window where
        // the lookup below cannot find a record yet. An ack
        // for an id nobody is committing (unknown, long
        // settled, or a distribution frame the tracking
        // branch owns) used to park anyway, and a flood of
        // such acks evicted rejections whose commits were
        // still in flight. The lookup's own failure paths
        // below park as well: a store that cannot answer
        // (addendum 4's parked-stands rule) and a flushed
        // frame whose record is missing both leave the
        // rejection for the next commit point, while an ack
        // naming an id this service never flushed (frame 0)
        // parks nowhere.
        const commitInFlight = [...lookupChats].some((chat) => this.ackCommitInFlight.has(this.ackRejectionKey(chat, id)));
        if (commitInFlight) {
            for (const chat of lookupChats) {
                this.pendingAckRejectionSet(this.ackRejectionKey(chat, id), rejection);
            }
        }
        // HB-1043 addendum 2: an error ack naming a tracked
        // distribution frame is this service's business even
        // though no record was ever committed for it — the
        // tracked flush proved the frame left, never that the
        // server accepted it. The member leaves the delivery
        // record so the next group send re-distributes, and
        // the failure surfaces on the distribution event. The
        // parked copies retire with it: no commit will ever
        // consume them.
        let distribution;
        for (const chat of lookupChats) {
            const found = this.distributionAckTrackingGet(this.ackRejectionKey(chat, id));
            if (found !== undefined) {
                distribution = found;
                break;
            }
        }
        if (distribution !== undefined) {
            for (const form of this.addressFormsOf(distribution.member)) {
                this.distributionAckTrackingDelete(this.ackRejectionKey(form, id));
            }
            for (const chat of lookupChats) {
                this.pendingAckRejectionDelete(this.ackRejectionKey(chat, id));
            }
            const record = this.distributionDelivered.get(distribution.groupId);
            // HB-1043 addendum 3: a late ack for a RETIRED
            // chain's distribution only retires its tracking
            // (done above) — the member already holds the
            // current chain, so un-recording them and
            // announcing a failure would lie about the chain
            // they hold and draw a redundant re-supply.
            if (record !== undefined && record.keyId !== distribution.keyId) {
                return;
            }
            if (record !== undefined) {
                record.members.delete(distribution.peerId);
                record.previousMembers?.delete(distribution.peerId);
                // HB-1044 addendum 1: keep the persisted baseline
                // in step with the removal; a persistence failure
                // here is healed by the next group send's persist,
                // which rewrites the snapshot from the record.
                // HB-1043 addendum 7: the await is bounded like
                // the store lookup below — a provider save that
                // never settles must not hold the ack handler
                // (and its distribution-failed announce) hostage;
                // the persist chain itself keeps running and
                // the next send's persist heals the baseline.
                await this.withServiceTimeout(this.persistHoldersSnapshot(distribution.groupId), () => new errors_js_1.KernelError('messages/store-lookup-timeout', `the holders persist for ${distribution.groupId} did not settle within ${this.lockTimeoutMs}ms`, {
                    chatId: distribution.groupId,
                    id,
                    timeoutMs: this.lockTimeoutMs
                })).catch(() => undefined);
            }
            // HB-698 addendum 36: the persist await is a
            // generation boundary — a dispose+restart landing
            // inside it means this handler's verdict belongs
            // to a dead generation and must not announce into
            // the new one.
            if (this.disposed || generation !== this.generation) {
                return;
            }
            this.busEmit('messages.distribution-failed', {
                chatId: distribution.groupId,
                member: distribution.member,
                code: 'messages/server-rejected'
            });
            return;
        }
        let stored;
        try {
            for (const chat of lookupChats) {
                // HB-1043 addendum 7: bounded — a store get
                // that never settles left the server's
                // rejection unsurfaced and ack handlers
                // accumulating; the timeout takes the
                // store-failure path below, which parks
                // the rejection for the commit point.
                const found = await this.storeGetBounded(chat, id);
                if (found !== undefined && found.fromMe) {
                    stored = found;
                    break;
                }
            }
        }
        catch {
            // The parked rejection stands for the commit point;
            // a store failure here proves nothing either way.
            // Addendum 5: park now if the in-flight gate did
            // not — the store's silence must not lose a
            // rejection a later commit point can surface.
            for (const chat of lookupChats) {
                this.pendingAckRejectionSet(this.ackRejectionKey(chat, id), rejection);
            }
            return;
        }
        if (stored === undefined) {
            // Addendum 5: a flushed frame (frame > 0) whose
            // record the store cannot produce — its commit
            // failed after the send, or the record was
            // evicted — parks for the next commit point,
            // exactly as the unconditional park did. An ack
            // naming an id this service never flushed names
            // nothing of ours and parks nowhere.
            if (frame > 0) {
                for (const chat of lookupChats) {
                    this.pendingAckRejectionSet(this.ackRejectionKey(chat, id), rejection);
                }
            }
            return;
        }
        if (this.disposed || generation !== this.generation) {
            return;
        }
        this.surfaceAckRejection(stored.chatId, id, stored.content, rejection);
    }
    recordDeadLetter(chatId, content, err, attempts) {
        // HB-1004 addendum 169: recording the failure never
        // throws over the content it records — a snapshot
        // refusal here used to escape the send failure path
        // and silence the outcome. Unreadable content records
        // an empty-text floor; the errorCode still names the
        // real failure.
        let contentSnapshot;
        try {
            // HB-1004 addendum 4: a copy, not the caller's live content.
            contentSnapshot = (0, content_js_1.snapshotPlainValue)(content);
        }
        catch {
            contentSnapshot = { text: '' };
        }
        const entry = {
            chatId,
            content: contentSnapshot,
            errorCode: errorCodeOf(err),
            attempts,
            at: this.safeNow()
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
                this.busEmit('messages.dead-letter-evicted', { entry: this.copyDeadLetterEntry(evicted) });
            }
        }
        this.busEmit('messages.dead-letter', { entry: this.copyDeadLetterEntry(entry) });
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
     *
     * A waiter that wakes on a lock entry detached by dispose()
     * (HB-698 addendum 4) does not take that entry: it steps out
     * of the detached chain and queues again on the current
     * generation's entry, so it serialises behind whatever holds
     * the chat now instead of running beside a new send under a
     * second lock. This is the second line: dispose() settles a
     * parked waiter first (addendum 6), so the re-queue only runs
     * for a waiter whose turn came due exactly as dispose+restart
     * landed — one repeat per dispose — and a disposed (not
     * restarted) service still fails the waiter with
     * 'messages/disposed', exactly as before.
     */
    async acquireLock(chatId, waitTimeoutMs = this.lockTimeoutMs) {
        for (;;) {
            let entry = this.locks.get(chatId);
            if (entry === undefined) {
                entry = { tail: Promise.resolve(), waiters: 0, generation: this.generation };
                this.locks.set(chatId, entry);
            }
            const current = entry;
            current.waiters += 1;
            const startedAt = this.safeNow();
            let releaseInner;
            const mine = new Promise((resolve) => {
                releaseInner = resolve;
            });
            const previous = current.tail;
            current.tail = previous.then(() => mine);
            let timer;
            let rejectWait;
            try {
                await Promise.race([
                    previous,
                    new Promise((_resolve, reject) => {
                        // Registered for dispose() (HB-698 addendum 6):
                        // dispose() clears the wait timer below
                        // without firing it, so the waiter is settled
                        // through this reject instead of hanging until
                        // its holder settles.
                        rejectWait = reject;
                        this.lockWaitRejects.add(reject);
                        // Service-owned (HB-698 addendum 2): dispose()
                        // clears this timer, so a waiter queued at
                        // disposal never produces a watchdog emit from a
                        // dead service; the disposed check inside is the
                        // second line for a timer already firing.
                        timer = this.setServiceTimer(() => {
                            if (this.disposed) {
                                return;
                            }
                            this.busEmit('messages.lock-watchdog', { chatId, waitedMs: this.safeNow() - startedAt });
                            reject(new errors_js_1.KernelError('messages/lock-timeout', `per-chat lock for ${chatId} was not acquired within ${waitTimeoutMs}ms`, {
                                chatId,
                                timeoutMs: waitTimeoutMs
                            }));
                        }, waitTimeoutMs);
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
                    this.clearServiceTimer(timer);
                }
                if (rejectWait !== undefined) {
                    this.lockWaitRejects.delete(rejectWait);
                }
            }
            if (this.disposed) {
                releaseInner?.();
                current.waiters -= 1;
                throw new errors_js_1.KernelError('messages/disposed', 'the messages service was disposed while waiting for a chat lock');
            }
            // Detached by dispose() (HB-698 addendum 4): this entry
            // is from an older generation and the map no longer
            // holds it — a send that took the lock here would run
            // beside a new send on the current entry. Step out of
            // the detached chain and queue again above.
            if (current.generation !== this.generation || this.locks.get(chatId) !== current) {
                releaseInner?.();
                current.waiters -= 1;
                continue;
            }
            // Hold watchdog (HB-562): armed at acquisition, disarmed by
            // release(). The startedAt of the hold is the acquisition
            // moment, so waitedMs on the event is the bound itself.
            let acquiredAt = this.safeNow();
            let rejectHold;
            const expired = new Promise((_resolve, reject) => {
                rejectHold = reject;
            });
            // Service-owned like the wait timer above (HB-698
            // addendum 2): dispose() clears it, so a lock still held at
            // disposal never fires its watchdog from a dead service.
            // The timer is re-armable (HB-556 addendum 2): a
            // multi-form send re-arms every handle once all forms are
            // held, so the hold bound runs from the send's start.
            let holdTimer;
            const armHoldTimer = () => {
                holdTimer = this.setServiceTimer(() => {
                    if (this.disposed) {
                        return;
                    }
                    this.busEmit('messages.lock-watchdog', { chatId, waitedMs: this.safeNow() - acquiredAt });
                    rejectHold?.(new errors_js_1.KernelError('messages/lock-timeout', `per-chat lock for ${chatId} was held longer than ${this.lockTimeoutMs}ms`, {
                        chatId,
                        timeoutMs: this.lockTimeoutMs
                    }));
                }, this.lockTimeoutMs);
            };
            armHoldTimer();
            let released = false;
            const release = () => {
                if (released) {
                    return;
                }
                released = true;
                if (holdTimer !== undefined) {
                    this.clearServiceTimer(holdTimer);
                }
                releaseInner?.();
                current.waiters -= 1;
                if (current.waiters <= 0 && this.locks.get(chatId) === current) {
                    this.locks.delete(chatId);
                }
            };
            const rearmHold = () => {
                if (released) {
                    return;
                }
                if (holdTimer !== undefined) {
                    this.clearServiceTimer(holdTimer);
                }
                acquiredAt = this.safeNow();
                armHoldTimer();
            };
            return { release, expired, generation: current.generation, rearmHold };
        }
    }
}
exports.MessagesService = MessagesService;
//# sourceMappingURL=messages.js.map