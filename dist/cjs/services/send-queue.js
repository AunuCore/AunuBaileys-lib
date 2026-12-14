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
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const content_js_1 = require("./content.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// HB-1004 addendum 225: Array.isArray on a revoked proxy throws a
// raw TypeError; the guarded probe answers false so the site's
// structured refusal runs instead.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 225: a revoked callable proxy throws on typeof
// probing paths that touch its prototype; probe liveness guarded.
const isLiveFunction = (value) => {
    try {
        return typeof value === 'function' && Object.getPrototypeOf(value) !== undefined;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 82: stringifying a foreign error can itself
// throw (a throwing message getter, a hostile toString) — inside
// the pump's failure capture that raw throw escaped the per-entry
// guard and stranded the entry. Render defensively and cap it.
const safeErrorMessage = (error) => {
    try {
        const text = error instanceof Error ? error.message : String(error);
        return typeof text === 'string' ? text.slice(0, 512) : 'unknown error';
    }
    catch {
        return 'unknown error';
    }
};
const MINUTE_MS = 60_000;
const MAX_CHAT_TIMESTAMPS = 1_000;
/** Chat-id length cap at the queue gate (HB-982 addendum 93), mirroring the send path's caller-string cap: an overlong chat id is no address the send port could ever accept. */
const MAX_CHAT_ID_LENGTH = 256;
/**
 * HB-858 addendum 7: the queue gate binds the target like
 * the send path does — a known chat domain with a digit
 * user part (the named broadcast `status` included, group
 * ids in their dash form). A ghost chat id used to pass the
 * gate, wait out its pacing, stamp the per-minute window,
 * and only then earn the port's refusal, delaying the next
 * legitimate send by a full window.
 */
const isDigitChatAddress = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return false;
    }
    switch (parsed.server) {
        case 's.whatsapp.net':
        case 'hosted':
        case 'lid':
        case 'hosted.lid':
        case 'newsletter':
            return /^\d+$/.test(parsed.user);
        case 'g.us':
            return /^\d+(-\d+)?$/.test(parsed.user);
        case 'broadcast':
            return parsed.user === 'status' || /^\d+$/.test(parsed.user);
        default:
            return false;
    }
};
/**
 * HB-858 addendum 7: the per-chat pacing key is the chat's
 * canonical spelling — device-stripped and
 * leading-zero-normalised. Keyed on the raw string, the
 * bare and device forms of one peer held separate gaps and
 * the per-chat delay was evadable by spelling alone.
 */
const pacingKeyOf = (chatId) => {
    const parsed = (0, jid_js_1.parseJid)(chatId);
    if (parsed === undefined) {
        return chatId;
    }
    const user = parsed.user
        .split('-')
        .map((part) => (/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, '') : part))
        .join('-');
    return `${user}@${parsed.server}`;
};
const MAX_TIMER_MS = 2_147_483_647;
// HB-974 addendum 20: the queue sanitizers take the count
// domain — a fractional cap or gap used to be floored
// silently, so the pacing in force was never the pacing
// configured (a maxPerMinute of 1.9 capped at 1).
const sanitizeGap = (value, what) => {
    if (value === undefined) {
        return 0;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('send-queue-invalid-options', `${what} must be a non-negative safe integer`, { [what]: (0, errors_js_1.safeStringify)(value) });
    }
    return Math.min(MAX_TIMER_MS, value);
};
const sanitizePerMinute = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_PER_MINUTE_LIMIT) {
        fail('send-queue-invalid-options', `maxPerMinute must be an integer in 1..${MAX_PER_MINUTE_LIMIT}`, { maxPerMinute: (0, errors_js_1.safeStringify)(value) });
    }
    return value;
};
const MAX_PER_MINUTE_LIMIT = 100_000;
// HB-676 addendum 99: the port bound takes the same count
// domain as the gaps, but a zero bound would time every send
// out before the port could answer — it is refused, not
// silently read as "no timeout".
const sanitizePortTimeout = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        fail('send-queue-invalid-options', 'portTimeoutMs must be a positive safe integer', { portTimeoutMs: (0, errors_js_1.safeStringify)(value) });
    }
    return Math.min(MAX_TIMER_MS, value);
};
const DEFAULT_MAX_QUEUE_SIZE = 500;
const MAX_QUEUE_SIZE_LIMIT = 100_000;
const sanitizeQueueSize = (value) => {
    if (value === undefined) {
        return DEFAULT_MAX_QUEUE_SIZE;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_QUEUE_SIZE_LIMIT) {
        fail('send-queue-invalid-options', `maxQueueSize must be an integer in 1..${MAX_QUEUE_SIZE_LIMIT}`, {
            maxQueueSize: (0, errors_js_1.safeStringify)(value)
        });
    }
    return value;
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
    canonicalizeChatId;
    portTimeoutMs;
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
    /** The in-flight port call's timeout timer and its rejecter, while a bounded send runs (HB-676 addendum 99). */
    portTimer;
    portReject;
    constructor(port, options = {}) {
        if (!isLiveFunction(port)) {
            fail('send-queue-invalid-options', 'SendQueue requires a send port function');
        }
        // HB-842: the options argument is validated like the port —
        // null used to throw a raw TypeError reading .minDelayMs
        // below (the default only covers undefined).
        // HB-975 addenda 28/47: an array is not an options record.
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            fail('send-queue-invalid-options', 'SendQueue options must be an object when present');
        }
        // HB-1004 addendum 28: snapshot every option exactly
        // once — a getter `now` used to validate as a function
        // and store 42, so every send rejected at pump time.
        // HB-1004 addendum 126: the snapshot reads are guarded — a
        // throwing options getter escaped raw from the constructor.
        let minDelayMs;
        let perChatDelayMs;
        let maxPerMinute;
        let maxQueueSize;
        let canonicalizeChatIdOption;
        let portTimeoutMsOption;
        let nowOption;
        let sleepOption;
        try {
            minDelayMs = options.minDelayMs;
            perChatDelayMs = options.perChatDelayMs;
            maxPerMinute = options.maxPerMinute;
            maxQueueSize = options.maxQueueSize;
            canonicalizeChatIdOption = options.canonicalizeChatId;
            portTimeoutMsOption = options.portTimeoutMs;
            nowOption = options.now;
            sleepOption = options.sleep;
        }
        catch {
            fail('send-queue-invalid-options', 'SendQueue options could not be read');
        }
        this.port = port;
        this.minDelayMs = sanitizeGap(minDelayMs, 'minDelayMs');
        this.perChatDelayMs = sanitizeGap(perChatDelayMs, 'perChatDelayMs');
        this.maxPerMinute = sanitizePerMinute(maxPerMinute);
        this.maxQueueSize = sanitizeQueueSize(maxQueueSize);
        if (canonicalizeChatIdOption !== undefined && typeof canonicalizeChatIdOption !== 'function') {
            fail('send-queue-invalid-options', 'canonicalizeChatId must be a function when supplied', { canonicalizeChatId: typeof canonicalizeChatIdOption });
        }
        this.canonicalizeChatId = canonicalizeChatIdOption;
        this.portTimeoutMs = sanitizePortTimeout(portTimeoutMsOption);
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
        // HB-982 addendum 93: the length cap joins the same gate —
        // a 100,000-character chatId was accepted and stored as a
        // pacing-map key, though the send path refuses it.
        // HB-858 addendum 7: the digit chat binding joins it
        // too — a ghost chatId is refused here, before any
        // pacing wait or window stamp, instead of burning a
        // per-minute slot on a send that can never leave.
        if (typeof chatId !== 'string' || chatId.length === 0 || chatId.length > MAX_CHAT_ID_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatId) || !isDigitChatAddress(chatId)) {
            return Promise.reject(new errors_js_1.KernelError('runtime/send-queue-invalid-entry', 'a queued send needs a chatId naming a recorded chat address'));
        }
        // HB-975 addenda 28/47: an array is not a content record.
        if (!content || typeof content !== 'object' || isArrayValue(content)) {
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
    /**
     * Resolve when nothing is waiting and no send is in flight.
     * A disposed queue is terminal — nothing more will start —
     * so idle resolves at once after dispose() even while an
     * unbounded in-flight port call is still settling on its
     * own (HB-676 addendum 99: idle used to hang behind a hung
     * port forever, dispose() included).
     */
    idle() {
        if (this.disposed || (!this.running && this.entries.length === 0)) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this.idleWaiters.push(resolve);
        });
    }
    /**
     * The per-chat pacing key for one send (HB-858 addenda 7
     * and 11): the host canonicalizer, when bound, maps the
     * chat id to its canonical identity first (LID and
     * phone-number forms of one peer land on one key); the
     * spelling normalisation then applies to whichever form
     * keying uses. A canonicalizer that throws or answers a
     * non-string/empty value degrades to spelling-only keying
     * — a broken identity shim must not break the queue.
     */
    pacingKey(chatId) {
        if (this.canonicalizeChatId !== undefined) {
            try {
                const canonical = this.canonicalizeChatId(chatId);
                if (typeof canonical === 'string' && canonical.length > 0) {
                    return pacingKeyOf(canonical);
                }
            }
            catch {
                // Fall through to spelling-only keying.
            }
        }
        return pacingKeyOf(chatId);
    }
    /**
     * One send-port call (HB-676 addendum 99). With a port
     * timeout bound, the call races a queue-owned timer: the
     * timer is cleared the moment the port settles, fires a
     * structural timeout rejection when the bound passes, and
     * dispose() cuts it short (no timer outlives the queue).
     * The port result is adopted either way, so a then()
     * returning a rejected promise cannot orphan it — and a
     * port settling after its timeout settles into handlers
     * that are already attached, never an orphan.
     */
    callPort(entry) {
        // HB-676 addendum 53: adopt the port result so a
        // then() returning a rejected promise cannot
        // orphan that rejection.
        const portPromise = (0, thenable_js_1.adoptThenable)(this.port(entry.chatId, entry.content));
        if (this.portTimeoutMs === undefined) {
            return portPromise;
        }
        const timeoutMs = this.portTimeoutMs;
        return new Promise((resolve, reject) => {
            const clearPortTimer = () => {
                if (this.portTimer !== undefined) {
                    clearTimeout(this.portTimer);
                    this.portTimer = undefined;
                }
                this.portReject = undefined;
            };
            this.portReject = reject;
            this.portTimer = setTimeout(() => {
                clearPortTimer();
                reject(new errors_js_1.KernelError('runtime/send-queue-port-timeout', `the send port did not settle within ${timeoutMs} ms; the entry was timed out`, {
                    portTimeoutMs: timeoutMs
                }));
            }, timeoutMs);
            portPromise.then((value) => {
                clearPortTimer();
                resolve(value);
            }, (error) => {
                clearPortTimer();
                reject(error);
            });
        });
    }
    /**
     * Reject every waiting entry and stop the queue. An unbounded
     * in-flight send settles on its own; a bounded one is cut
     * short with the disposed verdict so its timer never
     * outlives the queue (HB-676 addendum 99). An entry still
     * in its pacing wait is cut short and rejected at once
     * (HB-996), and idle waiters settle immediately — none of
     * them hangs until a timer happens to expire.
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
        // HB-676 addendum 99: an armed port timeout is cut
        // short here — its timer must not outlive the queue,
        // and the in-flight entry it guards settles with the
        // disposed verdict instead of hanging until the bound.
        // An unbounded in-flight send keeps the documented
        // must-settle contract and settles on its own.
        if (this.portTimer !== undefined) {
            clearTimeout(this.portTimer);
            this.portTimer = undefined;
            const portReject = this.portReject;
            this.portReject = undefined;
            portReject?.(new errors_js_1.KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'));
        }
        const waiting = this.entries.splice(0, this.entries.length);
        for (const entry of waiting) {
            entry.reject(new errors_js_1.KernelError('runtime/send-queue-disposed', 'this send queue has been disposed'));
        }
        this.lastChatStartAt.clear();
        this.recentStarts.length = 0;
        // HB-676 addendum 99: idle waiters settle at dispose
        // unconditionally — the queue is terminal, so waiting
        // for the pump to drain behind a hung port would hang
        // them forever.
        const idleWaiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const resolve of idleWaiters) {
            resolve();
        }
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
                    // HB-858 addendum 7: the per-chat stamp keys
                    // on the canonical spelling, matching
                    // waitForSlot's lookup. Addendum 11: the
                    // host identity canonicalizer, when bound,
                    // keys both spellings of one peer together.
                    this.lastChatStartAt.set(this.pacingKey(entry.chatId), startedAt);
                    // Start times are recorded ONLY when a per-minute cap
                    // is configured (HB-610): the rolling window is the
                    // array's only reader, and uncapped it was pushed on
                    // every send and never pruned — unbounded dead weight
                    // for the queue's whole lifetime (invariant A).
                    if (this.maxPerMinute !== undefined) {
                        this.recentStarts.push(startedAt);
                    }
                    try {
                        entry.resolve(await this.callPort(entry));
                    }
                    catch (error) {
                        entry.reject(error);
                    }
                }
                catch (error) {
                    entry.reject(error instanceof errors_js_1.KernelError
                        ? error
                        : new errors_js_1.KernelError('runtime/send-queue-wait-failed', 'the send queue pacing wait failed for this entry', {
                            cause: safeErrorMessage(error)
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
        // HB-1004 addendum 109: a clock that throws when called
        // degrades to the wall clock — the raw throw used to
        // escape the pacing wait as a foreign error.
        try {
            const value = this.now();
            return Number.isFinite(value) ? value : Date.now();
        }
        catch {
            return Date.now();
        }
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
            const lastChat = this.lastChatStartAt.get(this.pacingKey(chatId));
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
            // HB-676 addendum 47: adopt before racing so a then()
            // returning a rejected promise cannot orphan it.
            return Promise.race([(0, thenable_js_1.adoptThenable)(this.sleep(ms)), this.disposedSignal]);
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