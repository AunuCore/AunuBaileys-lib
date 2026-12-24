"use strict";
// Bounded collections (Bagian A): every long-lived collection in the
// kernel is capped and evicts deliberately — unbounded growth is a defect
// class here, not an accident waiting to happen.
Object.defineProperty(exports, "__esModule", { value: true });
exports.BoundedMap = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
// HB-982 addendum 112: a rejected option echoed into an error
// message or context is capped at 512 characters — a
// 100.000-character rejected cap rode whole into the message
// (and every log line printing it). A numeric rejection keeps
// its number in the context; anything else rides as the
// capped echo.
const echoRejectedValue = (value) => (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512);
const contextRejectedValue = (value) => (typeof value === 'number' ? value : echoRejectedValue(value));
// fix2246 (HB-974 addendum 89): a definitive record —
// { acknowledged: false } or a non-empty error field —
// riding on a lawful clock/hook function is that
// function's own refusal, never a callable to bind. Empty
// error spellings stay lawful; a throwing definitive-field
// getter reads as the refusal (fail-closed).
const isDefinitiveRefusalFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        let errorIsEmptyArray = false;
        try {
            errorIsEmptyArray = Array.isArray(error) && error.length === 0;
        }
        catch {
            errorIsEmptyArray = false;
        }
        return error !== undefined && error !== null && error !== '' && error !== false && error !== 0 && !errorIsEmptyArray;
    }
    catch {
        return true;
    }
};
/** HB-974 addendum 13: written ceiling on a BoundedMap cap. */
const MAX_BOUNDED_ENTRIES = 1_000_000;
/** HB-974 addenda 7 + 13: written ceiling on a BoundedMap TTL (one year of milliseconds). */
const MAX_BOUNDED_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/**
 * A Map with a hard size cap, LRU eviction, and optional TTL. Iteration
 * order is insertion order refreshed on access (standard Map semantics
 * plus delete+set on get).
 */
// HB-974 addendum 40: the epoch-ms domain the media clocks share.
const MAX_EPOCH_MS = 4_102_444_800_000;
class BoundedMap {
    entries = new Map();
    now;
    maxEntries;
    ttlMs;
    onEvict;
    notifyingEvictions = false;
    // HB-759 addendum 2: sticky suppression, the auth-state
    // adapter pattern. The during-delivery flag alone cannot
    // stop a hook that defers its rescue write (microtask /
    // async): the write lands after delivery returns and the
    // flag has cleared, so each rescue eviction was notified
    // again and the ping-pong ran without bound. Suppression
    // therefore holds after a delivered batch until a later
    // set fits within the cap, or a set that is not a rescue
    // hop arrives.
    // HB-759 addendum 3: a rescue hop is identified by the
    // VALUE written back, not by key membership alone. Key
    // membership misclassified genuine reuse of a freed key —
    // the pending-query table frees an evicted id precisely so
    // the host may re-issue it — as a rescue, and the victim
    // that reuse displaced was never notified: its query hung
    // to its own timeout with its id still blocked as a
    // duplicate. A rescue writes back the very value that was
    // evicted; a fresh entry under the same key carries a
    // different value and is a new event the hook must hear.
    evictionNoticeSuppressed = false;
    lastNotifiedEvicted = new Map();
    // HB-759 addendum 7: value identity proves a rescue
    // only for object values — a primitive (true, a
    // counter) is equal across entries, so a genuine reuse
    // of an evicted key carrying the same primitive was
    // misjudged a rescue hop and its victim was never
    // notified. A primitive write-back therefore counts
    // as a rescue only inside the delivery's rescue
    // window: the microtask turn the hook's deferred
    // rescue lands in (opened by a microtask queued
    // before the hook runs, closed by the next). A
    // primitive set outside the window is a fresh event;
    // its victims are still chain-filtered (below) so a
    // timer-deferred rescue cannot ping-pong either.
    rescueWindowGeneration = 0;
    rescueWindowOpen = false;
    // (Key, value) pairs already notified in the current
    // suppression chain. A rescue-shaped primitive set
    // (batch match outside the window) notifies its
    // victims except pairs the chain already delivered —
    // the hook had its chance to rescue those, and
    // re-notifying them would restart the ping-pong the
    // suppression exists to break.
    chainNotifiedPairs = new Map();
    // HB-759 addendum 6: bumped whenever the suppression state
    // is reset (a fitting set, a non-rescue set, a clear).
    // notifyEvictions captures it before delivery and only
    // arms suppression in its finally when it is unchanged —
    // a reset issued by the hook mid-delivery (clear+refill
    // above all) must not be overwritten by the stale batch
    // the delivery was carrying.
    suppressionGeneration = 0;
    // HB-982 addendum 127: the earliest expiry among live
    // entries (a lower bound — deletions never raise it, so
    // it can only be stale-low). pruneExpired consults it
    // with one clock read and skips the full scan while
    // nothing can have expired; the scan recomputes it.
    earliestExpiry;
    constructor(options) {
        // HB-1004 addendum 212: Array.isArray itself throws on
        // a revoked proxy — an unprobeable options value takes
        // the same structured refusal as a non-object one.
        let optionsIsArray = false;
        try {
            optionsIsArray = Array.isArray(options);
        }
        catch {
            optionsIsArray = true;
        }
        if (!options || typeof options !== 'object' || optionsIsArray) {
            throw new errors_js_1.ConfigError('invalid-options', 'BoundedMap requires an options object', {
                received: options === null ? 'null' : typeof options
            });
        }
        // HB-729 addendum 19: an unknown option key is a typo
        // that silently dropped the bound it named — a
        // `maxEntrie: 2` cap or a `ttlMS` TTL fell back to the
        // defaults while the host believed the collection was
        // bounded as configured. Refuse keys outside the
        // written set, like every other options surface.
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-options', 'BoundedMap options could not be read');
        }
        for (const optionKey of optionKeys) {
            if (optionKey !== 'maxEntries' && optionKey !== 'ttlMs' && optionKey !== 'now' && optionKey !== 'onEvict') {
                throw new errors_js_1.ConfigError('invalid-options', `BoundedMap options carry an unknown key "${echoRejectedValue(optionKey)}"`, {
                    key: echoRejectedValue(optionKey)
                });
            }
        }
        // HB-1004 add. 12: read each option exactly once into a local,
        // then validate and store that local. Reading a field again
        // for the assignment let a getter that changed between reads
        // smuggle an unvalidated cap (NaN) past the constructor, so
        // eviction never ran and the collection grew without bound.
        // HB-1004 addenda 125/131: the option reads are guarded —
        // a throwing getter escaped raw instead of the structured
        // config verdicts below.
        let maxEntries;
        let ttlMs;
        let now;
        let onEvict;
        try {
            maxEntries = options.maxEntries;
            ttlMs = options.ttlMs;
            now = options.now;
            onEvict = options.onEvict;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-options', 'BoundedMap options could not be read');
        }
        // HB-974 addendum 13: the cap itself is capped — a
        // MAX_SAFE_INTEGER maxEntries is an unbounded
        // collection wearing a bound's clothes (invariant A),
        // so the written ceiling is one million entries, far
        // above every in-tree collection.
        if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_BOUNDED_ENTRIES) {
            throw new errors_js_1.ConfigError('invalid-max-entries', `BoundedMap maxEntries must be a positive integer up to ${MAX_BOUNDED_ENTRIES}, got ${echoRejectedValue(maxEntries)}`, { maxEntries: contextRejectedValue(maxEntries) });
        }
        // A NaN TTL would make entries immortal (now >= NaN is always
        // false), a negative one instantly dead, and Infinity immortal;
        // all are config mistakes, not policies, so reject them here.
        // HB-974 addenda 7 + 13: a fractional TTL and a TTL so
        // large that now + ttlMs overflows to Infinity are the
        // same immortal entry through arithmetic — the TTL is
        // a safe integer within one year of milliseconds.
        if (ttlMs !== undefined &&
            (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > MAX_BOUNDED_TTL_MS)) {
            throw new errors_js_1.ConfigError('invalid-ttl', `BoundedMap ttlMs must be a non-negative integer up to ${MAX_BOUNDED_TTL_MS}, got ${echoRejectedValue(ttlMs)}`, {
                ttlMs: contextRejectedValue(ttlMs)
            });
        }
        // HB-1004 addendum 215: the function verdicts probe
        // liveness beside typeof — a revoked callable Proxy
        // answers 'function' yet throws on every call, so the
        // clock/hook it named was dead on arrival: eviction
        // notices vanished into it silently. A callable that
        // cannot answer its own prototype takes the same
        // structured refusal as a non-function; a live Proxy
        // wrapping a function passes.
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
        // fix2246 (HB-974 addendum 89): a definitive field on
        // the clock/hook function refuses like a non-function,
        // judged on the read function before the bind below
        // would strip the field.
        if (now !== undefined && (!isLiveFunction(now) || isDefinitiveRefusalFunction(now))) {
            throw new errors_js_1.ConfigError('invalid-clock', 'BoundedMap now must be a function returning milliseconds', {
                received: typeof now
            });
        }
        if (onEvict !== undefined && (!isLiveFunction(onEvict) || isDefinitiveRefusalFunction(onEvict))) {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'BoundedMap onEvict must be a function', {
                received: typeof onEvict
            });
        }
        // Snapshot the validated values: retaining the caller's options
        // object would let later mutation silently change the cap or TTL.
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
        // fix1348 (HB-974 addendum 77): TTL is a pure in-memory
        // duration, so the default clock is monotonic — a wall
        // clock jump must not stretch or kill a live entry. An
        // injected clock is still honoured as the host's own
        // time source.
        // HB-775 addendum 5 (fix1798): the callbacks are
        // bound to the options object they were read from.
        // Stored bare, this.now()/this.onEvict() ran them
        // with the map as this — a method-style options
        // object (its state can only live dynamically on
        // the closed key set) accumulated its clock/hook
        // state on the map, where the host could never
        // read it, and a shared options object never saw
        // it move. Binding keeps the snapshot of the
        // validated functions; only their owner is pinned.
        try {
            this.now = now === undefined ? () => performance.now() : now.bind(options);
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-clock', 'BoundedMap now could not be bound to its options');
        }
        try {
            this.onEvict = onEvict === undefined ? undefined : onEvict.bind(options);
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'BoundedMap onEvict could not be bound to its options');
        }
    }
    get size() {
        this.pruneExpired();
        return this.entries.size;
    }
    get(key) {
        const entry = this.entries.get(key);
        if (!entry) {
            return undefined;
        }
        if (this.isExpired(entry)) {
            // HB-974 addendum 78: the expiry judgement reads
            // the injected clock, which may reentrantly
            // replace or remove this key — only drop the
            // entry that was actually judged.
            if (this.entries.get(key) === entry) {
                this.entries.delete(key);
            }
            return undefined;
        }
        // HB-974 addendum 78: the clock read above may have
        // reentrantly deleted or replaced this key. Refresh
        // only the entry still installed; a replacement is
        // answered from its own state, never overwritten by
        // the stale snapshot, and a deletion stays deleted.
        const current = this.entries.get(key);
        if (current === undefined) {
            return undefined;
        }
        if (current !== entry) {
            if (this.isExpired(current)) {
                if (this.entries.get(key) === current) {
                    this.entries.delete(key);
                }
                return undefined;
            }
            if (this.entries.get(key) === current) {
                this.entries.delete(key);
                this.entries.set(key, current);
            }
            return current.value;
        }
        // refresh recency
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.value;
    }
    set(key, value) {
        // Expired entries are dead weight: drop them before eviction so
        // the LRU victim is always a live entry, never a live entry
        // evicted while an expired one kept its slot.
        this.pruneExpired();
        const entry = { value };
        if (this.ttlMs !== undefined) {
            const now = this.readNow();
            // Fail closed on a broken clock: an entry written against a
            // non-finite reading is already expired, never immortal.
            // HB-974 addendum 7: a finite reading near the float
            // ceiling plus the TTL overflows to Infinity, which
            // is the same immortal entry — a non-finite expiry
            // is already expired too.
            const expiresAt = now === undefined ? 0 : now + this.ttlMs;
            // HB-974 addendum 50: an expiry past the epoch
            // ceiling is the immortal entry addendum 40
            // refuses through arithmetic — stamped at the
            // ceiling with a TTL, the entry outlived its
            // TTL once the clock recovered below the
            // ceiling (now < expiry again). An expiry
            // above the ceiling, and any stamp taken AT
            // the ceiling, is already expired.
            entry.expiresAt =
                Number.isFinite(expiresAt) && expiresAt <= MAX_EPOCH_MS && now !== undefined && now < MAX_EPOCH_MS ? expiresAt : 0;
            if (this.earliestExpiry === undefined || entry.expiresAt < this.earliestExpiry) {
                this.earliestExpiry = entry.expiresAt;
            }
        }
        this.entries.delete(key);
        this.entries.set(key, entry);
        // HB-974 addendum 56: an entry stamped already
        // expired (the ceiling stamp of addendum 50, a
        // broken clock, a zero TTL) is dead on arrival —
        // prune again so it consumes no capacity slot.
        // Without this the insert pushed the map over its
        // cap and the eviction loop below chose a live
        // LRU victim (and notified it as a capacity
        // eviction) for a slot the dead entry never held.
        this.pruneExpired();
        // Collect the victims first and notify only after the loop
        // (HB-759): calling the hook from inside the loop let a hook
        // that writes back into this map re-enter the loop recursively,
        // cascading evictions until the stack gave out — and the entry
        // this set() inserted could itself be evicted by the cascade.
        const evicted = [];
        while (this.entries.size > this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            const oldest = this.entries.get(oldestKey);
            this.entries.delete(oldestKey);
            if (oldest) {
                evicted.push({ key: oldestKey, value: oldest.value });
            }
        }
        let chainFilter = false;
        if (evicted.length === 0) {
            // A set that fits breaks any rescue chain.
            this.evictionNoticeSuppressed = false;
            this.lastNotifiedEvicted.clear();
            this.chainNotifiedPairs.clear();
            this.suppressionGeneration += 1;
        }
        else if (this.evictionNoticeSuppressed && !this.isRescueHop(key, value)) {
            // Not a rescue hop: a rescue writes back the very
            // value just evicted (HB-759 addendum 3), so any
            // other set — a fresh key, or a freed key reused
            // with a fresh value — is a fresh event the hook
            // must hear.
            this.evictionNoticeSuppressed = false;
            this.suppressionGeneration += 1;
            // HB-759 addendum 7: a primitive write-back
            // outside the rescue window is fresh, but it is
            // rescue-shaped — its victims take the chain
            // filter so a deferred rescue chain terminates
            // instead of ping-ponging.
            chainFilter = this.isPrimitiveRescueShape(key, value);
        }
        this.notifyEvictions(evicted, chainFilter);
    }
    /**
     * Deliver capacity-eviction notifications for one completed
     * eviction loop. While delivery is in progress, evictions caused
     * by re-entrant writes from the hook are applied but not notified
     * (HB-759) — otherwise a rescue/pin hook that writes an evicted
     * entry back would ping-pong evictions without bound.
     */
    notifyEvictions(evicted, chainFilter = false) {
        if (!this.onEvict || evicted.length === 0 || this.notifyingEvictions || this.evictionNoticeSuppressed) {
            return;
        }
        // HB-759 addendum 7: a rescue-shaped primitive set
        // notifies its victims except pairs this chain
        // already delivered — re-notifying those would
        // restart the ping-pong. When every victim is
        // filtered the chain ends here: suppression arms
        // over the filtered batch and the hook is not
        // called again.
        const deliverable = chainFilter
            ? evicted.filter((entry) => !(this.chainNotifiedPairs.has(entry.key) && Object.is(this.chainNotifiedPairs.get(entry.key), entry.value)))
            : evicted;
        if (deliverable.length === 0) {
            this.evictionNoticeSuppressed = true;
            this.lastNotifiedEvicted = new Map(evicted.map((entry) => [entry.key, entry.value]));
            return;
        }
        this.notifyingEvictions = true;
        const generationAtDelivery = this.suppressionGeneration;
        // HB-759 addendum 7: open the primitive rescue
        // window for the microtask turn the hook's deferred
        // rescue lands in. The opening microtask is queued
        // before the hook runs, so it precedes any rescue
        // the hook queues; the closing microtask follows
        // it. A synchronous owner set after this delivery
        // still sees the window closed.
        const windowGeneration = ++this.rescueWindowGeneration;
        queueMicrotask(() => {
            if (windowGeneration !== this.rescueWindowGeneration) {
                return;
            }
            this.rescueWindowOpen = true;
            queueMicrotask(() => {
                if (windowGeneration === this.rescueWindowGeneration) {
                    this.rescueWindowOpen = false;
                }
            });
        });
        try {
            for (const entry of deliverable) {
                try {
                    // HB-676 add. 22: an async hook is type-legal
                    // (its promise is assignable to void); ignoring
                    // the return left a rejection unhandled. Swallow
                    // a thenable's rejection like the sync throw.
                    const returned = this.onEvict(entry.key, entry.value);
                    // HB-676 addendum 39: assimilate through
                    // Promise.resolve — a thenable without catch, or a
                    // catch returning a rejected promise, escaped the
                    // isolation as an unhandled rejection.
                    // HB-676 addendum 72: settleThenable also
                    // settles whatever the hook's then() returns,
                    // which Promise.resolve assimilation discarded.
                    (0, thenable_js_1.settleThenable)(returned);
                }
                catch {
                    // Eviction already happened; a failing hook must not
                    // break insertion or leave the map over its cap.
                }
            }
        }
        finally {
            this.notifyingEvictions = false;
            // HB-759 addendum 6: arm suppression only when the
            // hook left the suppression state untouched during
            // delivery. A clear+refill (or any fitting set) in
            // the hook already reset it; overwriting that reset
            // with this pre-reset batch read a later genuine
            // reuse of a batch key as a rescue hop and its
            // victim was never notified.
            if (this.suppressionGeneration === generationAtDelivery) {
                this.evictionNoticeSuppressed = true;
                this.lastNotifiedEvicted = new Map(deliverable.map((entry) => [entry.key, entry.value]));
                // HB-759 addendum 7: record the delivered
                // pairs in the chain memory — a fresh
                // (non-shaped) delivery starts a new chain,
                // a rescue-shaped one extends it.
                if (!chainFilter) {
                    this.chainNotifiedPairs.clear();
                }
                for (const entry of deliverable) {
                    this.chainNotifiedPairs.set(entry.key, entry.value);
                }
            }
        }
    }
    /**
     * HB-759 addendum 3: whether a set landing while suppression
     * holds is the hook rescuing an entry it was just told about.
     * A rescue writes back the identical value that was evicted;
     * a set carrying any other value under a freed key is genuine
     * reuse by the map's owner, and the victim it displaces must
     * be notified like any other eviction. Sets made during
     * delivery itself never reach this check — the
     * notifyingEvictions guard in notifyEvictions already owns
     * those.
     */
    isRescueHop(key, value) {
        if (!this.lastNotifiedEvicted.has(key) || !Object.is(this.lastNotifiedEvicted.get(key), value)) {
            return false;
        }
        // HB-759 addendum 7: identity proves a rescue only
        // for object values. A primitive write-back counts
        // only inside the delivery's rescue window; outside
        // it the set is genuine reuse and its victim must
        // be notified.
        return this.isIdentityValue(value) || this.rescueWindowOpen;
    }
    /** Whether a value carries identity a write-back can prove (HB-759 addendum 7): objects and functions do; primitives and null do not. */
    isIdentityValue(value) {
        return (typeof value === 'object' && value !== null) || typeof value === 'function';
    }
    /** A primitive set matching the notified batch outside the rescue window: fresh, but rescue-shaped (HB-759 addendum 7). */
    isPrimitiveRescueShape(key, value) {
        return (!this.isIdentityValue(value) &&
            this.lastNotifiedEvicted.has(key) &&
            Object.is(this.lastNotifiedEvicted.get(key), value));
    }
    has(key) {
        // Existence is a property of the entry, not of its value: a key
        // explicitly set to undefined is still present.
        const entry = this.entries.get(key);
        if (!entry) {
            return false;
        }
        if (this.isExpired(entry)) {
            // HB-974 addendum 78: see get() — drop only the
            // entry that was judged, never a replacement the
            // clock installed during the judgement.
            if (this.entries.get(key) === entry) {
                this.entries.delete(key);
            }
            return false;
        }
        // HB-974 addendum 78: answer from the entry still
        // installed after the clock read (see get()).
        const current = this.entries.get(key);
        if (current === undefined) {
            return false;
        }
        if (current !== entry) {
            if (this.isExpired(current)) {
                if (this.entries.get(key) === current) {
                    this.entries.delete(key);
                }
                return false;
            }
            if (this.entries.get(key) === current) {
                this.entries.delete(key);
                this.entries.set(key, current);
            }
            return true;
        }
        // refresh recency, matching get()
        this.entries.delete(key);
        this.entries.set(key, entry);
        return true;
    }
    delete(key) {
        const entry = this.entries.get(key);
        if (!entry) {
            return false;
        }
        // HB-1004 addendum 117: judge expiry BEFORE removing —
        // isExpired reads the injected clock, and a clock failure
        // (config/invalid-clock) used to surface only after the
        // entry was already gone, so a failed delete still
        // destroyed the value while get()/has() left it intact.
        const expired = this.isExpired(entry);
        // HB-974 addendum 81: the expiry judgement reads the
        // injected clock, which may reentrantly replace this
        // key — deleting unconditionally destroyed the fresh
        // replacement while answering for the stale entry.
        // Remove only the entry that was judged; a
        // replacement installed during the judgement is a
        // later write and survives.
        if (this.entries.get(key) === entry) {
            this.entries.delete(key);
        }
        // An expired entry was already logically absent.
        return !expired;
    }
    clear() {
        this.entries.clear();
        this.earliestExpiry = undefined;
        // HB-759 addendum 6: the suppression state describes
        // entries this clear just dropped — a stale batch
        // surviving it misclassifies the next genuine reuse
        // of a batch key as a rescue hop.
        this.evictionNoticeSuppressed = false;
        this.lastNotifiedEvicted.clear();
        this.chainNotifiedPairs.clear();
        this.suppressionGeneration += 1;
    }
    /**
     * Sanitized clock read: the raw output of the injected clock is
     * untrusted config data, so a non-finite reading is reported as
     * undefined instead of flowing into TTL arithmetic, where NaN
     * comparisons would silently make entries immortal.
     */
    readNow() {
        // HB-676 add. 17: the constructor can only typeof-check
        // the clock — one that THROWS when called used to escape
        // set/get/has/size as a raw host error whenever a TTL was
        // active. Surface it as the structured clock error the
        // constructor already uses for a non-function clock.
        let raw;
        try {
            raw = this.now();
        }
        catch (error) {
            throw new errors_js_1.ConfigError('invalid-clock', 'BoundedMap now threw when called', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-974 addendum 40: a finite reading outside the
        // epoch-ms domain computed an expiry no recovered
        // wall clock could reach — report it unreadable like
        // a non-finite reading, so entries expire instead of
        // pinning.
        return Number.isFinite(raw) && raw >= 0 && raw <= MAX_EPOCH_MS ? raw : undefined;
    }
    isExpired(entry) {
        if (entry.expiresAt === undefined) {
            return false;
        }
        const now = this.readNow();
        // A non-finite clock reading can never prove an entry is fresh.
        return now === undefined || now >= entry.expiresAt;
    }
    pruneExpired() {
        if (this.ttlMs === undefined) {
            return;
        }
        // HB-982 addendum 127: the prune is amortized — one
        // clock read against the earliest live expiry
        // settles the common case (nothing expired) in O(1).
        // The full scan ran per set/size with a clock read
        // per entry, so filling n TTL entries cost O(n²)
        // work and n² clock reads. earliestExpiry is a
        // lower bound (set only lowers it; deletions leave
        // it stale-low), so `now < earliestExpiry` proves
        // no entry has expired, backward clock included.
        // The scan itself reads the clock once and
        // recomputes the bound from the survivors.
        const now = this.readNow();
        if (now !== undefined && this.earliestExpiry !== undefined && now < this.earliestExpiry) {
            return;
        }
        let earliest;
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt === undefined) {
                continue;
            }
            if (now === undefined || now >= entry.expiresAt) {
                this.entries.delete(key);
            }
            else if (earliest === undefined || entry.expiresAt < earliest) {
                earliest = entry.expiresAt;
            }
        }
        this.earliestExpiry = earliest;
    }
}
exports.BoundedMap = BoundedMap;
//# sourceMappingURL=bounded-map.js.map