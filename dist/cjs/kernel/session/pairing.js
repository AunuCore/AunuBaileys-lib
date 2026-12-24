"use strict";
// Pairing as an explicit state machine. Written from
// spec/pairing-state-machine.md (Bagian B).
//
// Every state and transition is named; every failure has a defined
// recovery edge; attempts are bounded by a counter with a cooldown state
// instead of the permanent latch the predecessor line suffered from.
// This module defines the machine and its guards only — the QR scan and
// pairing-code channels plug into the awaiting states later.
Object.defineProperty(exports, "__esModule", { value: true });
exports.PairingMachine = exports.MAX_CODE_CHALLENGE_REISSUES = exports.MAX_QR_CHALLENGE_REISSUES = exports.PAIRING_ATTEMPT_WINDOW_MS = exports.PAIRING_TRANSITIONS = exports.PAIRING_EVENTS = exports.PAIRING_STATES = void 0;
const errors_js_1 = require("../errors.js");
const safe_render_js_1 = require("../safe-render.js");
const creds_js_1 = require("./creds.js");
// HB-1004 addendum 219: `Array.isArray` runs a revoked
// proxy's getPrototypeOf trap and throws a raw TypeError;
// a value that cannot answer its own shape is not an
// array, so the structured config refusal speaks instead.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// fix2211 (HB-907 addendum 6): material carrying a definitive refusal
// field — acknowledged:false or a non-empty error — is a
// failed read in record form, however lawful the material
// beside it looks; accepting it ran on values their own
// source declared failed. Only those definitive fields
// judge, matching the ack predicate elsewhere in the tree;
// a throwing field getter propagates to the caller's
// structured refusal, like every other material read here.
const hasDefinitiveRefusalField = (value) => {
    const record = value;
    if (record['acknowledged'] === false) {
        return true;
    }
    const error = record['error'];
    if (error === undefined || error === null || error === false || error === '') {
        return false;
    }
    if (typeof error === 'object') {
        return !(isArrayValue(error) && error.length === 0);
    }
    return error !== 0;
};
const isDefinitiveMaterial = (value) => value !== null && typeof value === 'object' && hasDefinitiveRefusalField(value);
// fix2318 (HB-907 addendum 7): the same definitive fields
// riding on the lawful clock function state that clock
// failed, so chargeAttempt must never run on it. This is the
// hasDefinitiveRefusalField judgement above (acknowledged
// false, or a non-empty error/errors; this file's legacy
// error: 0 / [] no-data reading stays lawful) applied to a
// callable. A throwing field getter proves nothing and is
// guarded, so construction keeps its structured verdict.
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
// Exactly the ten states of spec/pairing-state-machine.md Bagian 4, in
// spec order — including `closed`, the deliberate end-of-session marker.
// Frozen (HB-988 addendum 7): `as const` binds only the type —
// a JS host could push/splice the exported tables and every
// live consumer would read the mutated vocabulary.
exports.PAIRING_STATES = Object.freeze([
    'idle',
    'connecting',
    'handshake',
    'awaiting-scan',
    'awaiting-code',
    'validating',
    'registered',
    'failed',
    'recovering',
    'closed'
]);
exports.PAIRING_EVENTS = Object.freeze([
    'begin',
    'transport-open',
    'handshake-done',
    'scan-completed',
    'code-accepted',
    'validation-ok',
    'transport-lost',
    'attempt-failed',
    'attempts-exhausted',
    'retry',
    'reset',
    'challenge-reissued',
    'handshake-done-code',
    'close'
]);
// Frozen, entries included (HB-988): `can`/`dispatch` read this table
// live, so a host writing through the export could otherwise rewire
// the machine (for example straight to `registered`) process-wide.
const PAIRING_TRANSITION_TABLE = [
    { from: 'idle', event: 'begin', to: 'connecting', note: 'start a fresh pairing attempt' },
    { from: 'connecting', event: 'transport-open', to: 'handshake', note: 'socket open, start the Noise handshake' },
    { from: 'handshake', event: 'handshake-done', to: 'awaiting-scan', note: 'QR channel: wait for the primary device to scan' },
    // Spec Bagian 5: handshake finished in pairing-code mode enters
    // awaiting-code, mirroring the scan-mode edge above.
    { from: 'handshake', event: 'handshake-done-code', to: 'awaiting-code', note: 'pairing-code channel: wait for the code to be entered on the primary device' },
    // Spec Bagian 5: handshake finished with a prior session acknowledged
    // goes straight to registered — no challenge is issued.
    { from: 'handshake', event: 'validation-ok', to: 'registered', note: 'existing session acknowledged at handshake; persist creds atomically' },
    // Spec Bagian 5: the server may re-issue a challenge while the client
    // is still in the matching awaiting state; the state does not change.
    { from: 'awaiting-scan', event: 'challenge-reissued', to: 'awaiting-scan', note: 'fresh QR challenge replaces the previous one' },
    { from: 'awaiting-code', event: 'challenge-reissued', to: 'awaiting-code', note: 'fresh pairing code replaces the previous one' },
    { from: 'handshake', event: 'code-accepted', to: 'validating', note: 'pairing-code channel: server accepted the code' },
    { from: 'awaiting-scan', event: 'scan-completed', to: 'validating', note: 'primary device confirmed the link' },
    { from: 'awaiting-code', event: 'code-accepted', to: 'validating', note: 'code entry completed' },
    { from: 'awaiting-scan', event: 'begin', to: 'awaiting-code', note: 'switch from QR channel to pairing-code channel' },
    { from: 'awaiting-code', event: 'begin', to: 'awaiting-scan', note: 'switch from pairing-code channel back to QR' },
    { from: 'validating', event: 'validation-ok', to: 'registered', note: 'server issued account details; persist creds atomically' },
    // Failure and recovery edges — defined for every active state.
    { from: 'connecting', event: 'transport-lost', to: 'recovering', note: 'resume from snapshot when the transport returns' },
    { from: 'handshake', event: 'transport-lost', to: 'recovering', note: 'handshake restarts from scratch on the new transport' },
    { from: 'awaiting-scan', event: 'transport-lost', to: 'recovering', note: 'scan state is server-side; re-enter awaiting-scan after reconnect' },
    { from: 'awaiting-code', event: 'transport-lost', to: 'recovering', note: 'code may need re-entry after reconnect' },
    { from: 'validating', event: 'transport-lost', to: 'recovering', note: 'validation is idempotent; re-validate after reconnect' },
    { from: 'registered', event: 'transport-lost', to: 'recovering', note: 'a registered session is not open until the reconnect handshake re-validates it; the drop itself spends one attempt (HB-721 add. 4), and a failed reconnect is charged again as attempt-failed (HB-721 add. 1)' },
    { from: 'connecting', event: 'attempt-failed', to: 'recovering', note: 'bounded retry with backoff' },
    // A registered session whose RECONNECT attempt fails spends budget
    // too (HB-721 add. 1): without this edge the registered reconnect
    // loop never counted an attempt, never reached `failed`, and the
    // resetPairing() escape stayed unreachable for exactly the session
    // that needed it (a mid-life server version bump).
    { from: 'registered', event: 'attempt-failed', to: 'recovering', note: 'a failed reconnect of a registered session consumes one attempt from the same window' },
    { from: 'handshake', event: 'attempt-failed', to: 'recovering', note: 'bounded retry with backoff' },
    { from: 'awaiting-scan', event: 'attempt-failed', to: 'recovering', note: 'e.g. QR expired — issue a fresh code on retry' },
    { from: 'awaiting-code', event: 'attempt-failed', to: 'recovering', note: 'e.g. wrong code — the user may re-enter' },
    { from: 'validating', event: 'attempt-failed', to: 'failed', note: 'server rejected the pairing; do not auto-retry a rejection' },
    { from: 'recovering', event: 'retry', to: 'connecting', note: 'resume semantics: creds snapshot is intact, restart the attempt' },
    { from: 'recovering', event: 'attempts-exhausted', to: 'failed', note: 'attempt budget spent; surface a cooldown to the user' },
    // Spec Bagian 5: a scheduled or requested retry out of `failed` enters
    // `recovering` (snapshot reload, temp material cleanup) — it does not
    // jump straight back to connecting, and `reset` is not the only exit.
    { from: 'failed', event: 'retry', to: 'recovering', note: 'retry from failure goes through recovery first' },
    { from: 'failed', event: 'reset', to: 'idle', note: 'explicit user/host action clears the failure' },
    { from: 'registered', event: 'reset', to: 'idle', note: 'logout / re-pair path' },
    // Spec Bagian 5, last row: the caller may close the session from ANY
    // state except `closed` itself. `closed` is terminal — it has no
    // outgoing edges, so every event dispatched there is illegal.
    ...exports.PAIRING_STATES.filter((state) => state !== 'closed').map((state) => ({
        from: state,
        event: 'close',
        to: 'closed',
        note: 'caller closes the session; cancel timers and challenges, persist the final state'
    }))
];
exports.PAIRING_TRANSITIONS = Object.freeze(PAIRING_TRANSITION_TABLE.map((transition) => Object.freeze(transition)));
const HISTORY_LIMIT = 64;
/** Spec Bagian 10: at most 5 attempts per 10-minute window per creds identity. */
exports.PAIRING_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
/** HB-974 addendum 21: written attempt-window range (one second to one day). */
const MIN_ATTEMPT_WINDOW_MS = 1000;
const MAX_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** HB-974 addendum 21: epoch-millisecond ceiling (year 2100) for window starts. */
const MAX_EPOCH_MS = 4_102_444_800_000;
/** Spec Bagian 10: a QR challenge may be re-issued at most 6 times within one attempt. */
exports.MAX_QR_CHALLENGE_REISSUES = 6;
/** Spec Bagian 10: a pairing code may be re-issued at most 3 times within one attempt. */
exports.MAX_CODE_CHALLENGE_REISSUES = 3;
/**
 * The pairing state machine. Pure and synchronous: transport and UI layers
 * feed it events; it owns the state, the attempt counter, and a bounded
 * transition history.
 */
class PairingMachine {
    _state = 'idle';
    _attempts = 0;
    _windowStartedAt;
    _qrReissues = 0;
    _codeReissues = 0;
    /**
     * HB-1028 addendum 1: whether each channel has issued its
     * FIRST challenge within the current attempt. The first
     * issuance is not a reissue — spec Bagian 10 caps re-issues
     * (initial challenge + 6 QR reissues / 3 code reissues), so
     * counting the first emission against the cap stopped QR
     * cycling one challenge early.
     */
    _qrIssued = false;
    _codeIssued = false;
    history = [];
    maxAttempts;
    attemptWindowMs;
    now;
    constructor(options = {}) {
        // HB-975 addendum 29: an array is not an options record,
        // and a present null field is not an omitted one.
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            // The `= {}` default only covers undefined; a null options
            // object from a JS host must fail with the same structured
            // config error as any other bad pairing config (S-1850).
            throw new errors_js_1.SessionError('bad-pairing-config', 'PairingMachine options must be an object');
        }
        // HB-729 addendum 31: an unknown option key is a typo
        // that silently dropped the budget it named — a
        // `maxAttempt: 2` ran on the default 5 with no
        // signal. Refuse keys outside the written set, like
        // the pairing-code manager; the enumeration is
        // guarded against a throwing ownKeys trap.
        {
            let keys;
            try {
                keys = Object.keys(options);
            }
            catch {
                throw new errors_js_1.SessionError('bad-pairing-config', 'PairingMachine options could not be read (an accessor threw)');
            }
            if (keys.length > 64) {
                throw new errors_js_1.SessionError('bad-pairing-config', 'PairingMachine options carry too many keys');
            }
            for (const key of keys) {
                if (key !== 'maxAttempts' && key !== 'attemptWindowMs' && key !== 'now') {
                    throw new errors_js_1.SessionError('bad-pairing-config', `PairingMachine options received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
                }
            }
        }
        // HB-1004 add. 14: read each option once into a local, then
        // validate and store that local — a clock getter answering
        // function, function, 42 used to pass validation and store
        // the number, so dispatch threw a raw TypeError.
        // HB-1004 addendum 127: the option reads are guarded — a
        // throwing getter escaped raw from the constructor.
        let maxAttempts;
        let attemptWindowMs;
        let nowOption;
        try {
            maxAttempts = options.maxAttempts;
            attemptWindowMs = options.attemptWindowMs;
            nowOption = options.now;
        }
        catch {
            throw new errors_js_1.SessionError('bad-pairing-config', 'PairingMachine options could not be read');
        }
        this.maxAttempts = maxAttempts === undefined ? 5 : maxAttempts;
        // HB-974 addendum 21: the budget cap is itself capped
        // at the written pairing ceiling — a maxAttempts of
        // 1e15 is a budget that never exhausts, the permanent
        // retry the cooldown exists to prevent.
        if (!Number.isSafeInteger(this.maxAttempts) || this.maxAttempts < 1 || this.maxAttempts > creds_js_1.MAX_PAIRING_ATTEMPTS) {
            throw new errors_js_1.SessionError('bad-pairing-config', `maxAttempts must be an integer in 1..${creds_js_1.MAX_PAIRING_ATTEMPTS}, got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(maxAttempts), 512)}`);
        }
        this.attemptWindowMs = attemptWindowMs === undefined ? exports.PAIRING_ATTEMPT_WINDOW_MS : attemptWindowMs;
        // HB-974 addendum 21: the window is a written range —
        // a sub-second window evaporates the cooldown and an
        // astronomical one latches `failed` past every real
        // restart; a fractional window was neither.
        if (!Number.isSafeInteger(this.attemptWindowMs) ||
            this.attemptWindowMs < MIN_ATTEMPT_WINDOW_MS ||
            this.attemptWindowMs > MAX_ATTEMPT_WINDOW_MS) {
            throw new errors_js_1.SessionError('bad-pairing-config', `attemptWindowMs must be an integer in ${MIN_ATTEMPT_WINDOW_MS}..${MAX_ATTEMPT_WINDOW_MS}, got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(attemptWindowMs), 512)}`);
        }
        // fix2318: a clock carrying a definitive failure field
        // is a clock stated failed, like a non-function clock.
        if (nowOption !== undefined && (typeof nowOption !== 'function' || hasDefinitiveFields(nowOption))) {
            throw new errors_js_1.SessionError('bad-pairing-config', 'the pairing clock override must be a function');
        }
        // The injected clock's RETURN value is sanitized at this
        // boundary too (HB-676 add. 4): a clock returning NaN makes
        // every window comparison false and one returning Infinity
        // poisons the stored window start (Infinity - Infinity = NaN),
        // either way the attempt window never shifts and `failed`
        // becomes the permanent latch spec Bagian 10 forbids — and a
        // NaN window start would be persisted into the attempt-window
        // snapshot. Non-finite readings degrade to the wall clock.
        const hostNow = nowOption;
        this.now = hostNow
            ? () => {
                // HB-676 add. 30: a clock that THROWS is the same
                // broken injection as one returning NaN — it used
                // to escape raw out of restoreAttemptWindow (and
                // every pruneWindow observation). Degrade to the
                // wall clock, exactly like a non-finite reading.
                let value;
                try {
                    // fix1814 (HB-775 addendum 14): a method clock runs
                    // with the host options as `this`.
                    value = hostNow.call(options);
                }
                catch {
                    return Date.now();
                }
                // HB-974 addendum 21: the reading also
                // takes the epoch domain — a fractional
                // or astronomical clock stamped a
                // window start the stores refuse to
                // persist, so the budget silently
                // reset on restart.
                return Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS ? value : Date.now();
            }
            : () => Date.now();
    }
    get state() {
        return this._state;
    }
    get attempts() {
        this.pruneWindow();
        return this._attempts;
    }
    /**
     * HB-721 addendum 6: charge one attempt against the
     * window WITHOUT a state transition — a pairing-code
     * request failure is a spent pairing attempt (spec
     * Bagian 10 budget) while the transport session stays
     * open and the machine stays in its awaiting state for
     * the host's next request. Returns true when this
     * charge spends the budget; the caller then drives the
     * machine to `failed` through the ordinary edges.
     */
    chargeAttempt() {
        // HB-676 addendum 157: one clock snapshot per charge,
        // taken before any state judgement — the stamp below
        // used to read the host clock after the terminal
        // check, so a clock that reentrantly closed the
        // machine still saw its attempt counted.
        const observedNow = this.now();
        this.pruneWindow(observedNow);
        // HB-516 addendum 1: a terminal machine spends
        // nothing — charging in `closed`/`failed` used to
        // move the counter for a session that can never
        // attempt again. The verdict reports the budget as
        // it stands.
        if (this._state === 'closed' || this._state === 'failed') {
            return this._attempts >= this.maxAttempts;
        }
        if (this._attempts === 0) {
            this._windowStartedAt = observedNow;
        }
        // HB-516 addendum 1: the counter clamps at the
        // written pairing ceiling — a restore at the cap
        // plus one charge snapshot 1001, a window both
        // stores refuse, so the budget never persisted and
        // a restart handed back a full one.
        this._attempts = Math.min(this._attempts + 1, creds_js_1.MAX_PAIRING_ATTEMPTS);
        return this._attempts >= this.maxAttempts;
    }
    /** QR challenges re-issued so far within the current attempt (spec Bagian 10 cap: MAX_QR_CHALLENGE_REISSUES). */
    get qrReissues() {
        return this._qrReissues;
    }
    /** Pairing codes re-issued so far within the current attempt (spec Bagian 10 cap: MAX_CODE_CHALLENGE_REISSUES). */
    get codeReissues() {
        return this._codeReissues;
    }
    /** Snapshot the running attempt window for persistence across restarts (spec Bagian 9). */
    snapshotAttemptWindow() {
        this.pruneWindow();
        return { attempts: this._attempts, windowStartedAt: this._windowStartedAt ?? 0 };
    }
    /**
     * Restore a window snapshot taken by another instance (a restarted
     * process). A snapshot whose window has already shifted restores as
     * a fresh budget; one whose budget is spent restores a fresh machine
     * straight into `failed`, so the cooldown survives the restart
     * instead of silently re-arming.
     */
    restoreAttemptWindow(snapshot) {
        // HB-1004 add. 14: snapshot both fields once — an attempts
        // getter answering 1 then NaN stored NaN, and the budget
        // never exhausted again.
        // HB-1004 addendum 141: a throwing snapshot getter takes
        // the same structured refusal as a malformed window.
        let attempts;
        let windowStartedAt;
        let refused = false;
        try {
            attempts = snapshot && typeof snapshot === 'object' && !isArrayValue(snapshot) ? snapshot.attempts : undefined;
            windowStartedAt = snapshot && typeof snapshot === 'object' && !isArrayValue(snapshot) ? snapshot.windowStartedAt : undefined;
            // fix2211 (HB-907 addendum 6): a snapshot carrying a
            // definitive refusal field is a failed window read —
            // restoring it spent pairing budget from a snapshot
            // its source declared failed. Judged before any
            // state mutation, like the shape verdict below.
            refused = isDefinitiveMaterial(snapshot);
        }
        catch {
            throw new errors_js_1.SessionError('bad-pairing-window', 'a pairing attempt window snapshot could not be read (an accessor threw)');
        }
        // HB-974 addenda 21 + 23: the restored window takes
        // the stores' domains — attempts a safe integer
        // within the written cap (2^60 used to restore, then
        // snapshot back a window both stores refuse, losing
        // the budget silently on restart) and windowStartedAt
        // an epoch-millisecond safe integer.
        if (refused ||
            !snapshot ||
            typeof snapshot !== 'object' ||
            isArrayValue(snapshot) ||
            !Number.isSafeInteger(attempts) ||
            attempts < 0 ||
            attempts > creds_js_1.MAX_PAIRING_ATTEMPTS ||
            !Number.isSafeInteger(windowStartedAt) ||
            windowStartedAt < 0 ||
            windowStartedAt > MAX_EPOCH_MS) {
            throw new errors_js_1.SessionError('bad-pairing-window', 'a pairing attempt window snapshot needs an attempts count within the written cap and an epoch-millisecond windowStartedAt');
        }
        // HB-907: a snapshot with attempts > 0 but windowStartedAt 0
        // is inconsistent — in-tree snapshots encode "no window" as
        // 0 ONLY alongside a zero count (snapshotAttemptWindow), so
        // a positive count with a zero start is a foreign or corrupt
        // store shape. Mapping the zero to `undefined` ("no window")
        // latched it forever: pruneWindow returns early with no
        // window, so the count never decayed and the machine stayed
        // in `failed` (or kept a permanently spent partial budget)
        // against time itself. Give the orphaned count a window
        // that starts now — the treatment pruneWindow already gives
        // a future start: the spent budget still applies, but only
        // for one real window measured from the restore.
        this._attempts = attempts;
        // HB-907 addendum 2: the mirror orphan shape — a zero
        // count beside a positive start — restored verbatim and
        // snapshot back a window both stores refuse (a start is
        // only meaningful alongside a positive count), breaking
        // the restore→snapshot→save round-trip. A zero count
        // means no window, whatever start rode along.
        // HB-676 addendum 159: the orphan start and the
        // prune judgement share one clock snapshot.
        const observedNow = this.now();
        this._windowStartedAt = attempts > 0 ? (windowStartedAt > 0 ? windowStartedAt : observedNow) : undefined;
        this.pruneWindow(observedNow);
        if (this._attempts >= this.maxAttempts && this._state === 'idle') {
            this._state = 'failed';
        }
    }
    /**
     * Spec Bagian 10: once the stored window start is a full window in
     * the past, the window has shifted — the count resets and `failed`
     * stops being a latch. Runs at every observation point so no timer
     * is needed to shift the window.
     */
    pruneWindow(observedNow = this.now()) {
        if (this._windowStartedAt === undefined) {
            return;
        }
        // HB-676 addendum 159: one clock reading per
        // observation — the clamp and the shift judgement
        // used to read the injected clock up to three
        // times, so a clock flipping between reads clamped
        // the start to its first answer and then measured
        // the shift against its second, refunding the
        // budget inside a single observation. Callers that
        // stamp from the same observation pass their own
        // snapshot in (HB-676 addendum 157).
        // A window start in the future is a corrupt or clock-skewed
        // store: left alone, `now - start` stays negative for years and
        // the window never shifts, latching `failed` permanently — the
        // exact latch spec Bagian 10 forbids. Clamp the start to now:
        // the spent budget still applies, but only for one real window
        // measured from the clamp.
        if (this._windowStartedAt > observedNow) {
            this._windowStartedAt = observedNow;
        }
        if (observedNow - this._windowStartedAt >= this.attemptWindowMs) {
            this._attempts = 0;
            this._windowStartedAt = undefined;
            // HB-1028 addendum 3: a shifted window is a
            // fresh attempt allowance — the reissue
            // counters re-arm with it. They used to
            // survive the shift, so an attempt whose
            // budget the window had refunded still met
            // a spent reissue cap with no pending
            // challenge and no reset edge.
            this.clearReissues();
        }
    }
    clearWindow() {
        this._attempts = 0;
        this._windowStartedAt = undefined;
    }
    clearReissues() {
        this._qrReissues = 0;
        this._codeReissues = 0;
        this._qrIssued = false;
        this._codeIssued = false;
    }
    get transitions() {
        // A defensive copy, entries included: the internal history is
        // capped at HISTORY_LIMIT by dispatch, and a live reference
        // would let a host clear it or push it past that cap (HB-629).
        return this.history.map((entry) => ({ ...entry }));
    }
    can(event) {
        return exports.PAIRING_TRANSITIONS.some((t) => t.from === this._state && t.event === event);
    }
    /**
     * Charge one challenge emission against the named channel's
     * per-attempt reissue budget (spec Bagian 10: initial + 6 QR /
     * initial + 3 code). The first emission of an attempt arms the
     * channel without spending budget (HB-1028 addendum 1); a spent
     * budget throws `challenge-reissue-exhausted` and charges
     * nothing. Charging is kind-explicit so the pairing-code
     * issuance gate can charge the code budget even when a
     * pairingState listener has already switched the machine back
     * to the scan channel (HB-609 addendum 120).
     */
    chargeChallengeReissue(kind, observedNow) {
        // HB-1028 addendum 4: the kind domain is enforced at
        // runtime, not only in the type — every value other
        // than 'qr' used to fall into the code channel, so a
        // host's bogus kind spent (and refunded) the code
        // budget without a verdict.
        if (kind !== 'qr' && kind !== 'code') {
            throw new errors_js_1.SessionError('bad-reissue-kind', `challenge reissue kind must be "qr" or "code", got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(kind), 512)}`, { kind: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(kind), 512) });
        }
        // fix1967 (HB-1028 addendum 6): the observedNow
        // snapshot takes the same epoch-millisecond domain
        // as an injected clock reading before it may prune
        // — it used to reach pruneWindow raw, so NaN, a
        // string, or an astronomical value was accepted
        // silently and a seconds-unit value clamped the
        // window start into the distant past, refunding
        // the attempt budget at the next observation. An
        // out-of-domain snapshot is a structured refusal
        // beside bad-reissue-kind, and charges nothing.
        if (observedNow !== undefined && (!Number.isSafeInteger(observedNow) || observedNow < 0 || observedNow > MAX_EPOCH_MS)) {
            throw new errors_js_1.SessionError('bad-observed-now', `challenge reissue observedNow must be an epoch-millisecond safe integer, got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(observedNow), 512)}`, { observedNow: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(observedNow), 512) });
        }
        // HB-1028 addendum 5: a shifted window re-arms the
        // reissue counters (addendum 3), but the shift is
        // only observed at prune points — dispatch pruned,
        // this direct charge did not, so a charge landing
        // after the shift still met the spent budget the
        // window had already refunded. fix1779 (HB-676 addendum
        // 162): a caller that already snapshotted the clock passes
        // it in — a second host-clock read here let a reentrant
        // clock close the machine mid-dispatch.
        // fix1967: an in-domain snapshot still may not move
        // the window by itself. One earlier than the window
        // start (the seconds-unit shape) never prunes, so it
        // cannot clamp the start backwards; one far enough
        // ahead to shift the window is judged against the
        // machine's own clock first — the extra read happens
        // only on that shift path, never on the dispatch
        // snapshot path fix1779 protects, where the window
        // was already pruned with the same snapshot — so a
        // foreign future snapshot cannot refund a failed
        // machine while a genuinely elapsed window still can.
        if (observedNow === undefined) {
            this.pruneWindow();
        }
        else if (this._windowStartedAt !== undefined && observedNow >= this._windowStartedAt) {
            this.pruneWindow(observedNow - this._windowStartedAt >= this.attemptWindowMs ? Math.max(this._windowStartedAt, Math.min(observedNow, this.now())) : observedNow);
        }
        const isQr = kind === 'qr';
        if (isQr ? !this._qrIssued : !this._codeIssued) {
            if (isQr) {
                this._qrIssued = true;
            }
            else {
                this._codeIssued = true;
            }
            return;
        }
        const reissues = isQr ? this._qrReissues : this._codeReissues;
        const limit = isQr ? exports.MAX_QR_CHALLENGE_REISSUES : exports.MAX_CODE_CHALLENGE_REISSUES;
        if (reissues >= limit) {
            throw new errors_js_1.SessionError('challenge-reissue-exhausted', `${isQr ? 'QR challenge' : 'pairing code'} reissue budget (${limit} per attempt) is spent for this pairing attempt`, { kind, limit, reissues, state: this._state });
        }
        if (isQr) {
            this._qrReissues += 1;
        }
        else {
            this._codeReissues += 1;
        }
    }
    /**
     * Refund the most recent charge on the named channel: the
     * budget counts emissions, so an issuance the server
     * definitively refused (rate-limited, malformed answer)
     * emitted nothing and must not spend it — otherwise repeated
     * refusals wedge the attempt in its awaiting state with the
     * budget spent and no attempt charge ever landing
     * (HB-609 addendum 120 vs HB-1028 addendum 2). Refunding an
     * arming emission un-arms the channel; refunding with nothing
     * charged is a no-op.
     */
    refundChallengeReissue(kind) {
        // HB-1028 addendum 4: the refund takes the same kind
        // domain as the charge — a bogus kind used to free
        // the code budget it never legitimately spent.
        if (kind !== 'qr' && kind !== 'code') {
            throw new errors_js_1.SessionError('bad-reissue-kind', `challenge reissue kind must be "qr" or "code", got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(kind), 512)}`, { kind: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(kind), 512) });
        }
        if (kind === 'qr') {
            if (this._qrReissues > 0) {
                this._qrReissues -= 1;
            }
            else {
                this._qrIssued = false;
            }
        }
        else if (this._codeReissues > 0) {
            this._codeReissues -= 1;
        }
        else {
            this._codeIssued = false;
        }
    }
    /**
     * Apply an event. Illegal transitions throw a descriptive SessionError.
     * 'attempt-failed' increments the counter; once the budget is spent the
     * machine reports `attemptsExhausted` so the caller dispatches the
     * dedicated event instead of retrying forever — from `failed`, where
     * that event is illegal, a spent-budget retry instead points at
     * reset or the attempt window shifting (HB-721 addendum 5).
     */
    dispatch(event, options) {
        // HB-1004 addendum 279: read `chargeAttempt` once, up
        // front, behind a guard — a throwing getter or a revoked
        // options Proxy used to escape raw (no `code`) from the
        // charge check below, ahead of any state change. An
        // unreadable options record is a structured refusal.
        let chargeAttempt = true;
        try {
            chargeAttempt = options?.chargeAttempt !== false;
        }
        catch {
            throw new errors_js_1.SessionError('bad-dispatch-options', 'pairing dispatch options could not be read (an accessor threw)');
        }
        // HB-676 addendum 157: the clock snapshot is taken
        // before the transition lookup and every later
        // stamp in this dispatch spends it — the charge
        // stamp used to read the host clock after the
        // transition was found, so a clock that
        // reentrantly dispatched `close` saw the outer
        // frame write its stale transition over the
        // closed machine and resurrect it. With the
        // snapshot first, host code runs before any state
        // judgement and the lookup judges the state the
        // reentrant dispatch left behind.
        const observedNow = this.now();
        this.pruneWindow(observedNow);
        const transition = exports.PAIRING_TRANSITIONS.find((t) => t.from === this._state && t.event === event);
        if (!transition) {
            throw new errors_js_1.SessionError('illegal-transition', `pairing event "${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(event), 512)}" is not valid in state "${this._state}"`, {
                state: this._state,
                event: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(event), 512)
            });
        }
        // Spec Bagian 10: challenge re-issues are capped per attempt —
        // at most 6 QR challenges and at most 3 pairing codes. The cap
        // is enforced here, in the machine, so no caller can re-issue
        // forever: past the cap the dispatch is refused with a
        // structured error and the machine stays in its awaiting state
        // (the attempt itself can still complete, fail, or be closed).
        // Counters are per kind and survive a channel switch (`begin`
        // between awaiting states), so switching channels cannot
        // launder a spent reissue budget; they re-arm when a fresh
        // attempt issues its first challenge (the handshake-done edges
        // below) and clear with the attempt window on reset/validation.
        if (event === 'challenge-reissued') {
            this.chargeChallengeReissue(transition.from === 'awaiting-scan' ? 'qr' : 'code', observedNow);
        }
        // HB-942: a fresh attempt re-arms BOTH reissue counters on
        // EITHER handshake-done edge. Resetting only the entered
        // channel's counter left the other channel's spent budget
        // standing, so an attempt that switched channel (via the
        // `begin` edges between awaiting states, which deliberately
        // do NOT reset anything — the anti-laundering rule for a
        // switch WITHIN one attempt) inherited a budget it never
        // spent and its first reissue was refused.
        if (event === 'handshake-done' || event === 'handshake-done-code') {
            this.clearReissues();
        }
        // A transport lost after the session opened but before
        // registration (from an awaiting or validating state) consumes
        // one attempt from the same window: each drop-and-reconnect
        // cycle is a pairing attempt, so a peer that drops every
        // post-handshake connection burns the budget exactly like a
        // pre-open failure instead of looping forever. transport-lost
        // from connecting/handshake does not count — that failure is
        // reported separately as attempt-failed by the connect path.
        // HB-721 add. 4: transport-lost from registered counts too.
        // Add. 1 charged only the FAILED reconnect (the registered
        // attempt-failed edge), so a peer that drops every session
        // AFTER a successful reconnect charged nothing per cycle —
        // the loop never reached `failed`. The drop itself is the
        // charged unit now, whatever the reconnect's outcome; a
        // failed reconnect still charges separately via
        // attempt-failed, exactly as add. 1 prescribed.
        // HB-1053 addendum 1: a server-requested restart
        // (stream:error 515) is not a failed attempt — the
        // caller passes chargeAttempt:false for that one
        // transport-lost, so the restart cycle reconnects
        // without spending the pairing budget.
        if (chargeAttempt &&
            (event === 'attempt-failed' ||
                (event === 'transport-lost' &&
                    (transition.from === 'awaiting-scan' ||
                        transition.from === 'awaiting-code' ||
                        transition.from === 'validating' ||
                        transition.from === 'registered')))) {
            if (this._attempts === 0) {
                this._windowStartedAt = observedNow;
            }
            // HB-516 addendum 1: the dispatch charge clamps
            // at the same written ceiling as chargeAttempt
            // — a restored cap plus one failed attempt
            // snapshot a window the stores refuse.
            this._attempts = Math.min(this._attempts + 1, creds_js_1.MAX_PAIRING_ATTEMPTS);
        }
        if (event === 'retry' && this._attempts >= this.maxAttempts) {
            // HB-721 addendum 5: the guidance must name an exit
            // that exists from the CURRENT state. From
            // `recovering`, attempts-exhausted is the legal
            // dedicated event. From `failed` that event is an
            // illegal transition — pointing the caller at it
            // sent them into a second structured error with no
            // way forward; the exits from `failed` are reset
            // or the attempt window shifting.
            throw new errors_js_1.SessionError('attempts-exhausted', transition.from === 'failed'
                ? `pairing attempt budget (${this.maxAttempts}) is spent — dispatch reset, or wait for the attempt window to shift`
                : `pairing attempt budget (${this.maxAttempts}) is spent — dispatch attempts-exhausted`, {
                attempts: this._attempts
            });
        }
        if (event === 'reset') {
            this.clearWindow();
            this.clearReissues();
        }
        if (event === 'validation-ok') {
            // A completed fresh pairing (from `validating`) clears
            // the window: the attempt succeeded, so its charges are
            // spent history. A revalidation straight from
            // `handshake` is a RECONNECT of an already-registered
            // session, not a completed pairing — clearing there
            // would refund the drop charge (HB-721 add. 4) and the
            // failed-reconnect charges (add. 1) on every successful
            // cycle, and the drop-and-reconnect loop would again
            // never reach `failed`. Reissue counters clear on both
            // edges: a live session has no challenge outstanding.
            if (transition.from === 'validating') {
                this.clearWindow();
            }
            this.clearReissues();
        }
        const from = this._state;
        this._state = transition.to;
        this.history.push({ from, event, to: transition.to });
        if (this.history.length > HISTORY_LIMIT) {
            this.history.splice(0, this.history.length - HISTORY_LIMIT);
        }
        return { state: this._state, attemptsExhausted: this._attempts >= this.maxAttempts };
    }
}
exports.PairingMachine = PairingMachine;
//# sourceMappingURL=pairing.js.map