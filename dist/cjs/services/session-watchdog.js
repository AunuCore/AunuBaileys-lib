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
//     fired episode with a single 'recovered' report; a reconnect
//     after an outage closes a fired episode the same way
//     (HB-1004 addendum 328) — the host that acted on the deaf
//     report is told the episode ended.
Object.defineProperty(exports, "__esModule", { value: true });
exports.SessionWatchdogService = exports.DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS = exports.DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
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
// fix2104 (HB-676 addendum 245): a result record carrying
// acknowledged:false or a non-empty error field is the same
// definitive refusal in record form — an undelivered
// deaf/recovered emit read as delivered and burned the
// episode's report with no retry. Only those definitive
// fields judge; no per-dialect count is guessed. A throwing
// field getter proves nothing and is guarded.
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
// fix2324 (HB-795 addendum 156): the same definitive fields
// riding on otherwise lawful material — the bus object, its
// emit function, the isConnected/isHealthy/now probes —
// state that material failed, so the watchdog must never
// report over it. This is the isDefinitiveRefusalRecord
// field judgement above (acknowledged false, or a non-empty
// error/errors; this file's legacy error: 0 / [] no-data
// reading stays lawful) applied to the bus and callables. A
// throwing field getter proves nothing and is guarded.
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
const probeVerdictOf = (probe) => {
    try {
        // HB-729 addendum 7: only the boolean true proves the
        // session usable — a truthy non-boolean probe result
        // ('false' from an untyped host) read as "connected"
        // and fired the deaf-session report on no evidence.
        // A non-boolean answer is not the boolean false
        // either: it is no evidence, so it takes the
        // unknown verdict beside a throw.
        const answer = probe();
        return answer === true ? 'usable' : answer === false ? 'disconnected' : 'unknown';
    }
    catch {
        // A throwing probe proves nothing about the session;
        // treating it as "not usable" suppresses the report
        // instead of firing one on no evidence — and it must
        // not be recorded as a disconnect observation.
        return 'unknown';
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
// HB-795 addendum 57: the shared stamp takes the epoch
// domain safeNow() already enforces on its own readings —
// a foreign episode carrying NaN/Infinity (or a stamp past
// the ceiling) used to be adopted as-is, and its quiet
// arithmetic silenced the watchdog permanently.
const isValidEpisodeStamp = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS;
const sharedEpisodeFor = (bus, create) => {
    try {
        const existing = bus[SHARED_EPISODE_KEY];
        if (typeof existing === 'object' &&
            existing !== null &&
            isValidEpisodeStamp(existing.lastInboundAt) &&
            typeof existing.firedForEpisode === 'boolean') {
            // HB-795 addendum 55: an episode minted by the
            // other module copy (or an older build) may carry
            // no owner count — normalise it to zero live
            // owners so this construction's increment and the
            // last dispose's retirement stay exact.
            const episode = existing;
            if (typeof episode.owners !== 'number' || !Number.isSafeInteger(episode.owners) || episode.owners < 0) {
                episode.owners = 0;
            }
            // HB-795 addendum 61: an episode minted by an
            // older build carries no disconnect observation
            // — normalise it to none observed, like the
            // owner count above.
            if (typeof episode.disconnectedObserved !== 'boolean') {
                episode.disconnectedObserved = false;
            }
            // HB-1004 addendum 329: an episode minted by an
            // older build carries no clock high-water mark
            // — normalise it to the stamp itself, the
            // highest reading that episode can prove.
            if (!isValidEpisodeStamp(episode.clockHighWater)) {
                episode.clockHighWater = episode.lastInboundAt;
            }
            if (episode.rollbackFloor !== undefined && !isValidEpisodeStamp(episode.rollbackFloor)) {
                episode.rollbackFloor = undefined;
            }
            // HB-1004 addendum 341 (fix1340): an episode
            // minted by an older build carries no offset
            // bookkeeping — normalise it to none, and the
            // first episode-clock read re-derives the
            // offset from the high-water/floor pair.
            if (typeof episode.episodeOffsetMs !== 'number' || !Number.isFinite(episode.episodeOffsetMs)) {
                episode.episodeOffsetMs = 0;
            }
            if (episode.lastRawReading !== undefined && !isValidEpisodeStamp(episode.lastRawReading)) {
                episode.lastRawReading = undefined;
            }
            if (episode.lastMonoReading !== undefined && (typeof episode.lastMonoReading !== 'number' || !Number.isFinite(episode.lastMonoReading))) {
                episode.lastMonoReading = undefined;
            }
            return episode;
        }
        const episode = create();
        Object.defineProperty(bus, SHARED_EPISODE_KEY, { value: episode, writable: true, configurable: true });
        return episode;
    }
    catch {
        const fallback = globalEpisodeFallback();
        const existing = fallback.get(bus);
        if (existing !== undefined && isValidEpisodeStamp(existing.lastInboundAt)) {
            return existing;
        }
        const episode = create();
        fallback.set(bus, episode);
        return episode;
    }
};
/**
 * HB-795 addendum 55: retire an episode whose last owner
 * disposed — remove it from the bus (and the fallback map)
 * so the next watchdog over this bus mints a fresh episode
 * whose clock starts at its own construction. Removal is
 * identity-checked: an episode another owner already
 * replaced is never deleted under it.
 */
const retireSharedEpisode = (bus, episode) => {
    try {
        if (bus[SHARED_EPISODE_KEY] === episode) {
            Reflect.deleteProperty(bus, SHARED_EPISODE_KEY);
        }
    }
    catch {
        // A bus that refuses the delete keeps the episode;
        // the fallback removal below still runs.
    }
    try {
        const fallback = globalEpisodeFallback();
        if (fallback.get(bus) === episode) {
            fallback.delete(bus);
        }
    }
    catch {
        // The fallback map is best-effort storage; a refusal
        // here must not break dispose.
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
    /** The bus this watchdog's episode rides, kept so the last dispose can retire it (HB-795 addendum 55). */
    episodeBus;
    timer;
    /** HB-676 addendum 140: sequence of recovered reports this instance emitted; an async rejection re-arms only while its own report is still the latest. */
    recoveredEmitSeq = 0;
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
        // HB-729 addendum 19: an unknown option key is a typo
        // that silently dropped the wiring it named — an
        // `isConncted` probe fell back to the permissive
        // default and the watchdog reported deaf on no
        // evidence. Refuse keys outside the written set.
        // The enumeration itself is guarded: an options
        // object whose keys cannot be read takes the same
        // structured refusal as every other options read.
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService options could not be read (an accessor threw)', {});
        }
        for (const optionKey of optionKeys) {
            if (optionKey !== 'bus' &&
                optionKey !== 'quietAfterMs' &&
                optionKey !== 'checkIntervalMs' &&
                optionKey !== 'isConnected' &&
                optionKey !== 'isHealthy' &&
                optionKey !== 'now') {
                // HB-1018 addendum 122: the 64-unit cap drops a dangling
                // surrogate half instead of manufacturing U+FFFD.
                throw new errors_js_1.KernelError('service/invalid-request', `SessionWatchdogService options carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(optionKey, 64)}"`, {
                    key: (0, safe_render_js_1.sliceWellFormed)(optionKey, 64)
                });
            }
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
        // fix2324: a bus or emit function carrying a definitive
        // failure field is a bus stated failed.
        if (!isLiveFunction(emit) || hasDefinitiveFields(bus) || hasDefinitiveFields(emit)) {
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
        if (isConnected !== undefined && (!isLiveFunction(isConnected) || hasDefinitiveFields(isConnected))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService isConnected must be a function when supplied', {
                received: typeof isConnected
            });
        }
        if (isHealthy !== undefined && (!isLiveFunction(isHealthy) || hasDefinitiveFields(isHealthy))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService isHealthy must be a function when supplied', {
                received: typeof isHealthy
            });
        }
        if (now !== undefined && (!isLiveFunction(now) || hasDefinitiveFields(now))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'SessionWatchdogService now must be a function when supplied', {
                received: typeof now
            });
        }
        // fix1813 (HB-775 addendum 13): method probes/clock run with
        // the host options as `this` — unbound, they threw or counted
        // on the watchdog and every check degraded to 'unknown'.
        this.isConnected = isLiveFunction(isConnected) ? () => isConnected.call(options) : () => true;
        this.isHealthy = isLiveFunction(isHealthy) ? () => isHealthy.call(options) : () => true;
        this.nowFn = isLiveFunction(now) ? () => now.call(options) : Date.now;
        // The episode clock starts at construction: a session that has
        // never carried traffic is quiet from the moment the watchdog
        // begins watching it, not from some earlier epoch. A
        // sibling watchdog over the same bus joins the
        // episode already running (HB-795 add. 24).
        this.episodeBus = bus;
        this.shared = sharedEpisodeFor(bus, () => {
            const stamp = this.safeNow();
            return { lastInboundAt: stamp, firedForEpisode: false, disconnectedObserved: false, owners: 0, clockHighWater: stamp, rollbackFloor: undefined, episodeOffsetMs: 0, lastRawReading: undefined, lastMonoReading: undefined };
        });
        // HB-795 addendum 55: join the episode as a counted
        // owner (see SharedWatchdogEpisode.owners).
        this.shared.owners += 1;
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
        // HB-795 addendum 55: the owner count falls exactly
        // once — a repeated dispose must not retire an
        // episode a live sibling still owns.
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.timer !== undefined) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        this.shared.owners -= 1;
        if (this.shared.owners <= 0) {
            retireSharedEpisode(this.episodeBus, this.shared);
        }
    }
    /** Record inbound activity: re-arms the episode and closes a fired one with one 'recovered' report. */
    markInbound() {
        if (this.disposed) {
            return;
        }
        this.shared.lastInboundAt = this.effectiveNow();
        // HB-795 addendum 61: inbound traffic is itself proof
        // of connection — any disconnect observation is spent.
        this.shared.disconnectedObserved = false;
        if (this.shared.firedForEpisode) {
            // HB-698 addendum 29: close the episode BEFORE the
            // emit — a handler calling markInbound (or
            // checkNow) from inside the recovered report used
            // to re-enter with the episode still fired and
            // emit a second report for the same episode. A
            // throwing emit re-arms the episode so the next
            // markInbound retries the report (HB-676 add. 30).
            this.shared.firedForEpisode = false;
            this.emitRecovered();
        }
    }
    /**
     * Publish the 'recovered' report closing a fired
     * episode. The caller clears firedForEpisode first
     * (HB-698 addendum 29); a failed emit re-arms it so
     * the report is retried, never burned.
     */
    emitRecovered() {
        // HB-676 addendum 140: the emit sequence stamps
        // this report — an async rejection arriving after
        // a newer episode already fired (or a newer
        // recovered report already left) must not re-arm
        // over that newer state.
        this.recoveredEmitSeq += 1;
        const emitSeq = this.recoveredEmitSeq;
        try {
            // HB-676 addendum 79: settle the emit result —
            // a host bus whose emit is async (assignable
            // to void) and rejects orphaned that
            // rejection with no owner. A synchronous
            // throw still lands in the catch below.
            // HB-676 addendum 140: adoption also gives the
            // rejection a handler — settling alone left
            // the episode closed over a report that never
            // arrived, so it was never retried. A rejected
            // emit re-arms the episode exactly like the
            // synchronous throw, while this report is
            // still the latest word on the episode.
            void (0, thenable_js_1.adoptThenable)(this.emit('session.watchdog', { state: 'recovered' })).then((ack) => {
                // HB-676 addendum 182 (fix1891): a false/null
                // ack is the bus's definitive "not delivered"
                // verdict — the recovered report used to burn
                // permanently. It re-arms exactly like a
                // rejection; a void ack stays delivered.
                // fix2012 (HB-676 addendum 220): primitive/array acks re-arm like false/null.
                if (isRefusedAck(ack) && this.recoveredEmitSeq === emitSeq && !this.shared.firedForEpisode) {
                    this.shared.firedForEpisode = true;
                }
            }, () => {
                if (this.recoveredEmitSeq === emitSeq && !this.shared.firedForEpisode) {
                    this.shared.firedForEpisode = true;
                }
            });
        }
        catch {
            this.shared.firedForEpisode = true;
        }
    }
    /** One synchronous check; returns true exactly when it emitted a deaf report. */
    checkNow() {
        if (this.disposed) {
            return false;
        }
        const connectedVerdict = probeVerdictOf(this.isConnected);
        const healthyVerdict = probeVerdictOf(this.isHealthy);
        if (connectedVerdict === 'disconnected' || healthyVerdict === 'disconnected') {
            // HB-795 addendum 61: record the outage instead
            // of merely returning — the stamp keeps ageing
            // while offline, and without this observation
            // the first check after reconnect charged the
            // whole outage as quiet time and reported a
            // just-reconnected healthy session deaf.
            this.shared.disconnectedObserved = true;
            return false;
        }
        if (connectedVerdict === 'unknown' || healthyVerdict === 'unknown') {
            // HB-795 addendum 101 (fix1477): an unusable
            // probe suppresses this check without recording
            // a disconnect — the episode state (the quiet
            // stamp, the fired flag, any standing disconnect
            // observation) is left exactly as it was, so
            // the next usable check judges the session on
            // evidence, not on a manufactured reconnect.
            return false;
        }
        // HB-795 addendum 61: the disconnected→connected
        // transition re-anchors the episode at this check's
        // now. The session gets a full quiet window from the
        // reconnect; a deaf report can only fire for quiet
        // time actually spent connected. The fired flag
        // clears with the anchor — the reconnect opens a new
        // episode, exactly as the invalid-stamp restart
        // below does.
        if (this.shared.disconnectedObserved) {
            this.shared.disconnectedObserved = false;
            this.shared.lastInboundAt = this.effectiveNow();
            // HB-1004 addendum 328: clearing the fired flag
            // silently swallowed the episode's end — a deaf
            // episode closed by a reconnect never published
            // 'recovered', so the host that acted on the
            // deaf report was never told it ended (the
            // no-outage control published it from
            // markInbound). The reconnect closes a fired
            // episode with the same recovered report; a
            // failed emit re-arms the flag and the next
            // markInbound retries it.
            const wasFired = this.shared.firedForEpisode;
            this.shared.firedForEpisode = false;
            if (wasFired) {
                this.emitRecovered();
            }
        }
        // HB-795 addendum 57: a stamp a sibling wrote from a
        // different injected clock can sit years in this
        // reader's future (an epoch-ceiling clock is in-domain
        // for its own safeNow), and the raw subtraction then
        // kept quietForMs negative for years — deaf never
        // reported. A stamp outside the domain, or further
        // ahead of this reader's clock than one check cadence
        // of skew, is not this session's episode: restart the
        // episode at this reader's now. The comparison runs
        // on the monotonicized episode clock (HB-1004
        // addendum 329): a stamp at the high-water mark is
        // this episode's own, however far the wall clock
        // rolled back underneath it.
        const now = this.effectiveNow();
        if (!isValidEpisodeStamp(this.shared.lastInboundAt) || this.shared.lastInboundAt > now + this.checkIntervalMs) {
            this.shared.lastInboundAt = now;
            // HB-795 addendum 115: the restart cleared the
            // fired flag silently — a deaf episode this
            // restart replaces never published 'recovered',
            // so the host that acted on the deaf report was
            // never told it ended (the reconnect branch
            // above already closes its episode with the
            // report, HB-1004 addendum 328). The restarted
            // episode closes a fired predecessor the same
            // way; a failed emit re-arms the flag and the
            // next markInbound retries it.
            const wasFired = this.shared.firedForEpisode;
            this.shared.firedForEpisode = false;
            this.shared.clockHighWater = now;
            this.shared.rollbackFloor = undefined;
            // fix1340: the restarted episode re-derives
            // its offset from the reset pair above.
            this.shared.episodeOffsetMs = 0;
            this.shared.lastRawReading = undefined;
            this.shared.lastMonoReading = undefined;
            if (wasFired) {
                this.emitRecovered();
            }
        }
        const quietForMs = now - this.shared.lastInboundAt;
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
            // HB-676 addendum 140: an async rejection un-marks
            // it too, under the same stamp guard as the
            // synchronous catch — settling alone burned the
            // episode: the deaf report never arrived and was
            // never retried. Inbound traffic landing in the
            // meantime moved the stamp and closed the episode
            // with its own recovered report, so the stale
            // rejection changes nothing then.
            void (0, thenable_js_1.adoptThenable)(this.emit('session.watchdog', { state: 'deaf', detail: `no inbound traffic for ${quietForMs}ms` })).then((ack) => {
                // HB-676 addendum 182 (fix1891): a false/null
                // ack is the bus's definitive "not delivered"
                // verdict — the deaf episode used to burn with
                // no report reaching the host. It un-marks
                // exactly like a rejection, under the same
                // stamp guard; a void ack stays delivered.
                // fix2012 (HB-676 addendum 220): primitive/array acks un-mark like false/null.
                if (isRefusedAck(ack) && this.shared.lastInboundAt === episodeStamp) {
                    this.shared.firedForEpisode = false;
                }
            }, () => {
                if (this.shared.lastInboundAt === episodeStamp) {
                    this.shared.firedForEpisode = false;
                }
            });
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
        // HB-795 addendum 57: report the same validated stamp
        // checkNow judges — a raw future/NaN stamp reported a
        // negative or NaN quiet span to the host.
        const now = this.effectiveNow();
        const stamp = this.shared.lastInboundAt;
        const usable = isValidEpisodeStamp(stamp) && stamp <= now + this.checkIntervalMs;
        return {
            lastInboundAt: usable ? stamp : now,
            quietForMs: usable ? Math.max(0, now - stamp) : 0,
            running: this.timer !== undefined,
            firedForEpisode: this.shared.firedForEpisode
        };
    }
    /**
     * The episode clock (HB-1004 addendum 329): safeNow()
     * monotonicized against the episode's high-water
     * mark. A reading at or past the mark advances it and
     * ends any rollback; a reading below it is a rollback
     * — the clock freezes at the mark and advances with
     * the new domain's elapsed time (from the rollback's
     * lowest reading), so stamps never move backwards, a
     * forward correction credits only real elapsed time,
     * and a sustained rollback still measures real quiet
     * time instead of silencing the watchdog.
     */
    effectiveNow() {
        const raw = this.safeNow();
        const mono = performance.now();
        const shared = this.shared;
        if (shared.lastRawReading === undefined || shared.lastMonoReading === undefined) {
            // First read of this bookkeeping (construction,
            // an older build's episode, an episode restart):
            // derive the offset from the addendum-329 pair.
            const derived = raw >= shared.clockHighWater ? raw : shared.clockHighWater + (raw - (shared.rollbackFloor ?? raw));
            shared.episodeOffsetMs = derived - raw;
            shared.lastRawReading = raw;
            shared.lastMonoReading = mono;
            if (raw >= shared.clockHighWater) {
                shared.clockHighWater = raw;
                shared.rollbackFloor = undefined;
            }
            else if (shared.rollbackFloor === undefined || raw < shared.rollbackFloor) {
                shared.rollbackFloor = raw;
            }
            return derived;
        }
        const rawDelta = raw - shared.lastRawReading;
        const monoDelta = Math.max(0, mono - shared.lastMonoReading);
        const episodeBefore = shared.lastRawReading + shared.episodeOffsetMs;
        if (rawDelta < 0) {
            // A rollback (or a deeper one): the episode
            // clock stands still across the drop — the
            // offset absorbs the whole depth.
            shared.episodeOffsetMs = episodeBefore - raw;
            if (shared.rollbackFloor === undefined || raw < shared.rollbackFloor) {
                shared.rollbackFloor = raw;
            }
        }
        else {
            // fix1340 (HB-1004 addendum 341): a forward
            // correction landing below the high-water
            // mark was read as the rollback's whole
            // elapsed span — raw 99.999 against a mark
            // of 100.000 returned an episode time of
            // 159.999 and reported a healthy session
            // deaf. Elapsed time accrues through the
            // check cadence; a single step that restores
            // most of the remaining rollback gap while
            // real (monotonic) time barely moved is a
            // domain restoration, not accrual — it
            // credits only the monotonic span, the
            // addendum-329 promise kept at the landing
            // below the mark too. A step restoring only
            // part of the gap keeps its full credit:
            // sustained rollback time still measures.
            const remainingGap = shared.clockHighWater - shared.lastRawReading;
            const isCorrection = shared.episodeOffsetMs > 0 &&
                remainingGap > this.checkIntervalMs &&
                rawDelta > monoDelta + this.checkIntervalMs &&
                rawDelta * 2 >= remainingGap;
            const credit = isCorrection ? Math.min(rawDelta, monoDelta) : rawDelta;
            shared.episodeOffsetMs = episodeBefore + credit - raw;
            if (raw >= shared.clockHighWater) {
                shared.clockHighWater = raw;
                if (shared.episodeOffsetMs <= 0) {
                    shared.rollbackFloor = undefined;
                }
            }
        }
        shared.lastRawReading = raw;
        shared.lastMonoReading = mono;
        return raw + shared.episodeOffsetMs;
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