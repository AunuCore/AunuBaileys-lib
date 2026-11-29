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
exports.onMessageDeleted = exports.AntiDeleteWatcher = exports.ANTI_DELETE_DEFAULT_TTL_MS = exports.ANTI_DELETE_DEFAULT_MAX_MESSAGES = void 0;
const errors_js_1 = require("../kernel/errors.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
/** Recorded default retention: 2,000 messages. */
exports.ANTI_DELETE_DEFAULT_MAX_MESSAGES = 2_000;
/** Recorded default retention: 6 hours. */
exports.ANTI_DELETE_DEFAULT_TTL_MS = 6 * 60 * 60 * 1_000;
const sanitizePositive = (value, fallback, what) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        fail('anti-delete-invalid-options', `${what} must be a positive finite number`, { [what]: String(value) });
    }
    return Math.floor(value);
};
const storeKey = (chat, id) => `${chat}\u0000${id}`;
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
    messages;
    stopped = false;
    constructor(messages, handler, options = {}) {
        if (!messages || typeof messages !== 'object') {
            fail('anti-delete-invalid-options', 'AntiDeleteWatcher requires a MessagesService');
        }
        if (typeof handler !== 'function') {
            fail('anti-delete-invalid-options', 'AntiDeleteWatcher requires a handler function');
        }
        this.messages = messages;
        this.handler = handler;
        this.store = new bounded_map_js_1.BoundedMap({
            maxEntries: sanitizePositive(options.maxMessages, exports.ANTI_DELETE_DEFAULT_MAX_MESSAGES, 'maxMessages'),
            ttlMs: sanitizePositive(options.ttlMs, exports.ANTI_DELETE_DEFAULT_TTL_MS, 'ttlMs'),
            ...(options.now !== undefined ? { now: options.now } : {})
        });
        this.previous = messages.onContent;
        const previous = this.previous;
        messages.onContent = (info) => {
            previous?.(info);
            this.handleContent(info);
        };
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
        return this.store.get(storeKey(chat, id));
    }
    /** Stop watching: restore the previous content hook and clear the retention store. Idempotent. */
    stop() {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        if (this.messages.onContent !== undefined && this.previous !== undefined) {
            this.messages.onContent = this.previous;
        }
        else if (this.previous === undefined) {
            this.messages.onContent = undefined;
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
                ...(retainedMessage !== undefined ? { message: retainedMessage } : {})
            };
            try {
                const result = this.handler(payload);
                if (result && typeof result.catch === 'function') {
                    ;
                    result.catch(() => {
                        this.handlerErrorCount += 1;
                    });
                }
            }
            catch {
                this.handlerErrorCount += 1;
            }
            return;
        }
        // Retain a shallow copy so later mutation of the pipeline's
        // object cannot rewrite what the watcher reports.
        this.store.set(storeKey(info.message.chatId, info.message.id), { ...info.message });
    }
}
exports.AntiDeleteWatcher = AntiDeleteWatcher;
/** Recorded one-call surface: start an anti-delete watch and get its stop handle. */
const onMessageDeleted = (messages, handler, options) => new AntiDeleteWatcher(messages, handler, options);
exports.onMessageDeleted = onMessageDeleted;
//# sourceMappingURL=anti-delete.js.map