"use strict";
// Anti-delete watcher (D-1487-E) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry E, written before this
// code; sourced from the recorded surface description):
// - the surface is a watcher: onMessageDeleted(handler) returns a
//   handle with stop();
// - the handler receives { chat, deletedBy, message }, where message
//   is the locally retained copy of the deleted message;
// - only messages the watcher saw while it was running can be
//   restored;
// - the recorded defaults are 2,000 retained messages and 6 hours.
//
// The watcher rides the tree's own receive pipeline: it chains
// MessagesService.onContent (the same hook PollManager uses), retains
// a copy of every committed message, and reads deletions from the
// parsed `delete` content the pipeline already surfaces. Restoring
// (re-sending) a retained message is the handler's decision, made
// through the caller's own send path — this module sends nothing.
//
// All state lives in the watcher instance (no module singleton). The
// retention store is a BoundedMap with the recorded cap and TTL, so
// eviction and expiry follow the tree's bounded-collection policy.
// stop() restores the previous onContent hook and clears the store.
Object.defineProperty(exports, "__esModule", { value: true });
exports.onMessageDeleted = exports.resendTargetForDeleted = exports.AntiDeleteWatcher = exports.ANTI_DELETE_DEFAULT_TTL_MS = exports.ANTI_DELETE_DEFAULT_MAX_MESSAGES = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// HB-1004 addendum 241: read one host-supplied field under
// a guard — the options/onContent reads below ran bare, so
// a throwing getter (or a revoked options object that
// passed the typeof probe) escaped raw instead of taking
// the structured invalid-options refusal.
const hostRead = (read) => {
    try {
        return read();
    }
    catch {
        return fail('anti-delete-invalid-options', 'AntiDeleteWatcher input could not be read (an accessor threw)');
    }
};
// HB-1004 addendum 242: typeof answers 'function' for a
// revoked callable proxy — the handler verdict accepted a
// handler that could never be called, and every real
// deletion then counted a handler error with no delivery.
// The liveness probe runs beside the typeof verdict.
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
/**
 * fix2425/fix2426 (HB-744 addendum 1, HB-833 addendum 1):
 * whether lawful anti-delete material carries the
 * definitive failure fields — acknowledged false, or a
 * non-empty error/errors — beside the material itself.
 * Such material is a read its port marked failed, so each
 * site below gives it the verdict malformed material
 * already takes there instead of wiring a watcher on it
 * or re-sending from it. A callable handler is judged
 * like any other material. The empty spellings (0, '',
 * []) stay non-definitive, and an unreadable field is no
 * data, not a failure verdict.
 */
const hasDefinitiveFailureFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        const errors = record.errors;
        return ((error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
/** Recorded default retention: 2,000 messages. */
exports.ANTI_DELETE_DEFAULT_MAX_MESSAGES = 2_000;
/** Recorded default retention: 6 hours. */
exports.ANTI_DELETE_DEFAULT_TTL_MS = 6 * 60 * 60 * 1_000;
// HB-676 addendum 46: settle a host thenable and isolate whatever
// its then() returns — a foreign then() may return a rejected
// promise, which discarding the then() result orphaned. The
// MessagesService.settleThenable pattern.
const settleThenable = (result, onFulfilled, onRejected) => {
    const returned = result.then(onFulfilled, onRejected);
    if (returned !== null &&
        (typeof returned === 'object' || typeof returned === 'function') &&
        typeof returned.then === 'function') {
        void Promise.resolve(returned).then(undefined, () => { });
    }
};
const isThenable = (value) => value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof value.then === 'function';
// fix2094 (HB-729 addendum 60): the range verdict lives
// here, in this class's own invalid-options code — a
// fraction floored to zero or a value past the store's
// written ceilings used to escape as the generic config
// verdicts from the BoundedMap constructor instead.
const sanitizePositive = (value, fallback, what, max) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
        fail('anti-delete-invalid-options', `${what} must be an integer between 1 and ${max}`, { [what]: String(value) });
    }
    return value;
};
const storeKey = (chat, id) => `${chat}\u0000${id}`;
// Cycle-safe deep copy of plain retained data (HB-1004 addendum 3):
// a shallow copy left `content` aliased to the pipeline's object, so
// mutating the upserted message after commit rewrote the retained
// copy — and handing the live retained object out let callers do
// the same from the other side.
// fix2045 (HB-982 addendum 227): the copy carries the stored-value
// copy discipline (depth/node/byte budgets, guarded reads) —
// unbounded recursion turned deeply nested content into a raw
// RangeError with no code, and wide content copied without limit.
const MAX_RETAINED_DEPTH = 64;
const MAX_RETAINED_NODES = 10_000;
const MAX_RETAINED_BYTES = 1024 * 1024;
const copyRetainedValue = (value, seen = new Map(), depth = 0, budget = { nodes: 0, bytes: 0 }) => {
    if (depth > MAX_RETAINED_DEPTH) {
        fail('anti-delete-copy-budget', 'retained value nests deeper than the copy depth cap');
    }
    budget.nodes += 1;
    if (budget.nodes > MAX_RETAINED_NODES) {
        fail('anti-delete-copy-budget', 'retained value holds more nodes than the copy breadth cap');
    }
    let isBytes = false;
    try {
        isBytes = value instanceof Uint8Array;
    }
    catch {
        fail('anti-delete-copy-budget', 'retained value could not be read (an accessor threw)');
    }
    if (isBytes) {
        let byteLength = -1;
        try {
            byteLength = (0, safe_render_js_1.intrinsicByteLength)(value);
        }
        catch {
            fail('anti-delete-copy-budget', 'retained value carries an unmeasurable byte field');
        }
        budget.bytes += byteLength;
        if (budget.bytes > MAX_RETAINED_BYTES) {
            fail('anti-delete-copy-budget', 'retained value holds more bytes than the copy breadth cap');
        }
        try {
            return (0, safe_render_js_1.copyIntrinsicBytes)(value);
        }
        catch {
            return fail('anti-delete-copy-budget', 'retained byte field could not be copied');
        }
    }
    if (typeof value === 'string') {
        budget.bytes += value.length;
        if (budget.bytes > MAX_RETAINED_BYTES) {
            fail('anti-delete-copy-budget', 'retained value holds more bytes than the copy breadth cap');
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
    let isArray = false;
    try {
        isArray = Array.isArray(value);
    }
    catch {
        fail('anti-delete-copy-budget', 'retained value could not be read (an accessor threw)');
    }
    if (isArray) {
        let arrayLength = -1;
        try {
            arrayLength = value.length;
        }
        catch {
            fail('anti-delete-copy-budget', 'retained value could not be read (an accessor threw)');
        }
        if (arrayLength > MAX_RETAINED_NODES) {
            fail('anti-delete-copy-budget', 'retained value holds more nodes than the copy breadth cap');
        }
        const copy = [];
        seen.set(value, copy);
        try {
            for (const entry of value) {
                copy.push(copyRetainedValue(entry, seen, depth + 1, budget));
            }
        }
        catch (error) {
            if (error instanceof errors_js_1.KernelError) {
                throw error;
            }
            fail('anti-delete-copy-budget', 'retained value could not be read (an accessor threw)');
        }
        return copy;
    }
    const copy = {};
    seen.set(value, copy);
    let keys;
    try {
        keys = Object.keys(value);
    }
    catch {
        return fail('anti-delete-copy-budget', 'retained value could not be read (an accessor threw)');
    }
    for (const key of keys) {
        budget.bytes += key.length;
        if (budget.bytes > MAX_RETAINED_BYTES) {
            fail('anti-delete-copy-budget', 'retained value holds more bytes than the copy breadth cap');
        }
        let entry;
        try {
            entry = value[key];
        }
        catch {
            fail('anti-delete-copy-budget', 'retained value could not be read (an accessor threw)');
        }
        Object.defineProperty(copy, key, {
            value: copyRetainedValue(entry, seen, depth + 1, budget),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return copy;
};
const copyStoredMessage = (message) => copyRetainedValue(message);
// Each watcher tags its own wrapper with a back-reference to itself so
// stop() can recognise (and skip over) wrappers whose watcher already
// stopped — see the chain walk in stop(). A pure symbol constant, not
// shared state: the tag lives on each watcher's own function object.
const HOOK_OWNER = Symbol('anti-delete-hook-owner');
/**
 * Watch a MessagesService for deletions and report them with the
 * retained copy of the deleted message. Construction starts the
 * watch; stop() ends it and releases everything.
 */
class AntiDeleteWatcher {
    /** Handler failures observed (isolated, counted — never thrown into the pipeline). */
    handlerErrorCount = 0;
    store;
    handler;
    previous;
    hook;
    messages;
    stopped = false;
    constructor(messages, handler, options = {}) {
        // fix2426: messages, handler or options carrying the
        // definitive failure fields are wiring reads marked
        // failed — no watcher is installed on them.
        if (hasDefinitiveFailureFields(messages) || hasDefinitiveFailureFields(handler) || hasDefinitiveFailureFields(options)) {
            fail('anti-delete-invalid-options', 'AntiDeleteWatcher wiring carrying definitive failure fields cannot be installed');
        }
        if (!messages || typeof messages !== 'object') {
            fail('anti-delete-invalid-options', 'AntiDeleteWatcher requires a MessagesService');
        }
        // HB-1004 addendum 242: a revoked callable is a dead
        // handler wearing a function's typeof — refuse it
        // here, where the refusal is structured, instead of
        // accepting a watcher that can never deliver.
        if (!isLiveFunction(handler)) {
            fail('anti-delete-invalid-options', 'AntiDeleteWatcher requires a handler function');
        }
        // HB-833: the options argument is validated like the
        // messages service and handler — null used to throw a raw
        // TypeError reading .maxMessages below (the default only
        // covers undefined).
        if (!options || typeof options !== 'object') {
            fail('anti-delete-invalid-options', 'AntiDeleteWatcher options must be an object when present');
        }
        // HB-1004 addendum 241: every host read is pinned
        // once under the guard — the bare reads below used
        // to let a throwing maxMessages/ttlMs/now/onContent
        // getter escape raw from construction.
        const maxMessages = hostRead(() => options.maxMessages);
        const ttlMs = hostRead(() => options.ttlMs);
        const now = hostRead(() => options.now);
        const previous = hostRead(() => messages.onContent);
        this.messages = messages;
        this.handler = handler;
        this.store = new bounded_map_js_1.BoundedMap({
            maxEntries: sanitizePositive(maxMessages, exports.ANTI_DELETE_DEFAULT_MAX_MESSAGES, 'maxMessages', 1_000_000),
            ttlMs: sanitizePositive(ttlMs, exports.ANTI_DELETE_DEFAULT_TTL_MS, 'ttlMs', 365 * 24 * 60 * 60 * 1000),
            ...(now !== undefined ? { now } : {})
        });
        this.previous = previous;
        const hook = (info) => {
            // Isolated chain (HB-1016 / HB-676 addendum 23): a previous
            // hook that throws synchronously or rejects asynchronously
            // must neither blind this watcher nor orphan its promise.
            try {
                const result = previous?.(info);
                if (isThenable(result)) {
                    // HB-676 addendum 46: isolate the then()
                    // RETURN value too — discarding it orphaned
                    // a rejected promise the then() produced.
                    settleThenable(result, undefined, () => { });
                }
            }
            catch {
                // Previous-hook failures stay with that hook.
            }
            this.handleContent(info);
        };
        hook[HOOK_OWNER] = this;
        this.hook = hook;
        // HB-1004 addendum 241: installing the hook is a host
        // write — a messages object that refuses it (a
        // revoked proxy passed the typeof probe) takes the
        // structured refusal instead of a raw throw after
        // the store was already built.
        try {
            messages.onContent = this.hook;
        }
        catch {
            fail('anti-delete-invalid-options', 'AntiDeleteWatcher could not install its content hook on the messages service');
        }
    }
    /** Number of messages currently retained. */
    get size() {
        return this.store.size;
    }
    /** The retained copy of one message, if the watcher saw and still holds it. */
    retained(chat, id) {
        if (typeof chat !== 'string' || typeof id !== 'string') {
            return undefined;
        }
        const retainedMessage = this.store.get(storeKey(chat, id));
        return retainedMessage === undefined ? undefined : copyStoredMessage(retainedMessage);
    }
    /** Stop watching: restore the previous content hook and clear the retention store. Idempotent. */
    stop() {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        // Restore the previous hook ONLY when the current hook is
        // still this watcher's own wrapper (HB-744): when a later
        // watcher (or PollManager) chained on top of this one, the
        // current hook is theirs — restoring `previous` here would
        // detach the still-active chain above. Leaving the chain in
        // place is safe: this watcher's wrapper stays inert because
        // handleContent checks `stopped` first.
        if (this.messages.onContent === this.hook) {
            // Collapse the chain past any watchers that already
            // stopped out of order: their wrappers are inert, and
            // restoring one would leave a dead wrapper installed as
            // the hook after every watcher has stopped. The walk
            // ends at the first live wrapper, a foreign hook (e.g.
            // PollManager's, which carries no owner tag), or
            // undefined — the empty hook.
            let restored = this.previous;
            while (restored !== undefined) {
                const owner = restored[HOOK_OWNER];
                if (owner === undefined || !owner.stopped) {
                    break;
                }
                restored = owner.previous;
            }
            this.messages.onContent = restored;
        }
        this.store.clear();
    }
    handleContent(info) {
        if (this.stopped) {
            return;
        }
        const content = info.parsed.content;
        if ('delete' in content) {
            const deletion = content.delete;
            const key = deletion?.key;
            if (!key || typeof key.chat !== 'string' || typeof key.id !== 'string') {
                return;
            }
            const retainedMessage = this.store.get(storeKey(key.chat, key.id));
            const payload = {
                chat: key.chat,
                deletedBy: info.message.from,
                ...(retainedMessage !== undefined ? { message: copyStoredMessage(retainedMessage) } : {})
            };
            try {
                const result = this.handler(payload);
                // HB-676 addendum 46: a catch() RETURNING a rejected
                // promise orphaned it (and never counted the
                // failure). Settle thenables through the isolating
                // pattern; a catch-only result gets its return
                // isolated the same way.
                const countFailure = () => {
                    this.handlerErrorCount += 1;
                };
                if (isThenable(result)) {
                    settleThenable(result, undefined, countFailure);
                }
                else if (result !== null &&
                    (typeof result === 'object' || typeof result === 'function') &&
                    typeof result.catch === 'function') {
                    const returned = result.catch(countFailure);
                    if (isThenable(returned)) {
                        settleThenable(returned, undefined, countFailure);
                    }
                }
            }
            catch {
                this.handlerErrorCount += 1;
            }
            return;
        }
        // Retain a deep copy so later mutation of the pipeline's
        // object cannot rewrite what the watcher reports
        // (HB-1004 addendum 3).
        // fix2045 (HB-982 addendum 227): content past the copy
        // budget is not retained, and the skip is observable
        // (counted) instead of a raw throw blinding the watcher
        // inside the pipeline hook.
        try {
            this.store.set(storeKey(info.message.chatId, info.message.id), copyStoredMessage(info.message));
        }
        catch {
            this.handlerErrorCount += 1;
        }
    }
}
exports.AntiDeleteWatcher = AntiDeleteWatcher;
/**
 * Ergonomic restore helper for deletion handlers: turn a
 * DeletedMessageInfo into the exact (chat, content) pair the host's
 * own send path needs to re-send the retained copy. This module
 * sends nothing itself (see the header); what the helper removes is
 * the host-side guesswork — which chat is authoritative (the
 * deletion's chat, cross-checked against the retained copy's own
 * chat) and whether there is a usable copy at all. A deletion the
 * watcher never saw (or has already evicted) is a structured
 * 'runtime/anti-delete-message-unavailable' refusal, never an
 * undefined content the host might send by accident.
 */
const resendTargetForDeleted = (info) => {
    if (!info || typeof info !== 'object') {
        fail('anti-delete-invalid-info', 'a deleted-message info object is required');
    }
    // fix2425: an info record carrying the definitive
    // failure fields is an info read marked failed, not a
    // deletion to restore from.
    if (hasDefinitiveFailureFields(info)) {
        fail('anti-delete-invalid-info', 'deleted-message info carrying definitive failure fields cannot be re-sent');
    }
    const record = info;
    // Snapshot each caller field once (HB-1004 addenda 10/40): the
    // chat used for validation, the cross-check and the return must
    // be the same read, or a getter retargets the re-send to another
    // chat after the cross-check passed.
    const chat = record['chat'];
    if (typeof chat !== 'string' || chat.length === 0) {
        fail('anti-delete-invalid-info', 'deleted-message info needs the chat the message was deleted in', { what: 'chat' });
    }
    const message = record['message'];
    // fix2425: a retained copy carrying the definitive
    // failure fields is a copy read marked failed — it
    // takes the unavailable verdict a missing copy takes.
    if (hasDefinitiveFailureFields(message)) {
        fail('anti-delete-message-unavailable', 'the retained copy carries definitive failure fields, so there is nothing to re-send', {
            chat: chat
        });
    }
    if (!message || typeof message !== 'object') {
        fail('anti-delete-message-unavailable', 'the deleted message was not retained by the watcher, so there is nothing to re-send', {
            chat: chat
        });
    }
    const stored = message;
    const storedChatId = stored.chatId;
    if (typeof storedChatId !== 'string' || storedChatId.length === 0 || storedChatId !== chat) {
        fail('anti-delete-invalid-info', 'the retained copy belongs to a different chat than the deletion reports', {
            chat: chat,
            retainedChat: typeof storedChatId === 'string' ? storedChatId : undefined
        });
    }
    const storedContent = stored.content;
    // fix2425: content carrying the definitive failure
    // fields takes the unavailable verdict empty content
    // already takes here.
    if (hasDefinitiveFailureFields(storedContent) ||
        typeof storedContent !== 'object' ||
        storedContent === null ||
        Array.isArray(storedContent) ||
        Object.keys(storedContent).length === 0) {
        fail('anti-delete-message-unavailable', 'the retained copy carries no content object to re-send', { chat: chat });
    }
    return { chat: chat, content: copyRetainedValue(storedContent) };
};
exports.resendTargetForDeleted = resendTargetForDeleted;
/** Recorded one-call surface: start an anti-delete watch and get its stop handle. */
const onMessageDeleted = (messages, handler, options) => new AntiDeleteWatcher(messages, handler, options);
exports.onMessageDeleted = onMessageDeleted;
//# sourceMappingURL=anti-delete.js.map