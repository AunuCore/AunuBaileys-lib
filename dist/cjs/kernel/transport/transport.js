"use strict";
// L0 transport contract.
//
// A Transport moves raw byte messages between this process and the server.
// It knows nothing about framing or encryption: message boundaries are the
// WebSocket message boundaries, and everything above (length prefixes,
// Noise) belongs to the session layer. Implementations must be replaceable
// without touching the layers above.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReconnectTimer = exports.backoffDelay = void 0;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
const sanitizePositiveMs = (value, fallback) => {
    // Clamped to the 32-bit timer range (HB-547): an unclamped base or
    // cap above MAX_TIMER_MS overflows Node's setTimeout to ~1ms, so a
    // huge configured backoff would fire almost immediately instead of
    // waiting — the same overflow HB-542 clamped in the socket layer.
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(value, MAX_TIMER_MS) : fallback;
};
const backoffDelay = (attempt, options = {}) => {
    // Options come from host config, so every field is sanitized at this
    // boundary: a NaN/negative/zero base, a sub-1 factor, or a NaN cap must
    // degrade to the defaults, never to a NaN or negative timer delay. A
    // null options object from a JS host degrades to the defaults too —
    // the `= {}` default only covers undefined, and dereferencing null
    // would leak a raw TypeError out of a public function (HB-782).
    const opts = options && typeof options === 'object' ? options : {};
    const base = sanitizePositiveMs(opts.baseMs, 1000);
    const factor = opts.factor !== undefined && Number.isFinite(opts.factor) && opts.factor >= 1 ? opts.factor : 2;
    const cap = sanitizePositiveMs(opts.maxMs, 60_000);
    if (!Number.isFinite(attempt) || attempt < 0) {
        return base;
    }
    const raw = base * factor ** Math.floor(attempt);
    if (!Number.isFinite(raw)) {
        return cap;
    }
    return Math.min(cap, Math.round(raw));
};
exports.backoffDelay = backoffDelay;
/**
 * Owns the single reconnect timer for a transport. `stop()` clears the
 * pending timer and disarms the timer: after `stop()` the callback can
 * never fire and `schedule()` is a no-op until `reset()` re-arms it.
 * `reset()` also zeroes the attempt count; it does not cancel a timer
 * that is already pending.
 */
class ReconnectTimer {
    options;
    callback;
    timer;
    attempt = 0;
    stopped = false;
    constructor(options, callback) {
        this.options = options;
        this.callback = callback;
    }
    get attempts() {
        return this.attempt;
    }
    get pending() {
        return this.timer !== undefined;
    }
    /** Schedule the next attempt; returns the delay used, or 0 when stopped. No-op if already pending. */
    schedule() {
        if (this.stopped) {
            return 0;
        }
        if (this.timer !== undefined) {
            return (0, exports.backoffDelay)(this.attempt, this.options);
        }
        const delay = (0, exports.backoffDelay)(this.attempt, this.options);
        this.attempt += 1;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            try {
                this.callback();
            }
            catch {
                // A throwing callback must not take the process down as an
                // uncaught exception; the owner surfaces failures through
                // its own error channel.
            }
        }, delay);
        return delay;
    }
    reset() {
        this.attempt = 0;
        this.stopped = false;
    }
    /**
     * Re-arm after `stop()` without touching the attempt count
     * (HB-930): a fresh connect attempt that starts after an
     * exhaustion stop — a manual connect once the pairing window
     * has shifted, or a transport connect after close() — must be
     * able to schedule retries again; the sticky stop otherwise
     * left the owner stranded in `recovering` with a 'reconnecting'
     * event announced and no timer ever firing.
     */
    rearm() {
        this.stopped = false;
    }
    stop() {
        this.stopped = true;
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }
}
exports.ReconnectTimer = ReconnectTimer;
//# sourceMappingURL=transport.js.map