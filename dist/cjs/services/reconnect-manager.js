"use strict";
// Reconnect manager (D-1487-D) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry D, written before this
// code; sourced from the recorded surface description):
// - the factory shape is createReconnectManager({ connect, onSocket,
//   versionProvider, onGiveUp });
// - connect is called with { version } when a version is known;
// - the wait between attempts is 1 s, 2 s, 4 s, ... capped at 30 s;
// - a logged-out session is never reconnected;
// - two sockets never run at once.
//
// NOT recorded, and therefore NOT invented here: the close code or
// reason string that marks a logged-out session (this tree records
// none). The manager therefore takes the logout signal through a
// caller predicate port (`isLoggedOutClose`); without the predicate,
// every unexpected close is reconnected and the recorded "never
// reconnect a logged-out session" rule is the caller's to wire.
//
// The socket is a port (this tree's own contract): anything with an
// event subscription for 'close' / 'connection', a connect() and an
// optional end(). The tree's Client satisfies it structurally.
//
// Ownership (HB-671): the manager is the ONLY reconnect driver for a
// socket it manages. A socket whose close the manager has observed is
// ended before any replacement is built, so a socket that also
// reconnects itself (the tree's Client with its internal reconnect
// enabled) cannot keep a second live session running alongside the
// manager's next socket — "two sockets never run at once" includes
// across reconnect cycles. Hosts composing the manager over such a
// socket should still disable the socket's own reconnect where they
// can; the end-on-close here is the enforcement when they do not.
//
// All state lives in the manager instance (no module singleton).
// Every timer is owned by the instance and cancelled by dispose();
// dispose() returns the manager to zero subscriptions and zero
// pending waits. Malformed options fail with structured KernelErrors
// whose code starts with 'runtime/'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createReconnectManager = exports.RECONNECT_END_TIMEOUT_MS = exports.RECONNECT_CONNECT_TIMEOUT_MS = exports.RECONNECT_VERSION_TIMEOUT_MS = exports.RECONNECT_MAX_DELAY_MS = exports.RECONNECT_BASE_DELAY_MS = void 0;
const index_js_1 = require("../kernel/transport/index.js");
const errors_js_1 = require("../kernel/errors.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
/** Recorded backoff shape: 1 s base, doubling, 30 s cap. */
exports.RECONNECT_BASE_DELAY_MS = 1_000;
exports.RECONNECT_MAX_DELAY_MS = 30_000;
/** Default bound on one versionProvider() call (HB-798): mirrors the version fetch's own 10 s budget. */
exports.RECONNECT_VERSION_TIMEOUT_MS = 10_000;
/** Default bound on one factory connect() call (HB-798): mirrors the client handshake budget. */
exports.RECONNECT_CONNECT_TIMEOUT_MS = 30_000;
/** Default bound on one socket end() call (HB-798): mirrors the client flush bound for end(). */
exports.RECONNECT_END_TIMEOUT_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;
const sanitizeAttempts = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        fail('reconnect-invalid-options', 'maxAttempts must be a positive safe integer when present', { maxAttempts: String(value) });
    }
    return value;
};
const sanitizeTimeoutMs = (value, fallback, name) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        fail('reconnect-invalid-options', `${name} must be a positive finite number of milliseconds when present`, { [name]: String(value) });
    }
    return Math.min(Math.round(value), MAX_TIMER_MS);
};
/**
 * The shape a factory result must have before the manager may store,
 * subscribe to, or end it (HB-791): an object carrying an
 * `events.on` function and a `connect` function. Anything else
 * (null, `{}`, undefined) is a failed attempt, never a socket.
 */
const hasSocketShape = (value) => {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    const events = value.events;
    if (events === null || typeof events !== 'object') {
        return false;
    }
    return typeof events.on === 'function' && typeof value.connect === 'function';
};
/** A thenable is any object/function with a callable `then` — the minimum an injected sleep must return for `await` to actually wait (HB-676 add. 6). */
const isThenable = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    return typeof value.then === 'function';
};
const sanitizeVersion = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
        return undefined;
    }
    for (const part of value) {
        if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0) {
            return undefined;
        }
    }
    return [...value];
};
class ReconnectManagerImpl {
    options;
    maxAttempts;
    versionTimeoutMs;
    connectTimeoutMs;
    endTimeoutMs;
    socket;
    unsubscribes = [];
    started = false;
    disposed = false;
    gaveUp = false;
    attemptCount = 0;
    generation = 0;
    cancelWait;
    /** Sockets this manager has already ended: end() must land exactly once per socket, however many teardown paths (dispose, generation race, close handoff) reach for it. */
    endedSockets = new WeakSet();
    /** Resolved by dispose(); wakes a loop parked on a connected socket so the loop promise settles instead of outliving the manager. */
    disposedSignal;
    resolveDisposed = () => { };
    /** Settles the promise start() awaits: the first successful connect, or the loop ending before one. */
    settleFirst;
    constructor(options) {
        if (!options || typeof options !== 'object' || typeof options.connect !== 'function') {
            fail('reconnect-invalid-options', 'createReconnectManager requires an options object with a connect function');
        }
        if (options.sleep !== undefined && typeof options.sleep !== 'function') {
            fail('reconnect-invalid-options', 'sleep must be a function when present', { sleep: typeof options.sleep });
        }
        this.options = options;
        this.maxAttempts = sanitizeAttempts(options.maxAttempts);
        this.versionTimeoutMs = sanitizeTimeoutMs(options.versionTimeoutMs, exports.RECONNECT_VERSION_TIMEOUT_MS, 'versionTimeoutMs');
        this.connectTimeoutMs = sanitizeTimeoutMs(options.connectTimeoutMs, exports.RECONNECT_CONNECT_TIMEOUT_MS, 'connectTimeoutMs');
        this.endTimeoutMs = sanitizeTimeoutMs(options.endTimeoutMs, exports.RECONNECT_END_TIMEOUT_MS, 'endTimeoutMs');
        this.disposedSignal = new Promise((resolve) => {
            this.resolveDisposed = resolve;
        });
    }
    get attempts() {
        return this.attemptCount;
    }
    get running() {
        return this.started && !this.disposed && !this.gaveUp;
    }
    async start() {
        if (this.disposed) {
            fail('reconnect-disposed', 'a disposed reconnect manager cannot be started');
        }
        if (this.started) {
            fail('reconnect-already-started', 'this reconnect manager is already started; two sockets never run at once');
        }
        this.started = true;
        const first = new Promise((resolve) => {
            this.settleFirst = resolve;
        });
        // The loop is the single owner of the retry chain and never
        // rejects (runLoop guards its own body); start() settles when
        // the first attempt connects or the loop ends before one.
        void this.runLoop();
        await first;
    }
    async dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.generation += 1;
        this.resolveDisposed();
        this.cancelWait?.();
        this.cancelWait = undefined;
        // The live socket is ENDED, not merely unsubscribed and
        // forgotten (HB-659 + add. 1): the manager holds the only
        // reference, so a teardown that only drops it leaks a live
        // socket (and its timers) that nobody can ever close again.
        // This also covers a socket whose connect() is still in
        // flight — it is already assigned to this.socket before that
        // await — and endQuietly's once-guard keeps the attempt loop's
        // own stopped-path ending from doubling this one (HB-681).
        const socket = this.socket;
        this.teardownSocket();
        if (socket !== undefined) {
            await this.endQuietly(socket);
        }
    }
    /**
     * The one retry driver: an iterative loop, not a recursive chain
     * of awaits (HB-635 — a recursive scheduleRetry retained one async
     * frame plus the torn-down socket per failed cycle, growing
     * without bound). Each iteration runs one connect cycle, decides
     * its single outcome, waits the recorded backoff once, and
     * iterates. Nothing outside this loop ever schedules an attempt,
     * so parallel chains cannot exist (HB-617).
     */
    async runLoop() {
        try {
            while (this.running) {
                const outcome = await this.attemptOnce();
                if (outcome.kind === 'stopped' || !this.running) {
                    return;
                }
                if (outcome.kind === 'connected') {
                    const info = outcome.closeInfo;
                    if (info?.unexpected === false) {
                        // A deliberate close is not a reconnect trigger:
                        // the loop ends, the manager stays started.
                        return;
                    }
                    if (this.options.isLoggedOutClose !== undefined && this.safeIsLoggedOut(info)) {
                        this.giveUp(info?.code);
                        return;
                    }
                    if (!(await this.backoffOrGiveUp(info?.code))) {
                        return;
                    }
                }
                else {
                    // A close that accompanied the failed attempt may
                    // still carry the logout signal: a logged-out
                    // session is never reconnected, whichever surface
                    // reported the failure first.
                    if (outcome.closeInfo !== undefined &&
                        this.options.isLoggedOutClose !== undefined &&
                        this.safeIsLoggedOut(outcome.closeInfo)) {
                        this.giveUp(outcome.closeInfo?.code);
                        return;
                    }
                    if (!(await this.backoffOrGiveUp(undefined))) {
                        return;
                    }
                }
            }
        }
        catch {
            // The loop owns the chain: an unexpected failure inside a
            // cycle (e.g. a rejecting injected sleep) ends the loop
            // instead of escaping as an orphan rejection — start() may
            // already have settled, and dispose() stays a clean no-op.
        }
        finally {
            this.settleFirst?.();
            this.settleFirst = undefined;
        }
    }
    /**
     * Settle one injected promise against a named bound (HB-798): an
     * injected promise that never settles — versionProvider, the
     * factory connect, a socket's end — must fail its caller at the
     * bound instead of parking the loop (or dispose()) forever.
     * Resolves { ok: false } when the bound elapses first; a
     * settlement inside the bound passes its value through, and a
     * rejection inside the bound propagates to the caller's existing
     * catch. The timer is owned by the race and always cleared; the
     * losing promise keeps the race's handlers, so a late settlement
     * can never surface as an orphan rejection.
     */
    async settleWithin(pending, timeoutMs) {
        let timer;
        try {
            return await Promise.race([
                Promise.resolve(pending).then((value) => ({ ok: true, value })),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
    /** One connect cycle: build, wire, connect, then (on success) wait out the socket's close as part of the same cycle. */
    async attemptOnce() {
        const generation = this.generation;
        this.attemptCount += 1;
        let version;
        if (this.options.versionProvider !== undefined) {
            try {
                // Bounded (HB-798): a provider that never settles is a
                // failed fetch once the bound elapses — the attempt
                // proceeds without a version instead of the loop
                // parking on the await forever.
                const provided = await this.settleWithin(this.options.versionProvider(), this.versionTimeoutMs);
                version = provided.ok ? sanitizeVersion(provided.value) : undefined;
            }
            catch {
                // A failed version fetch never blocks a connect attempt
                // (the version-memory surface exists precisely so a
                // failed fetch falls back to the remembered version,
                // which the provider itself resolves).
                version = undefined;
            }
        }
        if (!this.running || generation !== this.generation) {
            return { kind: 'stopped' };
        }
        let socket;
        try {
            // Bounded (HB-798): a factory that never settles is a
            // failed attempt once the bound elapses, exactly like a
            // factory that throws — the loop retries (and eventually
            // gives up) instead of parking on the await forever.
            const built = await this.settleWithin(this.options.connect(version !== undefined ? { version } : {}), this.connectTimeoutMs);
            if (!built.ok) {
                return { kind: 'failed', closeInfo: undefined };
            }
            socket = built.value;
        }
        catch {
            return { kind: 'failed', closeInfo: undefined };
        }
        // HB-791 addendum 1: the shape check itself dereferences the
        // socket (the `events` property read) — a socket whose
        // `events` getter throws must fail the shape check, not
        // escape it into the loop's catch-all.
        let shapeOk = false;
        try {
            shapeOk = hasSocketShape(socket);
        }
        catch {
            shapeOk = false;
        }
        if (!shapeOk) {
            // A factory that resolves to a non-socket (HB-791) is a
            // failed attempt, exactly like a factory that throws: the
            // raw value is never stored, dereferenced, or handed to
            // the ended-socket WeakSet, and the loop retries (and
            // eventually gives up) instead of dying on a TypeError.
            return { kind: 'failed', closeInfo: undefined };
        }
        if (!this.running || generation !== this.generation) {
            // Disposed or superseded while the factory was in flight:
            // the fresh socket is ended, never left running alongside.
            await this.endQuietly(socket);
            return { kind: 'stopped' };
        }
        this.socket = socket;
        // The close handler only RECORDS the first close of this cycle;
        // it never schedules anything itself. The loop reads the record
        // once the cycle settles, so a close racing a connect()
        // rejection is folded into that cycle's single outcome.
        let closeInfo;
        let resolveClose = () => { };
        const closed = new Promise((resolve) => {
            resolveClose = resolve;
        });
        try {
            this.unsubscribes.push(socket.events.on('close', (info) => {
                if (closeInfo === undefined) {
                    closeInfo = info;
                    resolveClose(info);
                }
            }));
        }
        catch {
            // HB-791 addendum 1: the shape check above only reads
            // typeofs — a socket whose `events.on` throws when
            // actually called passed it, and the throw used to
            // escape into runLoop's catch-all, killing the loop
            // silently with `running` still true and onGiveUp never
            // called. A socket that cannot be subscribed is a
            // failed attempt, exactly like a throwing factory: it
            // is torn down and ended, and the loop retries (and
            // eventually gives up) instead.
            if (this.socket === socket) {
                this.teardownSocket();
            }
            await this.endQuietly(socket);
            return { kind: 'failed', closeInfo: undefined };
        }
        try {
            this.options.onSocket?.(socket);
        }
        catch {
            // A host hook failure must not kill the connect cycle.
        }
        try {
            // HB-798 add. 1: the fourth unbounded await in this
            // function — the HB-798 fix bound the version provider,
            // the factory and socket.end() with settleWithin, but
            // socket.connect() itself stood bare, so a socket whose
            // connect() never settles parked the whole loop (and
            // start()) forever. A timeout is a failed attempt,
            // handled by the same teardown below.
            const connected = await this.settleWithin(socket.connect(), this.connectTimeoutMs);
            if (!connected.ok) {
                throw new Error(`socket connect did not settle within ${this.connectTimeoutMs}ms`);
            }
        }
        catch {
            // The failed socket is ended like every other dropped
            // socket (HB-671 addendum 1 / HB-738): a Client whose
            // connect() rejected keeps its internal reconnect armed,
            // and leaving it live would run a second, unmanaged
            // reconnect driver on the same identity alongside the
            // replacement this manager builds next.
            if (this.socket === socket) {
                this.teardownSocket();
            }
            await this.endQuietly(socket);
            return { kind: 'failed', closeInfo };
        }
        // The first successful connect settles start().
        this.settleFirst?.();
        if (closeInfo !== undefined) {
            // The close landed before connect() resolved: it is this
            // cycle's close, handled by the loop like any other. The
            // socket is ended as part of the handoff (HB-671): the
            // manager owns reconnect, so the closed socket must not
            // pursue a reconnect of its own alongside the next cycle.
            if (this.socket === socket) {
                this.teardownSocket();
            }
            await this.endQuietly(socket);
            return { kind: 'connected', closeInfo };
        }
        if (!this.running || generation !== this.generation) {
            // Dispose raced a connect() that then succeeded (HB-681
            // path A): the socket is live and connected — end it
            // instead of returning with it still running unowned.
            if (this.socket === socket) {
                this.teardownSocket();
            }
            await this.endQuietly(socket);
            return { kind: 'stopped' };
        }
        const info = await Promise.race([closed, this.disposedSignal.then(() => undefined)]);
        if (info === undefined || !this.running || generation !== this.generation) {
            // Dispose (or supersede) while parked on a connected
            // socket's close (HB-681 path B): same leak, same ending.
            // dispose() itself also ends this.socket; the once-guard
            // in endQuietly keeps the two from doubling.
            if (this.socket === socket) {
                this.teardownSocket();
            }
            await this.endQuietly(socket);
            return { kind: 'stopped' };
        }
        // The cycle's close: end the socket before the loop backs off
        // and builds its replacement (HB-671) — see the closeInfo path
        // above.
        this.teardownSocket();
        await this.endQuietly(socket);
        return { kind: 'connected', closeInfo: info };
    }
    safeIsLoggedOut(info) {
        try {
            return this.options.isLoggedOutClose?.(info) === true;
        }
        catch {
            return false;
        }
    }
    /**
     * The single backoff decision after a finished cycle: give up when
     * the attempt budget is spent (carrying the close code when the
     * cycle ended in a close), otherwise wait the recorded backoff
     * once. Returns false when the loop must stop — gave up, disposed,
     * or superseded during the wait.
     */
    async backoffOrGiveUp(closeCode) {
        if (!this.running) {
            return false;
        }
        if (this.maxAttempts !== undefined && this.attemptCount >= this.maxAttempts) {
            this.giveUp(closeCode);
            return false;
        }
        const generation = this.generation;
        const delay = Math.min((0, index_js_1.backoffDelay)(this.attemptCount - 1, { baseMs: exports.RECONNECT_BASE_DELAY_MS, factor: 2, maxMs: exports.RECONNECT_MAX_DELAY_MS }), MAX_TIMER_MS);
        if (!(await this.wait(delay))) {
            // The injected sleep broke the backoff contract (HB-676
            // add. 6): surface it as a give-up instead of letting the
            // loop die silently on the throw or spin hot on a wait
            // that never actually waited.
            this.giveUp(closeCode);
            return false;
        }
        return this.running && generation === this.generation;
    }
    giveUp(code) {
        if (this.gaveUp) {
            return;
        }
        this.gaveUp = true;
        this.teardownSocket();
        try {
            this.options.onGiveUp?.(code);
        }
        catch {
            // Host hook failures are isolated.
        }
    }
    /**
     * Wait one backoff delay. Returns false when an injected sleep
     * misbehaves — throws, rejects, or returns a non-thenable (which
     * `await` would pass instantly, collapsing the backoff to 0 ms) —
     * so the caller can surface the failure instead of the loop dying
     * silently or spinning hot (HB-676 add. 6). The default timer
     * path always waits (dispose cancels it, which still counts as
     * waited; the caller's running/generation check stops the loop).
     */
    async wait(ms) {
        if (this.options.sleep !== undefined) {
            let pending;
            try {
                pending = this.options.sleep(ms);
            }
            catch {
                return false;
            }
            if (!isThenable(pending)) {
                return false;
            }
            try {
                await pending;
            }
            catch {
                return false;
            }
            return true;
        }
        await new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.cancelWait = undefined;
                resolve();
            }, ms);
            this.cancelWait = () => {
                clearTimeout(timer);
                resolve();
            };
        });
        return true;
    }
    teardownSocket() {
        const unsubscribes = this.unsubscribes;
        this.unsubscribes = [];
        for (const unsubscribe of unsubscribes) {
            try {
                unsubscribe();
            }
            catch {
                // Unsubscribe failures are isolated.
            }
        }
        this.socket = undefined;
    }
    async endQuietly(socket) {
        const candidate = socket;
        if (candidate === null || (typeof candidate !== 'object' && typeof candidate !== 'function')) {
            // A non-object can never enter the ended-socket WeakSet
            // (HB-791): WeakSet.add(null) throws a raw TypeError,
            // which would break dispose()'s clean no-op contract.
            // Factory results are shape-validated before they can be
            // stored, so this guard is defence in depth.
            return;
        }
        if (this.endedSockets.has(socket)) {
            return;
        }
        this.endedSockets.add(socket);
        try {
            if (typeof socket.end === 'function') {
                // Bounded (HB-798): ending is best-effort, so an end()
                // that never settles is given up on at the bound —
                // dispose() in particular must always return.
                await this.settleWithin(socket.end(), this.endTimeoutMs);
            }
        }
        catch {
            // Ending a superseded socket is best-effort.
        }
    }
}
/** Create a reconnect manager over a caller-supplied socket factory (recorded surface, entry D). */
const createReconnectManager = (options) => new ReconnectManagerImpl(options);
exports.createReconnectManager = createReconnectManager;
//# sourceMappingURL=reconnect-manager.js.map