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
// The tree DOES record the server close codes that revoke a
// session itself (the client's HB-1053 terminal set: 401, 403,
// 411, 440). HB-1053 addendum 4: the manager used to treat those
// codes as transient unless the host wired a predicate, so a
// revoked companion (440) ping-ponged against its replacement
// forever — the ban-triggering pattern. The default logout
// verdict is therefore the tree's terminal set; a host predicate
// (`isLoggedOutClose`), when supplied, replaces that default
// wholesale (the host's explicit decision outranks the default).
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
// Anti-ban waiting (HB-992): repeated dangerous closes (by default
// stream-error code 503) inside a window do not hot-retry and do not
// throw out of the loop. The loop enters a cooldown wait in place,
// surfaces the waiting state to the host, then resumes on its own;
// the wait consumes no attempt budget, and dispose() cuts it short.
//
// All state lives in the manager instance (no module singleton).
// Every timer is owned by the instance and cancelled by dispose();
// dispose() returns the manager to zero subscriptions and zero
// pending waits. Malformed options fail with structured KernelErrors
// whose code starts with 'runtime/'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createReconnectManager = exports.RECONNECT_TERMINAL_CLOSE_CODES = exports.RECONNECT_ANTI_BAN_COOLDOWN_MS = exports.RECONNECT_ANTI_BAN_WINDOW_MS = exports.RECONNECT_ANTI_BAN_THRESHOLD_MAX = exports.RECONNECT_ANTI_BAN_THRESHOLD = exports.RECONNECT_SLEEP_TIMEOUT_MS = exports.RECONNECT_END_TIMEOUT_MS = exports.RECONNECT_CONNECT_TIMEOUT_MS = exports.RECONNECT_VERSION_TIMEOUT_MS = exports.RECONNECT_MAX_DELAY_MS = exports.RECONNECT_BASE_DELAY_MS = void 0;
const index_js_1 = require("../kernel/transport/index.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// HB-1004 addenda 247/249/250: shape, error and callable probes
// must survive a revoked Proxy — `Array.isArray`, `instanceof`
// and a bare `typeof` verdict respectively throw raw, throw
// inside the catch that exists to produce the structured
// verdict, or accept a dead callable as live. A value that
// cannot answer its own shape is simply not that shape.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// fix2103 (HB-676 addendum 244): a result record carrying
// acknowledged:false or a non-empty error field is the same
// definitive refusal in record form — a refused connect
// read as connected and parked the loop, a refused sleep
// read as slept and skipped the backoff. Only those
// definitive fields judge; no per-dialect count is guessed.
// A throwing field getter proves nothing and is guarded.
const isDefinitiveRefusalRecord = (ack) => {
    try {
        const record = ack;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        if (error === undefined || error === null || error === false || error === '') {
            return false;
        }
        if (typeof error === 'object') {
            return !(Array.isArray(error) && error.length === 0);
        }
        return error !== 0;
    }
    catch {
        return false;
    }
};
// A primitive or array ack is the same definitive refusal
// false/null already were; only a void or plain-object ack
// is lawful at the judged sites below.
const isRefusedAck = (ack) => {
    if (ack === undefined) {
        return false;
    }
    if (ack === null || typeof ack !== 'object') {
        return true;
    }
    try {
        return Array.isArray(ack) || isDefinitiveRefusalRecord(ack);
    }
    catch {
        return true;
    }
};
// fix2323 (HB-791 addendum 4): the same definitive fields
// riding on otherwise lawful material — the connect factory,
// the seven hook/port functions, the antiBan.codes array —
// state that material failed, so it must never drive the
// reconnect loop. This is the isDefinitiveRefusalRecord
// field judgement above (acknowledged false, or a non-empty
// error/errors; this file's legacy error: 0 / [] no-data
// reading stays lawful) applied to callables and the codes
// array. A throwing field getter proves nothing and is
// guarded.
const hasDefinitiveFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        if (error !== undefined &&
            error !== null &&
            error !== false &&
            error !== '' &&
            error !== 0 &&
            !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record.errors;
        return (errors !== undefined &&
            errors !== null &&
            errors !== false &&
            errors !== '' &&
            errors !== 0 &&
            !(isArrayValue(errors) && errors.length === 0));
    }
    catch {
        return false;
    }
};
// fix2575-fix2578 (batch 3.1.9): a lawful answer inside a
// Promise carrying a definitive refusal field on the
// Promise object itself declared that call failed beside
// its lawful settlement — every slot below judged the
// settled value, never the carrier. Only a thenable
// carrier judges here: a plain (non-thenable) answer is
// the settled value itself and keeps its downstream
// verdict, and a throwing then getter beside a definitive
// field reads as the refusal. The judgement is captured
// before adoption; the adopted settlement is swallowed
// wherever the verdict leaves before it lands, so a late
// rejection never orphans.
const isDefinitiveThenableAnswer = (value) => {
    if (!hasDefinitiveFields(value)) {
        return false;
    }
    try {
        return typeof value.then === 'function';
    }
    catch {
        return true;
    }
};
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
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
// HB-1004 addendum 134: read one host-supplied option, converting a
// throwing getter into the structured invalid-options refusal.
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return fail('reconnect-invalid-options', 'reconnect options could not be read (an accessor threw)');
    }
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
/** Default grace past the requested delay before an injected sleep counts as never-settling (HB-798 addendum 2): the wait bound is the delay plus this grace. */
exports.RECONNECT_SLEEP_TIMEOUT_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;
/** Consecutive instant injected-sleep waits tolerated before the sleep contract counts as broken (HB-676 addendum 33). */
const INSTANT_WAIT_LIMIT = 25;
/** Default dangerous-close streak that triggers anti-ban waiting (HB-992). */
exports.RECONNECT_ANTI_BAN_THRESHOLD = 3;
/** HB-992 addendum 6: the anti-ban threshold ceiling — an unbounded threshold (1e15) silently disabled anti-ban for the life of the process; the cap sits far above any streak a window can accumulate at the base backoff cadence. */
exports.RECONNECT_ANTI_BAN_THRESHOLD_MAX = 1000;
/** Default window dangerous closes are counted over (HB-992). */
exports.RECONNECT_ANTI_BAN_WINDOW_MS = 600_000;
/** Default cooldown waited out before reconnecting resumes (HB-992). */
exports.RECONNECT_ANTI_BAN_COOLDOWN_MS = 900_000;
/**
 * HB-1053 addendum 4: server close codes that revoke the session
 * itself (unauthorized, forbidden, session replaced, logged
 * out) — the same terminal set the client's internal reconnect
 * honours. Without a host `isLoggedOutClose` predicate these
 * codes give up instead of reconnecting: a revoked session
 * replayed forever is the companion-replacement ping-pong that
 * draws bans.
 */
const RECONNECT_TERMINAL_CLOSE_CODES_INTERNAL = new Set([401, 403, 411, 440]);
// fix1965 (HB-988 addendum 9): the exported set is a defensive
// copy — ReadonlySet is type-only, and a host mutating the
// exported instance used to rewrite the logout verdict for
// every manager in the process. The internal set above is the
// one isTerminalClose reads.
exports.RECONNECT_TERMINAL_CLOSE_CODES = new Set(RECONNECT_TERMINAL_CLOSE_CODES_INTERNAL);
/** HB-1053 addendum 5: pre-open 515 restarts exempt from the attempt budget in a row; past this the restart charges (mirrors the client's burst cap). */
const MAX_RESTART_515_BURST = 3;
/** HB-1053 addendum 8: a connected session at least this old counts as stable — its post-open 515 starts a fresh burst, exactly as the client's stability window verdicts it. Measured on the monotonic clock: session age is a duration, and a wall-clock jump must not age a just-opened session past the window. */
const RESTART_515_STABLE_MS = 30_000;
/** HB-992 addendum 2: the epoch-ms domain the injected clock must answer inside (the JS Date range); anything outside is not a clock reading. */
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const sanitizeAttempts = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        fail('reconnect-invalid-options', 'maxAttempts must be a positive safe integer when present', { maxAttempts: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512) });
    }
    return value;
};
const sanitizeTimeoutMs = (value, fallback, name) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        fail('reconnect-invalid-options', `${name} must be a positive finite number of milliseconds when present`, { [name]: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512) });
    }
    // Floor at 1 ms: a positive fraction below 0.5 must not round to
    // a 0 ms bound that settles instantly (HB-547 add. 4).
    return Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS);
};
// HB-729 addendum 23: a typo'd option key used to drop silently —
// `maxAttempt` lost the attempt budget, `antiBan:{threshol}` fell
// back to the defaults — so the surface failed OPEN. Unknown keys
// now refuse up front with the module's structured verdict; the
// enumeration itself is guarded against a throwing ownKeys trap.
const rejectUnknownReconnectKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        return fail('reconnect-invalid-options', `${what} could not be read (an accessor threw)`);
    }
    if (keys.length > 64) {
        fail('reconnect-invalid-options', `${what} carries too many keys`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            fail('reconnect-invalid-options', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
        }
    }
};
const RECONNECT_MANAGER_OPTION_KEYS = new Set([
    'connect',
    'onSocket',
    'versionProvider',
    'onGiveUp',
    'isLoggedOutClose',
    'maxAttempts',
    'versionTimeoutMs',
    'connectTimeoutMs',
    'endTimeoutMs',
    'sleepTimeoutMs',
    'sleep',
    'antiBan',
    'onWaiting',
    'now'
]);
const RECONNECT_ANTI_BAN_KEYS = new Set(['codes', 'threshold', 'windowMs', 'cooldownMs']);
const sanitizeAntiBan = (value) => {
    if (value === false) {
        return undefined;
    }
    // HB-975 addendum 29: an array is not an anti-ban options record.
    if (value !== undefined && (value === null || typeof value !== 'object' || isArrayValue(value))) {
        fail('reconnect-invalid-options', 'antiBan must be an options object or false when present', { antiBan: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512) });
    }
    const opts = value ?? {};
    if (value !== undefined) {
        rejectUnknownReconnectKeys(opts, RECONNECT_ANTI_BAN_KEYS, 'antiBan options');
    }
    // HB-1004 add. 47: snapshot each option once — validating through
    // repeated reads of a getter-backed options object and then
    // storing a later read let an unvalidated codes set / NaN
    // threshold into the policy (anti-ban silently dead, or waiting
    // on the first dangerous close).
    // HB-1004 addendum 281: the nested reads themselves take the
    // hostRead guard — a throwing codes/threshold/windowMs getter
    // used to escape raw (no `code`) out of createReconnectManager
    // even though every other configuration verdict here is the
    // structured reconnect-invalid-options refusal.
    let codes = [503];
    const rawCodes = hostRead(() => opts.codes);
    if (rawCodes !== undefined) {
        let rawCodesLength = -1;
        try {
            rawCodesLength = isArrayValue(rawCodes) ? rawCodes.length : -1;
        }
        catch {
            rawCodesLength = -1;
        }
        // fix2323: a codes array carrying a definitive failure
        // field is a policy stated failed.
        if (!isArrayValue(rawCodes) || hasDefinitiveFields(rawCodes) || rawCodesLength < 0 || rawCodesLength > 32 * 64) {
            fail('reconnect-invalid-options', 'antiBan.codes must be a non-empty array of integer close codes when present');
        }
        // HB-1004 addendum 95: cap during iteration — a Proxy
        // answering length 1 with a 5.000-entry iterator passed
        // the length check and built an unbounded code set.
        // HB-982 addendum 61: the cap counts unique validated
        // codes — capping the raw list first refused 33 copies
        // of 503 although the policy set holds one code. A
        // separate examined budget keeps a lying iterator
        // bounded.
        const snapshot = [];
        const seenCodes = new Set();
        let examinedCodes = 0;
        // HB-1004 addendum 281: a codes iterator that throws
        // mid-walk takes the structured verdict too, not a raw
        // escape from the factory.
        try {
            for (const code of rawCodes) {
                examinedCodes++;
                if (examinedCodes > 32 * 64) {
                    fail('reconnect-invalid-options', 'antiBan.codes must be a non-empty array of integer close codes when present');
                }
                if (typeof code !== 'number' || !Number.isSafeInteger(code)) {
                    fail('reconnect-invalid-options', 'antiBan.codes must be a non-empty array of integer close codes when present');
                }
                if (seenCodes.has(code)) {
                    continue;
                }
                if (snapshot.length >= 32) {
                    fail('reconnect-invalid-options', 'antiBan.codes must be a non-empty array of integer close codes when present');
                }
                seenCodes.add(code);
                snapshot.push(code);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            fail('reconnect-invalid-options', 'antiBan.codes could not be read (an iterator threw)');
        }
        if (snapshot.length === 0) {
            fail('reconnect-invalid-options', 'antiBan.codes must be a non-empty array of integer close codes when present');
        }
        codes = snapshot;
    }
    let threshold = exports.RECONNECT_ANTI_BAN_THRESHOLD;
    const rawThreshold = hostRead(() => opts.threshold);
    if (rawThreshold !== undefined) {
        if (typeof rawThreshold !== 'number' || !Number.isSafeInteger(rawThreshold) || rawThreshold < 1 || rawThreshold > exports.RECONNECT_ANTI_BAN_THRESHOLD_MAX) {
            fail('reconnect-invalid-options', `antiBan.threshold must be an integer in 1..${exports.RECONNECT_ANTI_BAN_THRESHOLD_MAX} when present`, { threshold: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(rawThreshold), 512) });
        }
        threshold = rawThreshold;
    }
    return {
        codes: new Set(codes),
        threshold,
        windowMs: sanitizeTimeoutMs(hostRead(() => opts.windowMs), exports.RECONNECT_ANTI_BAN_WINDOW_MS, 'antiBan.windowMs'),
        cooldownMs: sanitizeTimeoutMs(hostRead(() => opts.cooldownMs), exports.RECONNECT_ANTI_BAN_COOLDOWN_MS, 'antiBan.cooldownMs')
    };
};
/**
 * Snapshot one close info at the boundary (HB-791 add. 2): reading
 * `unexpected`/`code`/`reason` off a host object whose getters throw
 * — or off a null/non-object value — must not kill the loop silently
 * with `running` still true and onGiveUp never called. A snapshot
 * that cannot be read is an unexpected close with no code.
 */
const snapshotCloseInfo = (value) => {
    try {
        if (value === null || typeof value !== 'object' || isArrayValue(value)) {
            return { unexpected: true };
        }
        // fix2445 (HB-791 addendum 5): a close info carrying
        // a definitive failure field is the socket's failed
        // answer in record form — its code/reason must not
        // drive the terminal give-up. It snapshots exactly
        // like the error-only info already did: an unexpected
        // close with no code, so the loop retries.
        if (hasDefinitiveFields(value)) {
            return { unexpected: true };
        }
        const info = value;
        const unexpected = info.unexpected;
        const code = info.code;
        const reason = info.reason;
        return {
            ...(typeof unexpected === 'boolean' ? { unexpected } : { unexpected: true }),
            ...(typeof code === 'number' && Number.isFinite(code) ? { code } : {}),
            ...(typeof reason === 'string' ? { reason } : {})
        };
    }
    catch {
        return { unexpected: true };
    }
};
/**
 * The shape a factory result must have before the manager may store,
 * subscribe to, or end it (HB-791): an object carrying an
 * `events.on` function and a `connect` function. Anything else
 * (null, `{}`, undefined) is a failed attempt, never a socket.
 */
const hasSocketShape = (value) => {
    if (value === null || typeof value !== 'object' || isArrayValue(value)) {
        return false;
    }
    try {
        // fix2207 (HB-791 addendum 3): a socket carrying a
        // definitive refusal field is the factory's failed
        // answer in record form, however live its events.on
        // and connect look — connecting it ran the loop over
        // a socket the factory itself declared failed. The
        // nested events record takes the same judgement.
        if (isDefinitiveRefusalRecord(value)) {
            return false;
        }
        const events = value.events;
        if (events === null || typeof events !== 'object' || isArrayValue(events) || isDefinitiveRefusalRecord(events)) {
            return false;
        }
        // fix2446 (HB-791 addendum 6): the socket functions
        // themselves take the same judgement — a definitive
        // events.on/connect, or a definitive end when one is
        // supplied, is a socket stated failed, however live
        // the functions look. Each slot is read once.
        const on = events.on;
        const connect = value.connect;
        const end = value.end;
        return (isLiveFunction(on) &&
            !hasDefinitiveFields(on) &&
            isLiveFunction(connect) &&
            !hasDefinitiveFields(connect) &&
            (end === undefined || !hasDefinitiveFields(end)));
    }
    catch {
        return false;
    }
};
/** A thenable is any object/function with a callable `then` — the minimum an injected sleep must return for `await` to actually wait (HB-676 add. 6). */
const isThenable = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    return typeof value.then === 'function';
};
/**
 * Invoke one host hook, isolating sync throws and async rejections
 * alike (HB-676 add. 30): the hook types answer void, so an async
 * hook is legal host code — onSocket/onGiveUp used to discard the
 * return value, and a rejecting async hook surfaced as an unhandled
 * rejection in the host process. Same isolation onWaiting already
 * had inline.
 */
const invokeHostHook = (invoke) => {
    try {
        const result = invoke();
        // HB-676 addendum 68: settleThenable also settles whatever
        // the hook's then() returns; Promise.resolve assimilation
        // discarded it and orphaned a returned rejection.
        (0, thenable_js_1.settleThenable)(result);
    }
    catch {
        // Host hook failures are isolated; the cycle proceeds.
    }
};
const sanitizeVersion = (value) => {
    if (value === undefined) {
        return undefined;
    }
    // fix2208 (HB-798 addendum 6): a version array carrying
    // a definitive refusal field is the provider's failed
    // fetch in array form — its elements must not bind the
    // connect payload. Undefined is the failed-fetch path.
    if (!isArrayValue(value) || isDefinitiveRefusalRecord(value) || value.length === 0 || value.length > 8) {
        return undefined;
    }
    // HB-1004 add. 47: build the result during validation — spreading
    // the provider's array afterwards re-read element getters, so a
    // part validated as 2 could reach the factory as -9.
    const parts = [];
    for (const part of value) {
        // HB-1004 addendum 95: cap during iteration — a Proxy
        // version array with a 5.000-entry iterator reached the
        // factory whole.
        if (parts.length >= 8) {
            return undefined;
        }
        // HB-1012 addendum 3: the uint32 cap the handshake
        // payload enforces — a larger component reached the
        // factory and every connect payload built from it was
        // refused.
        if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0 || part > 0xffffffff) {
            return undefined;
        }
        parts.push(part);
    }
    return parts;
};
class ReconnectManagerImpl {
    options;
    maxAttempts;
    versionTimeoutMs;
    connectTimeoutMs;
    endTimeoutMs;
    sleepTimeoutMs;
    socket;
    unsubscribes = [];
    /** fix1945 (HB-676 addendum 200): unsubscribe handles whose release was refused twice; retried at the next teardown/dispose instead of dropped. */
    retainedUnsubscribes = [];
    started = false;
    disposed = false;
    gaveUp = false;
    attemptCount = 0;
    /** Failures since the last successful connect: the backoff exponent and the maxAttempts budget (HB-985). Total attempts stay in attemptCount. */
    consecutiveFailures = 0;
    /** Consecutive 515 restarts in the current burst, pre-open (addendum 5) and post-open (addendum 8); any non-515 outcome — or a stable session's 515 — resets it. */
    restart515Burst = 0;
    antiBan;
    /** Monotonic stamps of recent dangerous closes, pruned to the policy window and capped at the threshold (HB-992 + addenda 2, 5); cleared once a cooldown settles the streak. */
    dangerousCloseTimes = [];
    waitingInfo;
    /** Consecutive injected-sleep waits that resolved without a macrotask passing (HB-676 addendum 33 spin guard). */
    instantWaits = 0;
    /**
     * HB-992 addendum 3: a connect succeeded this cycle, so
     * the HB-985 streak reset is pending. It settles once
     * the cycle is known not to be a pure-microtask
     * connect-drop (see settleConnectReset).
     */
    pendingConnectReset = false;
    /** Whether the most recent wait() resolved without a macrotask passing (HB-992 addendum 3). */
    lastWaitInstant = false;
    generation = 0;
    cancelWait;
    /** HB-681 addendum 1: the in-flight dispose promise — a concurrent second dispose() joins it instead of resolving ahead of the socket end it is waiting on. */
    disposePromise;
    /** HB-798 addendum 4: underlying end() settlements still running past their bound, keyed by socket. Entries delete themselves on settlement, and the loop builds no replacement while one stands, so the map holds at most the sockets one serial loop can have ending at once. */
    pendingEnds = new Map();
    /** Sockets this manager has already ended: end() must land exactly once per socket, however many teardown paths (dispose, generation race, close handoff) reach for it. */
    endedSockets = new WeakSet();
    /** Dispose waiters (HB-1043 addendum 26): each race registers one and removes it as it settles — the previous shared disposedSignal promise kept every race's .then reaction for the manager's whole life. dispose() fires and clears the set, waking a loop parked on a connected socket so the loop promise settles instead of outliving the manager. */
    disposedWaiters = new Set();
    /** Settles the promise start() awaits: the first successful connect, or the loop ending before one. */
    settleFirst;
    constructor(options) {
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            fail('reconnect-invalid-options', 'createReconnectManager requires an options object with a connect function');
        }
        rejectUnknownReconnectKeys(options, RECONNECT_MANAGER_OPTION_KEYS, 'reconnect manager options');
        // HB-1004 addendum 56: read every option once and snapshot it.
        // The live options object used to be stored as-is and every
        // port read from it each cycle, so mutating options.connect
        // (or sleep/now/hooks) after construction swapped in a factory
        // that was never validated. All ports below read this snapshot;
        // antiBan is snapshotted by sanitizeAntiBan into the policy.
        const connect = hostRead(() => options.connect);
        const onSocket = hostRead(() => options.onSocket);
        const versionProvider = hostRead(() => options.versionProvider);
        const onGiveUp = hostRead(() => options.onGiveUp);
        const isLoggedOutClose = hostRead(() => options.isLoggedOutClose);
        const maxAttemptsOption = hostRead(() => options.maxAttempts);
        const versionTimeoutMsOption = hostRead(() => options.versionTimeoutMs);
        const connectTimeoutMsOption = hostRead(() => options.connectTimeoutMs);
        const endTimeoutMsOption = hostRead(() => options.endTimeoutMs);
        const sleepTimeoutMsOption = hostRead(() => options.sleepTimeoutMs);
        const sleep = hostRead(() => options.sleep);
        const antiBanOption = hostRead(() => options.antiBan);
        const onWaiting = hostRead(() => options.onWaiting);
        const now = hostRead(() => options.now);
        // fix2323: a connect factory carrying a definitive
        // failure field is a factory stated failed; the hook
        // and port slots below take the same judgement.
        if (!isLiveFunction(connect) || hasDefinitiveFields(connect)) {
            fail('reconnect-invalid-options', 'createReconnectManager requires an options object with a connect function');
        }
        // HB-975 add. 6: the four hooks were snapshotted unvalidated
        // while sleep/now/onWaiting were checked — a non-function
        // hook failed silently forever (versionProvider's throw
        // swallowed per attempt, onSocket/onGiveUp never running,
        // isLoggedOutClose never true, so a logged-out session
        // reconnected until the budget ran out). Same refusal as
        // the ports below.
        if (onSocket !== undefined && (!isLiveFunction(onSocket) || hasDefinitiveFields(onSocket))) {
            fail('reconnect-invalid-options', 'onSocket must be a function when present', { onSocket: typeof onSocket });
        }
        if (versionProvider !== undefined && (!isLiveFunction(versionProvider) || hasDefinitiveFields(versionProvider))) {
            fail('reconnect-invalid-options', 'versionProvider must be a function when present', { versionProvider: typeof versionProvider });
        }
        if (onGiveUp !== undefined && (!isLiveFunction(onGiveUp) || hasDefinitiveFields(onGiveUp))) {
            fail('reconnect-invalid-options', 'onGiveUp must be a function when present', { onGiveUp: typeof onGiveUp });
        }
        if (isLoggedOutClose !== undefined && (!isLiveFunction(isLoggedOutClose) || hasDefinitiveFields(isLoggedOutClose))) {
            fail('reconnect-invalid-options', 'isLoggedOutClose must be a function when present', { isLoggedOutClose: typeof isLoggedOutClose });
        }
        if (sleep !== undefined && (!isLiveFunction(sleep) || hasDefinitiveFields(sleep))) {
            fail('reconnect-invalid-options', 'sleep must be a function when present', { sleep: typeof sleep });
        }
        if (now !== undefined && (!isLiveFunction(now) || hasDefinitiveFields(now))) {
            fail('reconnect-invalid-options', 'now must be a function when present', { now: typeof now });
        }
        if (onWaiting !== undefined && (!isLiveFunction(onWaiting) || hasDefinitiveFields(onWaiting))) {
            fail('reconnect-invalid-options', 'onWaiting must be a function when present', { onWaiting: typeof onWaiting });
        }
        // fix1812 (HB-775 addendum 12): every host callback binds to
        // the host options object — method callbacks used to run
        // with this internal snapshot as `this`, so their state
        // accumulated where the host could not see it.
        this.options = {
            connect: (info) => connect.call(options, info),
            ...(onSocket !== undefined ? { onSocket: (socket) => onSocket.call(options, socket) } : {}),
            ...(versionProvider !== undefined ? { versionProvider: () => versionProvider.call(options) } : {}),
            ...(onGiveUp !== undefined ? { onGiveUp: (code) => onGiveUp.call(options, code) } : {}),
            ...(isLoggedOutClose !== undefined ? { isLoggedOutClose: (info) => isLoggedOutClose.call(options, info) } : {}),
            ...(maxAttemptsOption !== undefined ? { maxAttempts: maxAttemptsOption } : {}),
            ...(versionTimeoutMsOption !== undefined ? { versionTimeoutMs: versionTimeoutMsOption } : {}),
            ...(connectTimeoutMsOption !== undefined ? { connectTimeoutMs: connectTimeoutMsOption } : {}),
            ...(endTimeoutMsOption !== undefined ? { endTimeoutMs: endTimeoutMsOption } : {}),
            ...(sleepTimeoutMsOption !== undefined ? { sleepTimeoutMs: sleepTimeoutMsOption } : {}),
            ...(sleep !== undefined ? { sleep: (ms) => sleep.call(options, ms) } : {}),
            ...(onWaiting !== undefined ? { onWaiting: (info) => onWaiting.call(options, info) } : {}),
            ...(now !== undefined ? { now: () => now.call(options) } : {})
        };
        this.maxAttempts = sanitizeAttempts(maxAttemptsOption);
        this.versionTimeoutMs = sanitizeTimeoutMs(versionTimeoutMsOption, exports.RECONNECT_VERSION_TIMEOUT_MS, 'versionTimeoutMs');
        this.connectTimeoutMs = sanitizeTimeoutMs(connectTimeoutMsOption, exports.RECONNECT_CONNECT_TIMEOUT_MS, 'connectTimeoutMs');
        this.endTimeoutMs = sanitizeTimeoutMs(endTimeoutMsOption, exports.RECONNECT_END_TIMEOUT_MS, 'endTimeoutMs');
        this.sleepTimeoutMs = sanitizeTimeoutMs(sleepTimeoutMsOption, exports.RECONNECT_SLEEP_TIMEOUT_MS, 'sleepTimeoutMs');
        this.antiBan = sanitizeAntiBan(antiBanOption);
    }
    /**
     * HB-1043 addendum 26: one dispose race leg — a promise
     * resolving to `value` when dispose() fires, whose
     * waiter registration the caller removes via release()
     * as its race settles. Entered after disposal it
     * resolves at once and registers nothing.
     */
    disposedRace(value) {
        let release = () => { };
        const promise = new Promise((resolve) => {
            if (this.disposed) {
                resolve(value);
                return;
            }
            const waiter = () => {
                resolve(value);
            };
            this.disposedWaiters.add(waiter);
            release = () => {
                this.disposedWaiters.delete(waiter);
            };
        });
        return { promise, release };
    }
    get attempts() {
        return this.attemptCount;
    }
    get running() {
        return this.started && !this.disposed && !this.gaveUp;
    }
    get waiting() {
        // HB-1004 addendum 59: hand out a copy — the live object let a
        // host mutation rewrite the manager's own waiting state.
        return this.waitingInfo ? { ...this.waitingInfo } : undefined;
    }
    safeNow() {
        try {
            const value = this.options.now !== undefined ? this.options.now() : Date.now();
            // HB-992 addendum 2: finite alone is not a clock
            // reading — a negative or far-future epoch poisoned
            // the dangerous-close window arithmetic (entries
            // never aged out, resumesAt landed outside the
            // Date range). Only the epoch-ms domain counts;
            // anything outside it falls back to the real clock.
            return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS ? value : Date.now();
        }
        catch {
            return Date.now();
        }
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
        // HB-681 addendum 1: a second dispose() while the
        // first is still ending the socket used to resolve
        // immediately on the disposed flag — a successor
        // could start while the old socket was still being
        // ended. Concurrent callers join the one disposal.
        if (this.disposePromise !== undefined) {
            return this.disposePromise;
        }
        this.disposePromise = this.disposeOnce();
        return this.disposePromise;
    }
    async disposeOnce() {
        this.disposed = true;
        this.waitingInfo = undefined;
        this.generation += 1;
        const waiters = [...this.disposedWaiters];
        this.disposedWaiters.clear();
        for (const waiter of waiters) {
            waiter();
        }
        // HB-798 addendum 2: disposal ends the loop's run, so the
        // promise start() awaits settles here too — a loop parked
        // anywhere the disposed signal does not reach must not
        // leave start() hanging past dispose().
        this.settleFirst?.();
        this.settleFirst = undefined;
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
                const info = outcome.closeInfo;
                if (outcome.kind === 'connected' && info?.unexpected === false) {
                    // A deliberate close is not a reconnect trigger.
                    // HB-671 addendum 2: the loop used to end here
                    // with no give-up and `running` still true — a
                    // zombie manager whose next start() was refused
                    // as already-started, observable only through
                    // dispose(). Ending the run is a give-up like
                    // every other terminal decision: onGiveUp
                    // fires with the close code and `running`
                    // reads false from here on.
                    this.giveUp(info.code);
                    return;
                }
                // A close that accompanied a failed attempt may still
                // carry the logout signal: a logged-out session is
                // never reconnected, whichever surface reported the
                // failure first. Logout outranks anti-ban waiting.
                // HB-1053 addendum 4: without a host predicate the
                // tree's terminal codes (401/403/411/440) are the
                // logout verdict — a revoked session must not be
                // replayed forever by default.
                if (info !== undefined && this.isTerminalClose(info)) {
                    this.giveUp(info.code);
                    return;
                }
                // HB-992 addendum 3: a connected cycle any
                // macrotask touched is a lived session —
                // its HB-985 streak reset settles now. A
                // pure-microtask connect-drop defers the
                // decision to the wait that follows it
                // (settleConnectReset in the anti-ban and
                // backoff paths).
                if (outcome.kind === 'connected' && !outcome.instantCycle) {
                    this.settleConnectReset(false, info?.code, outcome.sessionAgeMs);
                }
                // HB-1053 addendum 5: a 515 that lands before the
                // socket opened is the same restart-required
                // signal as one after open, but the failed
                // outcome charged it to the attempt budget with
                // full backoff while the post-open 515 reset the
                // streak for free — a small-budget manager gave
                // up on a healthy post-pairing restart purely
                // on timing. Pre-open 515s inside the burst cap
                // (the client's MAX_RESTART_515_BURST shape) do
                // not raise the failure streak; past the cap
                // they charge like any failure. Any other
                // outcome breaks the burst.
                if (outcome.kind === 'failed' && info?.code === 515) {
                    this.restart515Burst += 1;
                    if (this.restart515Burst <= MAX_RESTART_515_BURST) {
                        this.consecutiveFailures = Math.max(0, this.consecutiveFailures - 1);
                    }
                }
                else if (outcome.kind === 'connected' && info?.code === 515) {
                    // HB-1053 addendum 8: a post-open 515 is
                    // counted by settleConnectReset, not
                    // forgiven here — this branch used to
                    // reset the burst on every connected
                    // outcome, so the cap could never bite
                    // on the post-open path and a
                    // pathological 515 cadence looped at
                    // the base delay forever.
                }
                else {
                    this.restart515Burst = 0;
                }
                if (info !== undefined) {
                    const waited = await this.maybeAntiBanWait(info);
                    if (waited !== undefined) {
                        if (!waited) {
                            return;
                        }
                        // HB-992 addendum 3: the cooldown wait
                        // settles a pending connect reset like
                        // the backoff wait does — an instant
                        // cycle behind an instant cooldown
                        // keeps its charge.
                        this.settleConnectReset(outcome.kind === 'connected' && outcome.instantCycle, info.code, outcome.kind === 'connected' ? outcome.sessionAgeMs : 0);
                        // HB-992 addendum 1: the anti-ban wait must
                        // not bypass the attempt budget — when the
                        // dangerous-close threshold is reached exactly
                        // as the budget runs out, cooldown+continue
                        // cycles forever and onGiveUp never fires.
                        // The budget is judged here, after the wait,
                        // exactly as backoffOrGiveUp judges it.
                        if (this.maxAttempts !== undefined && this.consecutiveFailures >= this.maxAttempts) {
                            this.giveUp(info.code);
                            return;
                        }
                        continue;
                    }
                }
                if (!(await this.backoffOrGiveUp(info?.code, outcome.kind === 'connected' && outcome.instantCycle, outcome.kind === 'connected' ? outcome.sessionAgeMs : 0))) {
                    return;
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
        // HB-798 addendum 3: the bound timer survived dispose()
        // — a never-settling provider kept a ref'd timer armed
        // until the full bound elapsed, so the host process
        // could not exit after dispose returned. Disposal joins
        // the race (the wait() addendum 2 shape), so the race
        // settles at disposal and the finally clears the
        // timer: no bound outlives the manager (HB-496
        // addendum 3 removed the unref that also let a live
        // manager's verdict drain away). A race entered after
        // disposal (dispose's own endQuietly bound) keeps the
        // plain timer bound: the disposed signal is already
        // resolved and would cut the end() wait short instead
        // of bounding it.
        const disposalCutsRace = !this.disposed;
        const disposal = disposalCutsRace ? this.disposedRace({ ok: false }) : undefined;
        try {
            return await Promise.race([
                // HB-676 addendum 61: adopt instead of assimilating
                // so a then() returning a rejected promise (from the
                // version provider, the factory, socket.connect or
                // socket.end) cannot orphan that rejection.
                (0, thenable_js_1.adoptThenable)(pending).then((value) => ({ ok: true, value })),
                new Promise((resolve) => {
                    // HB-496 addendum 3: the bound timer stays
                    // ref'd — unref'd, a process whose only
                    // pending work was this verdict (a factory
                    // that never settles, a socket connect
                    // that never settles) drained its event
                    // loop and exited before onGiveUp. The
                    // HB-798 addendum 3 concern (a bound
                    // outliving dispose) is already covered:
                    // disposal cuts the race and the finally
                    // below clears the timer.
                    timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
                }),
                ...(disposal !== undefined ? [disposal.promise] : [])
            ]);
        }
        finally {
            disposal?.release();
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
    /** One connect cycle: build, wire, connect, then (on success) wait out the socket's close as part of the same cycle. */
    async attemptOnce() {
        const generation = this.generation;
        this.attemptCount += 1;
        this.consecutiveFailures += 1;
        // HB-992 addendum 3: mark whether any macrotask
        // passes during this cycle. A connect-drop cycle
        // that begins and ends inside one microtask drain
        // never lets timers (or dispose) run; combined
        // with a microtask sleep it spun the loop forever.
        // A cycle any macrotask touched — a socket that
        // stayed up across a timer turn, a close driven
        // after real waits — is a lived session for streak
        // purposes (HB-985), however short it was.
        const cycleMark = { macrotaskPassed: false };
        setImmediate(() => {
            cycleMark.macrotaskPassed = true;
        });
        let version;
        if (this.options.versionProvider !== undefined) {
            try {
                // Bounded (HB-798): a provider that never settles is a
                // failed fetch once the bound elapses — the attempt
                // proceeds without a version instead of the loop
                // parking on the await forever.
                // fix2575 (HB-798 addendum 7): the settled
                // version array was judged, the Promise
                // carrying it was not — a definitive carrier
                // is the failed fetch the error-only answer
                // already was, so no version binds.
                const answer = this.options.versionProvider();
                if (isDefinitiveThenableAnswer(answer)) {
                    (0, thenable_js_1.settleThenable)(answer);
                    version = undefined;
                }
                else {
                    const provided = await this.settleWithin(answer, this.versionTimeoutMs);
                    version = provided.ok ? sanitizeVersion(provided.value) : undefined;
                }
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
        // HB-798 addendum 4: the previous socket's end may
        // still be running past its bound — build no
        // replacement over it.
        await this.awaitPendingEnds();
        if (!this.running || generation !== this.generation) {
            return { kind: 'stopped' };
        }
        let socket;
        try {
            // Bounded (HB-798): a factory that never settles is a
            // failed attempt once the bound elapses, exactly like a
            // factory that throws — the loop retries (and eventually
            // gives up) instead of parking on the await forever.
            // The factory result is adopted once and shared with
            // the late-arrival guard below, so a foreign
            // thenable's then() runs exactly once.
            // fix2576 (HB-791 addendum 7): the settled
            // socket was judged, the Promise carrying it
            // was not — a definitive carrier is the failed
            // attempt the error-only answer already was,
            // and its socket is never connected.
            const factoryAnswer = this.options.connect(version !== undefined ? { version } : {});
            if (isDefinitiveThenableAnswer(factoryAnswer)) {
                (0, thenable_js_1.settleThenable)(factoryAnswer);
                return { kind: 'failed', closeInfo: undefined };
            }
            const adopted = (0, thenable_js_1.adoptThenable)(factoryAnswer);
            const built = await this.settleWithin(adopted, this.connectTimeoutMs);
            if (!built.ok) {
                // HB-992 addendum 4: the bound elapsed (or
                // disposal cut the race) while the factory
                // was still building. Its socket, when it
                // arrives, belongs to nobody — it was never
                // stored, connected, or ended, and a live
                // socket leaked beside the replacement
                // cycle. End the late arrival on sight;
                // endQuietly's once-guard and shape guard
                // keep a non-socket or already-ended value
                // harmless, and the rejection arm keeps a
                // late factory failure from orphaning.
                void adopted.then((late) => {
                    void this.endQuietly(late);
                }, () => { });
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
            const unsubscribe = socket.events.on('close', (info) => {
                if (closeInfo === undefined) {
                    closeInfo = snapshotCloseInfo(info);
                    resolveClose(closeInfo);
                }
            });
            // fix2446: an unsubscribe carrying a definitive
            // failure field is a release stated failed — the
            // subscription cannot be trusted to ever release,
            // so the attempt fails on the same path as a
            // throwing subscribe below.
            if (hasDefinitiveFields(unsubscribe)) {
                throw new Error('socket unsubscribe was refused by the socket');
            }
            this.unsubscribes.push(unsubscribe);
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
        // fix2511 (HB-676 addendum 277): the hook's ack is
        // judged like the connect/sleep acks — a definitive
        // record (acknowledged:false or a non-empty
        // error/errors), returned sync or settled async, is
        // the host refusing this socket, so the attempt
        // fails below instead of connecting anyway. Only the
        // definitive fields judge: a primitive return (an
        // arrow body answering push's length) is not an ack,
        // and a throwing/rejecting hook stays isolated as
        // before. A thenable ack is awaited under the
        // connect bound; one that never settles keeps the
        // old fire-and-forget verdict once the bound elapses.
        let hookRefused = false;
        try {
            let ack = this.options.onSocket?.(socket);
            if (isThenable(ack)) {
                try {
                    const settled = await this.settleWithin((0, thenable_js_1.adoptThenable)(ack), this.connectTimeoutMs);
                    ack = settled.ok ? settled.value : undefined;
                }
                catch {
                    ack = undefined;
                }
            }
            hookRefused = hasDefinitiveFields(ack);
        }
        catch {
            // Host hook failures are isolated; the cycle proceeds.
        }
        // HB-698 addendum 26: the hook runs synchronously and may
        // dispose the manager — dispose ends this socket, and
        // connecting it anyway afterwards left a live socket
        // nobody owned (the once-guard refused the second end).
        // A stopped generation never reaches connect().
        if (!this.running || generation !== this.generation) {
            if (this.socket === socket) {
                this.teardownSocket();
            }
            await this.endQuietly(socket);
            return { kind: 'stopped' };
        }
        if (hookRefused) {
            if (this.socket === socket) {
                this.teardownSocket();
            }
            await this.endQuietly(socket);
            return { kind: 'failed', closeInfo: undefined };
        }
        try {
            // HB-798 add. 1: the fourth unbounded await in this
            // function — the HB-798 fix bound the version provider,
            // the factory and socket.end() with settleWithin, but
            // socket.connect() itself stood bare, so a socket whose
            // connect() never settles parked the whole loop (and
            // start()) forever. A timeout is a failed attempt,
            // handled by the same teardown below.
            // fix2577 (HB-676 addendum 286): the settled
            // connect ack was judged, the Promise carrying
            // it was not — a definitive carrier is the
            // refused connect the error-only ack already
            // was, on the same teardown path below.
            const connectAnswer = socket.connect();
            if (isDefinitiveThenableAnswer(connectAnswer)) {
                (0, thenable_js_1.settleThenable)(connectAnswer);
                throw new Error('socket connect was refused by the socket');
            }
            const connectSettled = (0, thenable_js_1.adoptThenable)(connectAnswer);
            const connected = await this.settleWithin(connectSettled, this.connectTimeoutMs);
            // HB-676 addendum 169 (fix1847): a connect resolving
            // false/null is the socket's definitive "not
            // connected" verdict — it used to settle start(),
            // reset the streak and park the loop on a close
            // event a never-connected socket will not emit. It
            // is a failed attempt on the throw path below;
            // void/object acks stay lawful.
            // fix2028 (HB-676 addendum 229): primitive/array connect acks fail the attempt like false/null.
            if (connected.ok && isRefusedAck(connected.value)) {
                throw new Error('socket connect was refused by the socket');
            }
            if (!connected.ok) {
                // HB-681 addendum 2: the bound elapsed while
                // connect was still in flight. The catch
                // below ends the socket, but a connect that
                // then resolves opens it again — end the
                // late open on sight, past the once-guard
                // the first end consumed. A race cut by
                // disposal is not armed: dispose owns that
                // ending, and its exactly-once contract
                // (HB-681) stands. The rejection arm keeps
                // a late connect failure from orphaning.
                if (!this.disposed && generation === this.generation) {
                    void connectSettled.then(() => {
                        void this.endQuietly(socket, true);
                    }, () => { });
                }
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
        // A successful connect resets the failure streak (HB-985):
        // backoff and the attempt budget count consecutive failures,
        // so a session that connected and later dropped restarts at
        // the base delay with a fresh budget instead of pinning at
        // the cap — or giving up — for the rest of the run.
        // HB-992 addendum 3: the reset settles in
        // settleConnectReset once the cycle is known not to
        // be a pure-microtask connect-drop — that cycle used
        // to reset the streak AND the instant-wait spin
        // guard every round, so the loop never spent its
        // budget, never gave up, and starved every timer in
        // the process. An instant connect-drop followed by
        // an instant wait keeps the charge this attempt
        // opened with.
        this.pendingConnectReset = true;
        // HB-1053 addendum 8: stamp the connect on the
        // monotonic clock — the post-open 515 burst verdict
        // needs the session's age at its close, and age is
        // a duration a wall-clock jump must not rewrite.
        const connectedAtMono = performance.now();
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
            return { kind: 'connected', closeInfo, instantCycle: !cycleMark.macrotaskPassed, sessionAgeMs: performance.now() - connectedAtMono };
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
        const disposal = this.disposedRace(undefined);
        const info = await Promise.race([closed, disposal.promise]).finally(() => {
            disposal.release();
        });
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
        return { kind: 'connected', closeInfo: info, instantCycle: !cycleMark.macrotaskPassed, sessionAgeMs: performance.now() - connectedAtMono };
    }
    safeIsLoggedOut(info) {
        try {
            // HB-1004 addendum 102: the predicate receives its own
            // copy — a predicate writing info.code used to rewrite
            // the code giveUp reported and bypass anti-ban waiting.
            return this.options.isLoggedOutClose?.({ ...info }) === true;
        }
        catch {
            return false;
        }
    }
    /**
     * The logout verdict for one close (HB-1053 addendum 4): a
     * host predicate, when supplied, decides wholesale; without
     * one the tree's terminal close codes decide, so a revoked
     * session gives up by default instead of reconnecting
     * forever.
     */
    isTerminalClose(info) {
        if (this.options.isLoggedOutClose !== undefined) {
            return this.safeIsLoggedOut(info);
        }
        return info.code !== undefined && RECONNECT_TERMINAL_CLOSE_CODES_INTERNAL.has(info.code);
    }
    /**
     * Anti-ban waiting (HB-992). A dangerous close is recorded; once
     * the streak inside the window reaches the threshold, the loop
     * waits the cooldown out IN PLACE — never throwing, never
     * hot-retrying — surfaces the waiting state, and then resumes.
     * The wait replaces this cycle's backoff and consumes no attempt
     * budget. Returns undefined when this close does not trigger
     * waiting (the caller falls through to the normal backoff), true
     * when the cooldown was waited out and the loop should continue,
     * and false when the loop must stop (disposed mid-wait, or the
     * injected sleep broke its contract, surfaced as a give-up like
     * a broken backoff sleep).
     */
    async maybeAntiBanWait(info) {
        const policy = this.antiBan;
        if (policy === undefined || info.unexpected === false || info.code === undefined || !policy.codes.has(info.code)) {
            return undefined;
        }
        const now = this.safeNow();
        // fix1341 (HB-992 addendum 5): the streak window is
        // a duration, so its stamps are monotonic — a wall
        // clock jump forward aged the whole streak out and
        // a jump backward future-dated its entries into the
        // addendum-2 prune, and either way the anti-ban
        // cooldown never triggered for a real dangerous
        // streak. resumesAt below stays epoch for the host
        // surface; only the window arithmetic moves.
        // HB-992 addendum 2: the push is capped at the
        // threshold (the streak only ever needs to prove
        // it reached the threshold), keeping the collection
        // bounded under every clock behaviour.
        const monoNow = performance.now();
        this.dangerousCloseTimes = this.dangerousCloseTimes.filter((at) => at <= monoNow && monoNow - at < policy.windowMs);
        this.dangerousCloseTimes.push(monoNow);
        if (this.dangerousCloseTimes.length > policy.threshold) {
            this.dangerousCloseTimes.splice(0, this.dangerousCloseTimes.length - policy.threshold);
        }
        if (this.dangerousCloseTimes.length < policy.threshold) {
            return undefined;
        }
        const generation = this.generation;
        const waiting = {
            code: info.code,
            cooldownMs: policy.cooldownMs,
            resumesAt: now + policy.cooldownMs,
            dangerousCloses: this.dangerousCloseTimes.length
        };
        this.waitingInfo = waiting;
        try {
            // HB-1004 addendum 59: the hook gets a copy, never the live
            // waiting object the manager itself reads back.
            const result = this.options.onWaiting?.({ ...waiting });
            // HB-676 addendum 68: settle whatever then() returns
            // too, not only the hook result itself.
            (0, thenable_js_1.settleThenable)(result);
        }
        catch {
            // Host hook failures are isolated; waiting proceeds.
        }
        // HB-698 addendum 26: a dispose() inside the hook lands
        // before wait() arms its cancel handle, so the cooldown
        // timer used to run its full length past disposal. A
        // stopped generation never arms the wait.
        if (!this.running || generation !== this.generation) {
            if (this.waitingInfo === waiting) {
                this.waitingInfo = undefined;
            }
            return false;
        }
        const waited = await this.wait(policy.cooldownMs);
        if (this.waitingInfo === waiting) {
            this.waitingInfo = undefined;
        }
        if (!this.running || generation !== this.generation) {
            return false;
        }
        if (!waited) {
            this.giveUp(info.code);
            return false;
        }
        // HB-992 addendum 2: the cooldown is the streak's
        // settlement — the dangerous closes that triggered it
        // have been waited out, so the count starts fresh.
        // Leaving the streak standing made the first dangerous
        // close after a cooldown shorter than the window
        // re-trigger a full cooldown on its own (an effective
        // threshold of one), and under a frozen clock the
        // count climbed past the threshold forever.
        this.dangerousCloseTimes = [];
        return true;
    }
    /**
     * The single backoff decision after a finished cycle: give up when
     * the attempt budget is spent (carrying the close code when the
     * cycle ended in a close), otherwise wait the recorded backoff
     * once. Returns false when the loop must stop — gave up, disposed,
     * or superseded during the wait.
     */
    async backoffOrGiveUp(closeCode, instantCycle, sessionAgeMs = 0) {
        if (!this.running) {
            return false;
        }
        // A pending connect reset means this cycle connected:
        // its budget verdict waits for settleConnectReset
        // below, and its delay is the base delay (HB-985).
        // Failed cycles keep the pre-wait budget verdict.
        // HB-1053 addendum 8: a post-open 515 past its burst
        // cap charges like any failure, so its delay reads
        // the streak the settle below will keep — the delay
        // is chosen before that settle runs, hence the
        // prediction.
        if (!this.pendingConnectReset && this.maxAttempts !== undefined && this.consecutiveFailures >= this.maxAttempts) {
            this.giveUp(closeCode);
            return false;
        }
        const generation = this.generation;
        const pendingCharges = this.pendingConnectReset && closeCode === 515 && this.postOpen515WillCharge(sessionAgeMs);
        const delay = Math.min((0, index_js_1.backoffDelay)(this.pendingConnectReset && !pendingCharges ? 0 : Math.max(0, this.consecutiveFailures - 1), {
            baseMs: exports.RECONNECT_BASE_DELAY_MS,
            factor: 2,
            maxMs: exports.RECONNECT_MAX_DELAY_MS
        }), MAX_TIMER_MS);
        const waited = await this.wait(delay);
        // fix1780 (HB-698 addendum 60): dispose winning the wait
        // race stops the loop here — the budget verdict below used
        // to fire onGiveUp from the disposed generation because
        // the running/generation check sat after it.
        if (!this.running || generation !== this.generation) {
            return false;
        }
        if (!waited) {
            // The injected sleep broke the backoff contract (HB-676
            // add. 6): surface it as a give-up instead of letting the
            // loop die silently on the throw or spin hot on a wait
            // that never actually waited.
            this.giveUp(closeCode);
            return false;
        }
        this.settleConnectReset(instantCycle, closeCode, sessionAgeMs);
        if (this.maxAttempts !== undefined && this.consecutiveFailures >= this.maxAttempts) {
            this.giveUp(closeCode);
            return false;
        }
        return this.running && generation === this.generation;
    }
    /** HB-1053 addendum 8: whether this cycle's post-open 515 will charge — the burst count settleConnectReset is about to record, predicted for the delay chosen before it runs. */
    postOpen515WillCharge(sessionAgeMs) {
        const burst = sessionAgeMs >= RESTART_515_STABLE_MS ? 0 : this.restart515Burst;
        return burst + 1 > MAX_RESTART_515_BURST;
    }
    /**
     * Settle a pending HB-985 streak reset (HB-992
     * addendum 3). The reset is refused for the
     * pathological cycle — a pure-microtask connect-drop
     * followed by a wait no macrotask passed during —
     * and for any cycle whose session lived less than
     * the stability floor (addenda 7-8): those cycles
     * keep the charge attemptOnce opened with, so the
     * budget spends and the spin guard accumulates.
     * Every other connected cycle resets the streak and
     * the spin guard, exactly as HB-985 prescribes. A post-open 515 resets only inside its
     * burst cap (HB-1053 addendum 8): the exemption used
     * to be code-based and unbounded, so a pathological
     * 515 cadence reset the streak every cycle, the
     * attempt budget never spent, and the loop reconnected
     * at the base delay forever — the one 515 path with no
     * cap, where the client and this manager's own
     * pre-open path both cap theirs. Past the cap the
     * restart charges like any failure; a session that
     * lived past the stability window starts a fresh
     * burst, so a legitimate restart of a working session
     * stays free.
     */
    settleConnectReset(instantCycle, closeCode, sessionAgeMs = 0) {
        if (!this.pendingConnectReset) {
            return;
        }
        this.pendingConnectReset = false;
        if (closeCode === 515) {
            if (sessionAgeMs >= RESTART_515_STABLE_MS) {
                this.restart515Burst = 0;
            }
            this.restart515Burst += 1;
            if (this.restart515Burst > MAX_RESTART_515_BURST) {
                return;
            }
            this.consecutiveFailures = 0;
            this.instantWaits = 0;
            return;
        }
        if (instantCycle && this.lastWaitInstant) {
            return;
        }
        // HB-992 addendum 7: a cycle that lived across
        // macrotasks is a real session, and it earns the
        // streak reset only past the stability floor — a
        // peer dropping every session a few milliseconds
        // after open used to reset the streak every cycle,
        // so maxAttempts never landed and the loop spun at
        // the base delay forever. A session at or past the
        // floor resets exactly as HB-985 prescribes.
        // HB-992 addendum 8 (fix1713): the floor binds
        // pure-microtask cycles too. The addendum-7 guard
        // exempted them, so an instant cycle (session age
        // ~0 ms) behind a macrotask wait reset the streak
        // every cycle while a 5 ms macrotask session was
        // refused — the floor inverted for exactly the
        // cycles it exists to charge, and maxAttempts
        // never landed. An instant cycle now resets only
        // at or past the floor; the addendum-3 refusal
        // above still covers the instant-wait spin.
        if (sessionAgeMs < RESTART_515_STABLE_MS) {
            return;
        }
        this.consecutiveFailures = 0;
        this.instantWaits = 0;
    }
    giveUp(code) {
        if (this.gaveUp) {
            return;
        }
        this.gaveUp = true;
        this.waitingInfo = undefined;
        this.teardownSocket();
        invokeHostHook(() => this.options.onGiveUp?.(code));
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
            // HB-992 addendum 3: the macrotask marker is
            // scheduled BEFORE the sleep is invoked, so a
            // sleep yielding through setImmediate queues
            // its immediate behind the marker and the
            // marker's turn is observed when the sleep
            // resolves.
            let macrotaskPassed = false;
            setImmediate(() => {
                macrotaskPassed = true;
            });
            let pending;
            try {
                pending = this.options.sleep(ms);
            }
            catch {
                return false;
            }
            // HB-676 addendum 50: the thenable probe itself can
            // throw (a `then` getter) — that used to escape wait()
            // into the run loop's catch-all and kill the loop
            // silently with the manager still reporting running.
            // A throwing probe is a broken sleep contract like
            // every other broken shape here: report false so the
            // caller gives up observably.
            let thenable;
            try {
                thenable = isThenable(pending);
            }
            catch {
                return false;
            }
            if (!thenable) {
                return false;
            }
            // HB-992 addendum 3: instantness is judged by
            // macrotask passage, not wall milliseconds — a
            // sleep yielding through setImmediate consumed
            // no wall time yet let timers run, and counting
            // it instant charged lived sessions (HB-985)
            // for a spin that never happened. A sleep that
            // resolves before the marker fires never let
            // the event loop turn.
            // HB-798 addendum 2: the fifth injected promise gets
            // the same discipline as the other four — the sleep
            // is raced against disposal and against a bound of
            // the requested delay plus the sleep grace. A sleep
            // that never settles used to park the loop here
            // forever: dispose() resolved (its cancel handle is
            // only armed on the default timer path) while
            // start() stayed pending and the loop never ended.
            // Disposal counts as waited — the caller's
            // running/generation check stops the loop, exactly
            // like the default timer's cancel — while a bound
            // expiry is a broken sleep contract like a rejection.
            // The losing sleep keeps the race's handlers, so a
            // late settlement can never orphan a rejection.
            let boundTimer;
            let outcome;
            const disposal = this.disposedRace('disposed');
            try {
                outcome = await Promise.race([
                    // HB-676 addendum 68: adopt so a then() returning
                    // a rejected promise cannot orphan it.
                    (0, thenable_js_1.adoptThenable)(pending).then(
                    // HB-676 addendum 183 (fix1893): a sleep that
                    // waits and then answers false/null is the
                    // host's definitive refusal — it used to
                    // count as slept and the loop ran on. It
                    // takes the throw path ('failed', observable
                    // give-up); a void ack stays slept.
                    // fix2029 (HB-676 addendum 230): primitive/array sleep acks fail like false/null.
                    (ack) => (isRefusedAck(ack) ? 'failed' : 'slept'), () => 'failed'),
                    disposal.promise,
                    new Promise((resolve) => {
                        boundTimer = setTimeout(() => resolve('failed'), Math.min(ms + this.sleepTimeoutMs, MAX_TIMER_MS));
                    })
                ]);
            }
            finally {
                disposal.release();
                if (boundTimer !== undefined) {
                    clearTimeout(boundTimer);
                }
            }
            if (outcome === 'disposed') {
                this.lastWaitInstant = false;
                return true;
            }
            if (outcome !== 'slept') {
                this.lastWaitInstant = false;
                return false;
            }
            this.lastWaitInstant = !macrotaskPassed;
            // HB-676 addendum 33: a sleep that resolves instantly
            // collapses every backoff/cooldown to 0 ms; with an
            // instantly-failing factory and no attempt budget the loop
            // spun in microtasks forever, starving timers and dispose.
            // A bounded run of waits that consumed no real time is a
            // broken sleep contract: report it like the other broken
            // shapes above so the caller gives up observably. A wait
            // that actually waited (or a successful connect, which
            // resets the counter) clears the streak.
            // The give-up applies only WITHOUT an attempt budget
            // (HB-635): a finite maxAttempts already bounds the
            // failure loop, so an instant sleep there is a legitimate
            // fast-forward — 200 budgeted failed cycles must run to
            // the budget and give up there, not at the spin limit.
            if (this.lastWaitInstant) {
                this.instantWaits += 1;
                if (this.maxAttempts === undefined && this.instantWaits > INSTANT_WAIT_LIMIT) {
                    return false;
                }
                // HB-992 addendum 3: an instant wait means
                // this cycle may be running on microtasks
                // alone — yield one macrotask so timers
                // (including this manager's own bounds and
                // a host dispose) keep running between
                // cycles instead of starving behind the
                // loop. The caller's generation check
                // still stops the loop after the yield.
                await new Promise((resolve) => {
                    setTimeout(resolve, 0);
                });
            }
            else {
                this.instantWaits = 0;
            }
            return true;
        }
        this.lastWaitInstant = false;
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
        const unsubscribes = [...this.retainedUnsubscribes, ...this.unsubscribes];
        this.retainedUnsubscribes = [];
        this.unsubscribes = [];
        for (const unsubscribe of unsubscribes) {
            this.releaseUnsubscribe(unsubscribe, false);
        }
        this.socket = undefined;
    }
    /**
     * fix1945 (HB-676 addendum 200): judge the unsubscribe ack
     * like every other release in the tree. A refused release
     * (false/null or a primitive/array ack) is retried once at
     * once; a second refusal retains the handle for the next
     * teardown/dispose instead of dropping the only reference
     * to a handler that is still registered. Void/object acks
     * release; a throw/rejection stays isolated as before.
     */
    releaseUnsubscribe(unsubscribe, retried) {
        let returned;
        try {
            returned = unsubscribe();
        }
        catch {
            // Unsubscribe failures are isolated.
            return;
        }
        const verdict = (0, thenable_js_1.judgeAck)(returned, (asyncVerdict) => {
            if (asyncVerdict === 'refused') {
                if (retried) {
                    this.retainedUnsubscribes.push(unsubscribe);
                }
                else {
                    this.releaseUnsubscribe(unsubscribe, true);
                }
            }
        });
        if (verdict === 'refused') {
            if (retried) {
                this.retainedUnsubscribes.push(unsubscribe);
            }
            else {
                this.releaseUnsubscribe(unsubscribe, true);
            }
        }
    }
    async endQuietly(socket, force = false) {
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
            if (!force) {
                return;
            }
            // HB-681 addendum 2: a connect that lost its
            // timeout race and then opened late — the first
            // end landed on a not-yet-open socket, so the
            // once-guard must not refuse ending the socket
            // that actually opened.
            this.endedSockets.delete(socket);
        }
        this.endedSockets.add(socket);
        try {
            // fix1943 (HB-676 addendum 198): judge the end ack. A
            // refused end (false/null or a primitive/array ack)
            // left the first socket live under its replacement
            // while the once-guard made the refusal permanent.
            // One immediate retry runs before any replacement is
            // built; a second refusal unmarks the socket so a
            // later teardown/dispose can end it again. Void and
            // object acks, throws, and bound expiries keep the
            // best-effort verdict they already had.
            for (let endAttempt = 0; endAttempt < 2; endAttempt += 1) {
                if (typeof socket.end !== 'function') {
                    break;
                }
                // HB-798 addendum 4: track the underlying
                // end settlement itself — the bound below
                // may give up waiting, but the loop must
                // not build a replacement over a socket
                // whose end() is still running.
                // fix2578 (HB-676 addendum 287): the settled
                // end ack was judged, the Promise carrying
                // it was not — a definitive carrier is the
                // refused end the error-only ack already
                // was, so the one retry below runs and a
                // second refusal unmarks the socket.
                const endAnswer = socket.end();
                if (isDefinitiveThenableAnswer(endAnswer)) {
                    (0, thenable_js_1.settleThenable)(endAnswer);
                    if (endAttempt === 1) {
                        this.endedSockets.delete(socket);
                    }
                    continue;
                }
                const endAck = (0, thenable_js_1.adoptThenable)(endAnswer);
                const endSettled = endAck.then(() => undefined, () => undefined);
                // HB-798 addendum 5 (fix1714): the tracked
                // settlement carries a deadline — endTimeoutMs
                // past the bound this call itself waits below.
                // awaitPendingEnds gives up on the entry at
                // that deadline instead of parking the loop
                // on an end() that never settles.
                this.pendingEnds.set(socket, { settled: endSettled, deadlineMs: Date.now() + this.endTimeoutMs * 2 });
                void endSettled.then(() => {
                    if (this.pendingEnds.get(socket)?.settled === endSettled) {
                        this.pendingEnds.delete(socket);
                    }
                });
                // Bounded (HB-798): ending is best-effort, so an end()
                // that never settles is given up on at the bound —
                // dispose() in particular must always return.
                const settled = await this.settleWithin(endAck, this.endTimeoutMs).then((outcome) => outcome, () => ({ ok: false }));
                if (!settled.ok || !isRefusedAck(settled.value)) {
                    break;
                }
                if (endAttempt === 1) {
                    this.endedSockets.delete(socket);
                }
            }
        }
        catch {
            // Ending a superseded socket is best-effort.
        }
    }
    /**
     * HB-798 addendum 4: wait out any end() still running
     * past its bound before a replacement socket is built —
     * two live sockets on one identity is the exact overlap
     * the manager exists to prevent. Disposal cuts the wait;
     * the caller re-judges running/generation afterwards.
     * HB-798 addendum 5 (fix1714): the wait is bounded per
     * socket. The unbounded wait traded the addendum-4
     * overlap for a permanent silent stall — an end() that
     * never settles parked attemptOnce forever, the factory
     * never ran again, and onGiveUp never fired, against
     * endTimeoutMs' own contract that such an end() is
     * given up on at the bound. An entry past its deadline
     * (endTimeoutMs beyond the wait endQuietly already
     * spent) is dropped and the replacement is built: the
     * overlap endQuietly's bound already accepts, instead
     * of a loop that never moves again.
     */
    async awaitPendingEnds() {
        while (this.pendingEnds.size > 0 && this.running) {
            const now = Date.now();
            let nearestDeadline = Number.POSITIVE_INFINITY;
            for (const [socket, entry] of this.pendingEnds) {
                if (entry.deadlineMs <= now) {
                    this.pendingEnds.delete(socket);
                    continue;
                }
                if (entry.deadlineMs < nearestDeadline) {
                    nearestDeadline = entry.deadlineMs;
                }
            }
            if (this.pendingEnds.size === 0) {
                break;
            }
            const disposal = this.disposedRace(undefined);
            let deadlineTimer;
            try {
                await Promise.race([
                    Promise.all([...this.pendingEnds.values()].map((entry) => entry.settled)),
                    disposal.promise,
                    new Promise((resolve) => {
                        deadlineTimer = setTimeout(resolve, Math.min(nearestDeadline - now, MAX_TIMER_MS));
                    })
                ]);
            }
            finally {
                disposal.release();
                if (deadlineTimer !== undefined) {
                    clearTimeout(deadlineTimer);
                }
            }
        }
    }
}
/** Create a reconnect manager over a caller-supplied socket factory (recorded surface, entry D). */
const createReconnectManager = (options) => new ReconnectManagerImpl(options);
exports.createReconnectManager = createReconnectManager;
//# sourceMappingURL=reconnect-manager.js.map