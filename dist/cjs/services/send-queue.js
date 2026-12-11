"use strict";
// Send queue (D-1487-I) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry I, written before this
// code; sourced from the recorded surface description):
// - the surface is a queue created with { minDelayMs, perChatDelayMs,
//   maxPerMinute } (recorded example: 1500 / 3000 / 20);
// - queue.send(jid, content) enqueues a message for a chat;
// - queue.idle() resolves when the queue has drained;
// - the queue spaces sends out: a global gap, a per-chat gap and a
//   per-minute cap.
//
// The queue is serial: one send runs at a time, in FIFO order, and
// the gaps are measured from send start times (the per-minute cap is
// a rolling 60-second window over start times). Sending itself runs
// through a caller-injected port — the caller wires the tree's
// MessagesService.send — so this module owns pacing only.
//
// All state lives in the queue instance (no module singleton). One
// entry's failure settles only that entry's promise; the queue keeps
// draining. dispose() rejects the entries still waiting with
// 'runtime/send-queue-disposed' and releases all bookkeeping (the
// per-chat timestamp map is bounded). The waiting-entry list itself
// is capped (maxQueueSize, default 500 — HB-615): a send that
// arrives at a full queue rejects with 'runtime/send-queue-full'
// instead of growing the list without bound.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createSendQueue = exports.SendQueue = void 0;
const errors_js_1 = require("../kernel/errors.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const content_js_1 = require("./content.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
const MINUTE_MS = 60_000;
const MAX_CHAT_TIMESTAMPS = 1_000;
const MAX_TIMER_MS = 2_147_483_647;
const sanitizeGap = (value, what) => {
    if (value === undefined) {
        return 0;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        fail('send-queue-invalid-options', `${what} must be a finite non-negative number`, { [what]: String(value) });
    }
    return Math.min(MAX_TIMER_MS, Math.floor(value));
};
const sanitizePerMinute = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        fail('send-queue-invalid-options', 'maxPerMinute must be a finite number of at least 1', { maxPerMinute: String(value) });
    }
    return Math.floor(value);
};
const DEFAULT_MAX_QUEUE_SIZE = 500;
const MAX_QUEUE_SIZE_LIMIT = 100_000;
const sanitizeQueueSize = (value) => {
    if (value === undefined) {
        return DEFAULT_MAX_QUEUE_SIZE;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > MAX_QUEUE_SIZE_LIMIT) {
        fail('send-queue-invalid-options', `maxQueueSize must be a finite integer in 1..${MAX_QUEUE_SIZE_LIMIT}`, {
            maxQueueSize: String(value)
        });
    }
    return Math.floor(value);
};
// The default pacing wait is owned by the queue instance (below) so
// dispose() can clear its timer; there is no module-level sleep whose
// timer would outlive the queue (HB-996, invariant A).
/** A paced, serial send queue over an injected send port. */
class SendQueue {
    port;
    minDelayMs;
    perChatDelayMs;
    maxPerMinute;
    maxQueueSize;
    now;
    sleep;
    entries = [];
    lastChatStartAt = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_CHAT_TIMESTAMPS });
    recentStarts = [];
    lastGlobalStartAt;
    running = false;
    disposed = false;
    idleWaiters = [];
    /** Resolved by dispose(); races an injected pacing sleep (HB-996). */
    disposedSignal;
    resolveDisposed = () => { };
    /** The default pacing timer and its resolver, while a wait runs (HB-996). */
    pacingTimer;
    pacingResolve;
    constructor(port, options = {}) {
        if (typeof port !== 'function') {
            fail('send-queue-invalid-options', 'SendQueue requires a send port function');
        }
        // HB-842: the options argument is validated like the port —
        // null used to throw a raw TypeError reading .minDelayMs
        // below (the default only covers undefined).
        if (!options || typeof options !== 'object') {
            fail('send-queue-invalid-options', 'SendQueue options must be an object when present');
        }
        // HB-1004 addendum 28: snapshot every option exactly
        // once — a getter `now` used to validate as a function
        // and store 42, so every send rejected at pump time.
        const minDelayMs = options.minDelayMs;
        const perChatDelayMs = options.perChatDelayMs;
        const maxPerMinute = options.maxPerMinute;
        const maxQueueSize = options.maxQueueSize;
        const nowOption = options.now;
        const sleepOption = options.sleep;
        this.port = port;
        this.minDelayMs = sanitizeGap(minDelayMs, 'minDelayMs');
        this.perChatDelayMs = sanitizeGap(perChatDelayMs, 'perChatDelayMs');
        this.maxPerMinute = sanitizePerMinute(maxPerMinute);
        this.maxQueueSize = sanitizeQueueSize(maxQueueSize);
        // The injected clock/wait are validated like the port (HB-676):
        // a non-function now/sleep used to pass construction and then
        // throw inside pump(), where the failure dropped a shifted
        // entry and orphaned the caller's promise.
        if (nowOption !== undefined && typeof nowOption !== 'function') {
            fail('send-queue-invalid-options', 'now must be a function when supplied', { now: typeof nowOption });
        }
        if (sleepOption !== undefined && typeof sleepOption !== 'function') {
            fail('send-queue-invalid-options', 'sleep must be a function when supplied', { sleep: typeof sleepOption });
        }
        this.now = nowOption ?? Date.now;
        this.sleep = sleepOption;
        this.disposedSignal = new Promise((resolve) => {
            this.resolveDisposed = resolve;
        });
    }
    /** Entries waiting to be sent (the in-flight entry is not counted). */
    get pending() {
        return this.entries.length;
    }
    get isDisposed() {
        return this.disposed;
    }
    /**
     * Enqueue one message. The returned promise settles with the send
     * port's own result or failure for this entry.
     */
    send(chatId, content) {
        if (this.disposed) {
            return Promise.reject(new errors_js_1.KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'));
        }
        // HB-1018 addendum 1: a whitespace-bearing chatId is no
        // address — it used to ride through to the send port.
        if (typeof chatId !== 'string' || chatId.length === 0 || /[\s\u0000-\u001f\u007f]/.test(chatId)) {
            return Promise.reject(new errors_js_1.KernelError('runtime/send-queue-invalid-entry', 'a queued send needs a non-empty chatId'));
        }
        if (!content || typeof content !== 'object') {
            return Promise.reject(new errors_js_1.KernelError('runtime/send-queue-invalid-entry', 'a queued send needs a content object'));
        }
        if (this.entries.length >= this.maxQueueSize) {
            return Promise.reject(new errors_js_1.KernelError('runtime/send-queue-full', `this send queue is full (${this.maxQueueSize} entries waiting); the send was not enqueued`, {
                maxQueueSize: this.maxQueueSize,
                pending: this.entries.length
            }));
        }
        // Snapshot the content at enqueue (HB-1004 addendum 52):
        // the entry used to hold the caller's live object through
        // the pacing wait, so a mutation after enqueue changed
        // the message that eventually left. A snapshot failure
        // (nesting past the bound) rejects this entry structurally
        // instead of throwing raw out of send().
        let snapshot;
        try {
            snapshot = (0, content_js_1.snapshotPlainValue)(content);
        }
        catch (error) {
            return Promise.reject(error);
        }
        return new Promise((resolve, reject) => {
            this.entries.push({ chatId, content: snapshot, resolve, reject });
            void this.pump();
        });
    }
    /** Resolve when nothing is waiting and no send is in flight. */
    idle() {
        if (!this.running && this.entries.length === 0) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this.idleWaiters.push(resolve);
        });
    }
    /**
     * Reject every waiting entry and stop the queue. An in-flight send
     * settles on its own; an entry still in its pacing wait is cut
     * short and rejected at once (HB-996) instead of hanging — with
     * `idle()` — until the pacing timer happens to expire.
     */
    dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.resolveDisposed();
        if (this.pacingTimer !== undefined) {
            clearTimeout(this.pacingTimer);
            this.pacingTimer = undefined;
        }
        const pacingResolve = this.pacingResolve;
        this.pacingResolve = undefined;
        pacingResolve?.();
        const waiting = this.entries.splice(0, this.entries.length);
        for (const entry of waiting) {
            entry.reject(new errors_js_1.KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'));
        }
        this.lastChatStartAt.clear();
        this.recentStarts.length = 0;
        this.notifyIdle();
    }
    async pump() {
        if (this.running) {
            return;
        }
        this.running = true;
        try {
            for (;;) {
                const entry = this.entries.shift();
                if (entry === undefined) {
                    break;
                }
                if (this.disposed) {
                    entry.reject(new errors_js_1.KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'));
                    continue;
                }
                // The whole per-entry body is guarded (HB-676): the
                // entry is already shifted, so a throwing injected
                // clock/wait (waitForSlot, now) must reject THIS entry
                // and let the loop continue — an exception escaping
                // pump() dropped the entry (its caller's promise hung
                // forever) and left pump()'s own promise an unhandled
                // rejection.
                try {
                    await this.waitForSlot(entry.chatId);
                    if (this.disposed) {
                        entry.reject(new errors_js_1.KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'));
                        continue;
                    }
                    const startedAt = this.safeNow();
                    this.lastGlobalStartAt = startedAt;
                    this.lastChatStartAt.set(entry.chatId, startedAt);
                    // Start times are recorded ONLY when a per-minute cap
                    // is configured (HB-610): the rolling window is the
                    // array's only reader, and uncapped it was pushed on
                    // every send and never pruned — unbounded dead weight
                    // for the queue's whole lifetime (invariant A).
                    if (this.maxPerMinute !== undefined) {
                        this.recentStarts.push(startedAt);
                    }
                    try {
                        entry.resolve(await this.port(entry.chatId, entry.content));
                    }
                    catch (error) {
                        entry.reject(error);
                    }
                }
                catch (error) {
                    entry.reject(error instanceof errors_js_1.KernelError
                        ? error
                        : new errors_js_1.KernelError('runtime/send-queue-wait-failed', 'the send queue pacing wait failed for this entry', {
                            cause: error instanceof Error ? error.message : String(error)
                        }));
                }
            }
        }
        finally {
            this.running = false;
            this.notifyIdle();
        }
    }
    /**
     * The injected clock's value, sanitised at the point of use
     * (HB-676 addendum 3): a host clock returning NaN or Infinity
     * passes the constructor's typeof check, and the raw value used
     * to spin waitForSlot forever (waitMs NaN is never <= 0, and
     * sleep(NaN) resolves in ~1 ms) with the caller's promise never
     * settling. A non-finite reading falls back to the wall clock,
     * the pattern content.ts already uses for its injected clock.
     */
    safeNow() {
        const value = this.now();
        return Number.isFinite(value) ? value : Date.now();
    }
    /** Wait until the global gap, the per-chat gap and the per-minute cap all allow the next start. */
    async waitForSlot(chatId) {
        // HB-676 addendum 32: a finite but frozen injected clock
        // plus an instantly-resolving sleep left waitMs constant
        // forever — a microtask spin that starved dispose() and
        // every host timer. A wait that does not shrink across
        // sleeps is a broken pacing shim, not a wait: fail this
        // entry structurally instead of spinning. The iteration
        // ceiling is the backstop for a wait shrinking too slowly
        // to ever finish.
        let previousWaitMs = Number.POSITIVE_INFINITY;
        let stagnantWaits = 0;
        let firstWaitMs;
        const waitStartedAt = Date.now();
        for (let iteration = 0;; iteration++) {
            if (iteration > 10_000) {
                fail('send-queue-wait-failed', 'the send queue pacing wait did not converge');
            }
            const now = this.safeNow();
            let waitMs = 0;
            if (this.lastGlobalStartAt !== undefined) {
                waitMs = Math.max(waitMs, this.lastGlobalStartAt + this.minDelayMs - now);
            }
            const lastChat = this.lastChatStartAt.get(chatId);
            if (lastChat !== undefined) {
                waitMs = Math.max(waitMs, lastChat + this.perChatDelayMs - now);
            }
            if (this.maxPerMinute !== undefined) {
                while (this.recentStarts.length > 0 && now - this.recentStarts[0] >= MINUTE_MS) {
                    this.recentStarts.shift();
                }
                if (this.recentStarts.length >= this.maxPerMinute) {
                    waitMs = Math.max(waitMs, this.recentStarts[0] + MINUTE_MS - now);
                }
            }
            // `!(waitMs > 0)` rather than `waitMs <= 0` (HB-676
            // addendum 3): a NaN wait — from a poisoned start stamp —
            // also ends the wait instead of spinning on sleep(NaN).
            if (!(waitMs > 0)) {
                return;
            }
            if (waitMs >= previousWaitMs) {
                stagnantWaits++;
                if (stagnantWaits >= 8) {
                    fail('send-queue-wait-failed', 'the send queue pacing clock did not advance across sleeps');
                }
            }
            else {
                stagnantWaits = 0;
            }
            if (firstWaitMs === undefined) {
                firstWaitMs = waitMs;
            }
            else if (Date.now() - waitStartedAt > firstWaitMs + 1_000) {
                // Real time already covers the whole first wait, yet
                // the pacing clock still demands more: it is frozen
                // behind a real sleep (the wedge facet).
                fail('send-queue-wait-failed', 'the send queue pacing clock did not advance across sleeps');
            }
            previousWaitMs = waitMs;
            await this.pacingSleep(waitMs);
            if (this.disposed) {
                return;
            }
        }
    }
    /**
     * One pacing wait, interruptible by dispose() (HB-996). The
     * default wait is a queue-owned timer dispose() clears, so no
     * timer survives the queue; an injected sleep cannot be
     * cancelled from here, so it is raced against the dispose signal
     * (its own timer stays the injector's to own) and the entry
     * settles immediately either way.
     */
    pacingSleep(ms) {
        if (this.sleep !== undefined) {
            return Promise.race([this.sleep(ms), this.disposedSignal]);
        }
        return new Promise((resolve) => {
            this.pacingResolve = resolve;
            this.pacingTimer = setTimeout(() => {
                this.pacingTimer = undefined;
                this.pacingResolve = undefined;
                resolve();
            }, ms);
        });
    }
    notifyIdle() {
        if (this.running || this.entries.length > 0) {
            return;
        }
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const resolve of waiters) {
            resolve();
        }
    }
}
exports.SendQueue = SendQueue;
/** Recorded one-call surface: build a send queue over a send port. */
const createSendQueue = (port, options) => new SendQueue(port, options);
exports.createSendQueue = createSendQueue;
//# sourceMappingURL=send-queue.js.map