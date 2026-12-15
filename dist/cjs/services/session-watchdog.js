"use strict";
// Session watchdog service.
//
// A session can look alive while being deaf: the transport is still
// connected (and, when the host supplies a health probe, still
// healthy) yet no inbound traffic has arrived for a long time. That
// state is indistinguishable from a genuinely quiet conversation at
// the transport layer, so this service only REPORTS it — it emits a
// 'session.watchdog' event on the service bus and leaves every
// recovery decision (reconnect, resync, nothing) to the host. It
// never reconnects, never sends, and never ends anything itself:
// acting on a false deaf report would tear down a healthy session,
// which is strictly worse than reporting a real one late.
//
// False-deaf avoidance drives the guards below:
//   - a disconnected or unhealthy session is never reported deaf —
//     its silence already has an owner (the reconnect path);
//   - a probe that throws is treated as "not usable", never as
//     evidence either way, so a broken probe cannot manufacture a
//     report;
//   - numeric options are sanitised at the boundary — a NaN quiet
//     threshold must never fire a false report and a NaN interval
//     must never spin a timer;
//   - one episode reports once. The episode re-arms only when real
//     inbound traffic arrives (markInbound), which also closes a
//     fired episode with a single 'recovered' report.
Object.defineProperty(exports, "__esModule", { value: true });
exports.SessionWatchdogService = exports.DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS = exports.DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS = void 0;
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
exports.DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS = 10 * 60 * 1000;
exports.DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS = 30 * 1000;
/** Node's timer ceiling: a delay above this overflows setInterval to ~1 ms (HB-963). */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * HB-974 addendum 35: the epoch-millisecond domain a clock
 * reading must sit in (the PairingMachine boundary of HB-974
 * addendum 21) — year 2100 in epoch ms.
 */
const MAX_EPOCH_MS = 4_102_444_800_000;
/**
 * A usable duration is a finite positive number; anything else falls back,
 * per the header. The result is clamped to the timer ceiling: a host
 * interval above it (a 30-day check interval is plausible) would
 * otherwise overflow Node's timer to ~1 ms and hot-spin checkNow().
 */
const sanitisePositiveMs = (value, fallback) => 
// Floor at 1 ms: a positive fraction below 0.5 handed raw to
// setInterval spins checkNow() at ~1 ms forever (HB-547 add. 4 /
// HB-963 add. 2 — checkIntervalMs shares this sanitizer).
typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS) : fallback;
// HB-1004 addenda 247-250 (batch 3.0.24): shape and error probes
// must survive a revoked Proxy — `Array.isArray` and `instanceof`
// run the proxy's getPrototypeOf trap, which throws a raw
// TypeError once the proxy is revoked, replacing the structured
// verdict the probe exists to produce. A value that cannot answer
// its own shape is simply not that shape.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isKernelErrorValue = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const isWeakMapValue = (value) => {
    try {
        return value instanceof WeakMap;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 250: `typeof` alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — the
// verdict accepted a dead probe/clock/emit as live, so the
// watchdog either never reported or died at its first emit. A
// function that cannot answer its own prototype is not
// callable in any usable sense.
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
const probeOrFalse = (probe) => {
    try {
        // HB-729 addendum 7: only the boolean true proves the
        // session usable — a truthy non-boolean probe result
        // ('false' from an untyped host) read as "connected"
        // and fired the deaf-session report on no evidence.
        return probe() === true;
    }
    catch {
        // A throwing probe proves nothing about the session; treating
        // it as "not usable" suppresses the report instead of firing
        // one on no evidence.
        return false;
    }
};
const SHARED_EPISODE_KEY = Symbol.for('aunucore.watchdog-episode.v1');
const globalEpisodeFallback = () => {
    const key = Symbol.for('aunucore.watchdog-episode-fallback.v1');
    const holder = globalThis;
    const existing = holder[key];
    if (isWeakMapValue(existing)) {
        return existing;
    }
    const created = new WeakMap();
    holder[key] = created;
    return created;
};
const sharedEpisodeFor = (bus, create) => {
    try {
        const existing = bus[SHARED_EPISODE_KEY];
        if (typeof existing === 'object' &&
            existing !== null &&
            typeof existing.lastInboundAt === 'number' &&
            typeof existing.firedForEpisode === 'boolean') {
            return existing;
        }
        const episode = create();
        Object.defineProperty(bus, SHARED_EPISODE_KEY, { value: episode, writable: true, configurable: true });
        return episode;
    }
    catch {
        const fallback = globalEpisodeFallback();
        const existing = fallback.get(bus);
        if (existing !== undefined) {
            return existing;
        }
        const episode = create();
        fallback.set(bus, episode);
        return episode;
    }
};
class SessionWatchdogService {
    name = 'session-watchdog';
    emit;
    quietAfterMs;
    checkIntervalMs;
    isConnected;
    isHealthy;
    nowFn;
    shared;
    timer;
    // HB-631 addendum 5: dispose() is terminal. Without the
    // latch, markInbound/checkNow after dispose still emitted
    // recovered/deaf reports on a bus whose owner had torn the
    // service down, and start() quietly resurrected it
    // (running=true) — a disposed watchdog reporting deaf
    // sessions nobody owns anymore.
    disposed = false;
    constructor(options) {
        // HB-975 addendum 29: an array is not an options record.
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService requires an options object with a bus', {});
        }
        // HB-1004 addenda 134/141: a throwing bus/emit/option
        // getter takes the same structured refusal as a missing
        // emit function.
        const hostRead = (read) => {
            try {
                return read();
            }
            catch (error) {
                // HB-1004 addendum 249: the classification probe
                // runs guarded — a getter that throws a revoked
                // Proxy made the catch's own `instanceof` throw
                // raw out of the error path, replacing the
                // structured refusal.
                if (isKernelErrorValue(error)) {
                    throw error;
                }
                throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService options could not be read (an accessor threw)', {});
            }
        };
        const bus = hostRead(() => options?.bus);
        // HB-1004 add. 47: snapshot emit once, bound — storing the live
        // bus and re-reading emit at report time let a getter swap in a
        // non-function after validation, so checkNow threw a raw
        // TypeError with the episode already marked fired and the deaf
        // report burned.
        const emit = hostRead(() => typeof bus === 'object' && bus !== null && !isArrayValue(bus) ? bus.emit : undefined);
        if (!isLiveFunction(emit)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService requires a bus with an emit function', {});
        }
        // HB-1004 addendum 250: binding reads the function's own
        // `bind` member — a hostile shadow on an otherwise live
        // emit threw raw here; the bind takes the same
        // structured refusal as every other options read.
        this.emit = hostRead(() => emit.bind(bus));
        // HB-1004 addendum 59: pin every option exactly once —
        // typeof-checking a probe and then re-reading it for the
        // assignment let a getter answer a function first and a
        // non-function (or a throw) second, so construction
        // passed and the first check died raw.
        const quietAfterMs = hostRead(() => options.quietAfterMs);
        const checkIntervalMs = hostRead(() => options.checkIntervalMs);
        const isConnected = hostRead(() => options.isConnected);
        const isHealthy = hostRead(() => options.isHealthy);
        const now = hostRead(() => options.now);
        this.quietAfterMs = sanitisePositiveMs(quietAfterMs, exports.DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS);
        this.checkIntervalMs = sanitisePositiveMs(checkIntervalMs, exports.DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS);
        // HB-975 addendum 17: a present-but-non-function probe or
        // clock used to be silently replaced by the permissive
        // default — a host that wired isConnected to a config
        // string got deaf reports on no evidence. Only an absent
        // probe defaults.
        if (isConnected !== undefined && !isLiveFunction(isConnected)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService isConnected must be a function when supplied', {
                received: typeof isConnected
            });
        }
        if (isHealthy !== undefined && !isLiveFunction(isHealthy)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService isHealthy must be a function when supplied', {
                received: typeof isHealthy
            });
        }
        if (now !== undefined && !isLiveFunction(now)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService now must be a function when supplied', {
                received: typeof now
            });
        }
        this.isConnected = isLiveFunction(isConnected) ? isConnected : () => true;
        this.isHealthy = isLiveFunction(isHealthy) ? isHealthy : () => true;
        this.nowFn = isLiveFunction(now) ? now : Date.now;
        // The episode clock starts at construction: a session that has
        // never carried traffic is quiet from the moment the watchdog
        // begins watching it, not from some earlier epoch. A
        // sibling watchdog over the same bus joins the
        // episode already running (HB-795 add. 24).
        this.shared = sharedEpisodeFor(bus, () => ({ lastInboundAt: this.safeNow(), firedForEpisode: false }));
    }
    start() {
        if (this.disposed || this.timer !== undefined) {
            return;
        }
        this.timer = setInterval(() => {
            // HB-676 add. 30: nothing may escape the interval — a
            // throwing host bus.emit used to surface as an uncaught
            // exception from the timer callback.
            try {
                this.checkNow();
            }
            catch {
                // The next interval retries the check.
            }
        }, this.checkIntervalMs);
        // The watchdog must never keep a host process alive by itself.
        const timer = this.timer;
        if (typeof timer.unref === 'function') {
            ;
            timer.unref.call(this.timer);
        }
    }
    dispose() {
        this.disposed = true;
        if (this.timer !== undefined) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }
    /** Record inbound activity: re-arms the episode and closes a fired one with one 'recovered' report. */
    markInbound() {
        if (this.disposed) {
            return;
        }
        this.shared.lastInboundAt = this.safeNow();
        if (this.shared.firedForEpisode) {
            // HB-698 addendum 29: close the episode BEFORE the
            // emit — a handler calling markInbound (or
            // checkNow) from inside the recovered report used
            // to re-enter with the episode still fired and
            // emit a second report for the same episode. A
            // throwing emit re-arms the episode so the next
            // markInbound retries the report (HB-676 add. 30).
            this.shared.firedForEpisode = false;
            try {
                // HB-676 addendum 79: settle the emit result —
                // a host bus whose emit is async (assignable
                // to void) and rejects orphaned that
                // rejection with no owner. A synchronous
                // throw still lands in the catch below.
                (0, thenable_js_1.settleThenable)(this.emit('session.watchdog', { state: 'recovered' }));
            }
            catch {
                this.shared.firedForEpisode = true;
            }
        }
    }
    /** One synchronous check; returns true exactly when it emitted a deaf report. */
    checkNow() {
        if (this.disposed) {
            return false;
        }
        if (!probeOrFalse(this.isConnected) || !probeOrFalse(this.isHealthy)) {
            return false;
        }
        const quietForMs = this.safeNow() - this.shared.lastInboundAt;
        if (!Number.isFinite(quietForMs) || quietForMs < this.quietAfterMs || this.shared.firedForEpisode) {
            return false;
        }
        // HB-698 addendum 29: mark the episode fired BEFORE
        // the emit — a handler calling checkNow from inside
        // the deaf report used to emit a second deaf report
        // for the same episode, and a handler calling
        // markInbound left the episode fired over fresh
        // traffic, arming a phantom recovered. A throwing
        // emit un-marks the episode (HB-676 add. 30: the
        // report is retried, never burned) unless inbound
        // traffic already closed it during the emit.
        const episodeStamp = this.shared.lastInboundAt;
        this.shared.firedForEpisode = true;
        try {
            // HB-676 addendum 79: settle the emit result (see
            // markInbound) — the episode stays marked fired
            // before the emit, and only a synchronous throw
            // un-marks it below.
            (0, thenable_js_1.settleThenable)(this.emit('session.watchdog', { state: 'deaf', detail: `no inbound traffic for ${quietForMs}ms` }));
        }
        catch {
            if (this.shared.lastInboundAt === episodeStamp) {
                this.shared.firedForEpisode = false;
            }
            return false;
        }
        return true;
    }
    getState() {
        return {
            lastInboundAt: this.shared.lastInboundAt,
            quietForMs: this.safeNow() - this.shared.lastInboundAt,
            running: this.timer !== undefined,
            firedForEpisode: this.shared.firedForEpisode
        };
    }
    safeNow() {
        let value;
        try {
            value = this.nowFn();
        }
        catch {
            return Date.now();
        }
        // HB-974 addendum 35: a finite reading outside the
        // epoch domain is not a usable clock — a far-past
        // construction stamp made the first check report a
        // deaf session that was never quiet, and a far-future
        // stamp kept quietForMs negative forever, silencing
        // the watchdog. Out-of-domain readings degrade to the
        // wall clock, like a throwing clock. A fractional
        // in-domain reading is a usable clock (HB-963
        // addendum 2 drives the watchdog on fractional test
        // time): it floors to whole milliseconds.
        return Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS ? Math.floor(value) : Date.now();
    }
}
exports.SessionWatchdogService = SessionWatchdogService;
//# sourceMappingURL=session-watchdog.js.map