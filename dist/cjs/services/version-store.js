"use strict";
// WhatsApp Web version memory (D-1487-J) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry J, written before this
// code; sourced from the recorded surface description):
// - createVersionStore({ file, fetchLatest }) remembers the newest
//   known web version on disk;
// - a restart, or a failed version fetch, never falls back to an
//   older revision than the newest one remembered.
//
// NOT recorded, and therefore NOT invented here: the endpoint or
// response shape of the latest-version fetch. Fetching runs through
// a caller-injected `fetchLatest` port returning a version array.
// Storage likewise has a port; the file-backed default writes the
// recorded JSON shape atomically (temp file + rename).
//
// Versions are arrays of 1..8 non-negative safe integers, sanitised
// at every boundary (file contents, port answers, arguments).
// Comparison is lexicographic per component; missing components
// count as 0. A corrupt stored file reads as "nothing stored",
// never as a crash; a malformed port answer is a structured error.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createVersionStore = exports.newerVersion = exports.compareVersions = exports.VERSION_PORT_TIMEOUT_MS = void 0;
const node_crypto_1 = require("node:crypto");
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// HB-1004 addenda 134/141: read one host-supplied option, converting
// a throwing getter into the structured invalid-options refusal.
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        return fail('version-invalid-options', 'version store options could not be read (an accessor threw)');
    }
};
const MAX_VERSION_COMPONENTS = 8;
/** Default bound on one VersionStore port call (HB-1000 addendum 3): mirrors the version fetch's own 10 s budget. */
exports.VERSION_PORT_TIMEOUT_MS = 10_000;
const MAX_PORT_TIMER_MS = 2_147_483_647;
const sanitizePortTimeoutMs = (value) => {
    if (value === undefined) {
        return exports.VERSION_PORT_TIMEOUT_MS;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        fail('version-invalid-options', 'portTimeoutMs must be a positive finite number of milliseconds when present');
    }
    return Math.min(Math.max(1, Math.round(value)), MAX_PORT_TIMER_MS);
};
const sanitizeVersion = (value, what) => {
    // HB-1004 addendum 153: the shape reads are guarded —
    // a throwing length getter or a Proxy iterator
    // throwing mid-walk escaped raw instead of the
    // version-invalid verdict.
    let shapeLength = -1;
    try {
        shapeLength = Array.isArray(value) ? value.length : -1;
    }
    catch {
        fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what });
    }
    if (!Array.isArray(value) || shapeLength === 0 || shapeLength > MAX_VERSION_COMPONENTS) {
        fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what });
    }
    const out = [];
    try {
        for (const part of value) {
            // HB-1004 addendum 95: cap during iteration — a Proxy
            // answering a small length with a long iterator passed
            // the length check and materialised whole.
            if (out.length >= MAX_VERSION_COMPONENTS) {
                fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what });
            }
            // HB-1012 addendum 3: components are capped at uint32,
            // the handshake payload's own bound — a larger component
            // persisted here won the monotonic memory forever while
            // every payload built from it was refused.
            if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0 || part > 0xffffffff) {
                fail('version-invalid', `${what} components must be integers in [0, 4294967295]`, { what });
            }
            out.push(part);
        }
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        fail('version-invalid', `${what} could not be read (an accessor threw)`, { what });
    }
    return out;
};
const trySanitizeVersion = (value) => {
    try {
        return sanitizeVersion(value, 'version');
    }
    catch {
        return undefined;
    }
};
/** Lexicographic per-component comparison; missing components count as 0. Returns a negative, zero, or positive number. */
const compareVersions = (a, b) => {
    const left = sanitizeVersion(a, 'left version');
    const right = sanitizeVersion(b, 'right version');
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
        const diff = (left[index] ?? 0) - (right[index] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
};
exports.compareVersions = compareVersions;
/** The newer of two versions (the first wins ties). */
const newerVersion = (a, b) => {
    // HB-1004 add. 32: return the SANITIZED snapshot, never a spread
    // of the caller's array — a getter element that changed between
    // compareVersions' validation read and the spread used to smuggle
    // an unsanitized component (e.g. -9) into the winner.
    const left = sanitizeVersion(a, 'left version');
    const right = sanitizeVersion(b, 'right version');
    return (0, exports.compareVersions)(left, right) >= 0 ? left : right;
};
exports.newerVersion = newerVersion;
/** HB-982 addendum 51: largest stored version text read or parsed — a genuine record is a tiny JSON object; the file-backed read is size-checked before the whole file is pulled into memory, not only after. */
const MAX_STORED_VERSION_TEXT_LENGTH = 4096;
const fileStorage = (file) => ({
    read: async () => {
        try {
            // HB-982 addendum 51: only a regular file within the
            // stored-text cap is read — an oversize (or non-file)
            // memory file reads as "nothing stored" without
            // being pulled whole into memory first.
            const info = await (0, promises_1.stat)(file);
            if (!info.isFile() || info.size > MAX_STORED_VERSION_TEXT_LENGTH) {
                return undefined;
            }
            return await (0, promises_1.readFile)(file, 'utf8');
        }
        catch {
            return undefined;
        }
    },
    write: async (text) => {
        // Atomic publish: write a sibling temp file, then rename over
        // the target, so a crash mid-write never leaves a torn memory.
        // HB-1036: the temp name is unpredictable and opened with
        // 'wx' (O_EXCL) at 0o600 — the old pid-derived name let a
        // pre-planted symlink at that path redirect the write into
        // a victim file and then be renamed into place as the
        // version file itself. An existing path is never written
        // through; a collision retries under a fresh name.
        for (let attempt = 0; attempt < 8; attempt += 1) {
            const temp = `${file}.tmp-${process.pid}-${(0, node_crypto_1.randomBytes)(8).toString('hex')}`;
            let handle;
            try {
                handle = await (0, promises_1.open)(temp, 'wx', 0o600);
            }
            catch (error) {
                if (error.code === 'EEXIST') {
                    continue;
                }
                throw error;
            }
            try {
                await handle.writeFile(text, 'utf8');
                // HB-365 addendum (version-store facet):
                // tmp+rename is atomic against a process crash
                // but not against an OS crash or power loss —
                // without fsync the rename can land while the
                // payload never reached the disk, rolling the
                // remembered version back. Sync the temp
                // file's fd before the rename (a sync failure
                // fails the write), then sync the containing
                // directory best-effort after it so the rename
                // itself is durable, mirroring the single-file
                // auth store.
                await handle.sync();
                await handle.close();
                handle = undefined;
                await (0, promises_1.rename)(temp, file);
                try {
                    const dirHandle = await (0, promises_1.open)((0, node_path_1.dirname)(file), 'r');
                    try {
                        await dirHandle.sync();
                    }
                    finally {
                        await dirHandle.close();
                    }
                }
                catch {
                    // Directory handles / directory fsync are
                    // not supported on every platform; the file
                    // fsync above already ran.
                }
                return;
            }
            catch (error) {
                if (handle !== undefined) {
                    await handle.close().catch(() => { });
                }
                await (0, promises_1.unlink)(temp).catch(() => { });
                throw error;
            }
        }
        fail('version-write-failed', 'could not allocate a unique temp file for the version memory');
    }
});
const sharedChainByStorage = new WeakMap();
const sharedChainByFile = new Map();
const sharedChainForStorage = (storage) => {
    let shared = sharedChainByStorage.get(storage);
    if (shared === undefined) {
        shared = { chain: Promise.resolve(), flights: new Map(), inFlight: 0 };
        sharedChainByStorage.set(storage, shared);
    }
    return shared;
};
const sharedChainForFile = (file) => {
    let shared = sharedChainByFile.get(file);
    if (shared === undefined) {
        shared = { chain: Promise.resolve(), flights: new Map(), inFlight: 0 };
        sharedChainByFile.set(file, shared);
    }
    return shared;
};
const resolveStorage = (options) => {
    const storageOption = hostRead(() => options.storage);
    if (storageOption !== undefined) {
        // HB-802: an injected storage port is shape-validated at
        // construction, exactly like fetchLatest below — a null or
        // method-less port used to pass construction and throw a
        // raw TypeError on the first remembered()/resolve() call.
        const storage = storageOption;
        // HB-1004 addendum 46: read read/write exactly once,
        // validate the locals, and bind those locals. Validating
        // one read and snapshotting a second let a getter answer a
        // function for the HB-802 shape check and a non-function
        // for the snapshot, so remembered() swallowed the raw
        // TypeError as "nothing stored" and resolve() silently
        // lost the remembered floor.
        const read = hostRead(() => (storage && typeof storage === 'object' && !Array.isArray(storage) ? storage.read : undefined));
        const write = hostRead(() => (storage && typeof storage === 'object' && !Array.isArray(storage) ? storage.write : undefined));
        if (typeof read !== 'function' || typeof write !== 'function') {
            fail('version-invalid-options', 'storage must be a port with read/write functions when present');
        }
        const readFn = read;
        const writeFn = write;
        return {
            storage: { read: () => readFn.call(storage), write: (text) => writeFn.call(storage, text) },
            shared: sharedChainForStorage(storage)
        };
    }
    const file = hostRead(() => options.file);
    if (typeof file === 'string' && file.length > 0) {
        return { storage: fileStorage(file), shared: sharedChainForFile(file), file };
    }
    return fail('version-invalid-options', 'createVersionStore requires a file path or a storage port');
};
class VersionStoreImpl {
    storage;
    fetchLatest;
    portTimeoutMs;
    /** Serializes the compare-and-persist commit of resolve() (HB-1000), shared across instances over one storage (addendum 1); never rejects. Refreshed from the file map at resolve time (addendum 2), so it is not readonly. */
    shared;
    file;
    constructor(options) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            fail('version-invalid-options', 'createVersionStore requires an options object');
        }
        const resolved = resolveStorage(options);
        this.storage = resolved.storage;
        this.shared = resolved.shared;
        this.file = resolved.file;
        const fetchLatest = hostRead(() => options.fetchLatest);
        if (fetchLatest !== undefined && typeof fetchLatest !== 'function') {
            fail('version-invalid-options', 'fetchLatest must be a function when present');
        }
        this.fetchLatest = fetchLatest;
        this.portTimeoutMs = sanitizePortTimeoutMs(hostRead(() => options.portTimeoutMs));
    }
    /**
     * HB-1000 addendum 3: settle one port call against the port
     * bound. A port promise that never settles used to park its
     * commit-chain link forever — the chain tail never settled,
     * every later resolve queued behind it, and the single-flight
     * entry was never cleaned up, even after the port recovered.
     * Resolves { ok: false } when the bound elapses first; a
     * settlement inside the bound passes its value through and a
     * rejection inside the bound propagates to the caller's
     * existing verdict (read → nothing stored, write →
     * best-effort, fetch → failed fetch). The timer is owned by
     * the race and always cleared; the losing port promise keeps
     * the race's handlers, so a late settlement can never surface
     * as an orphan rejection.
     */
    async settlePort(pending) {
        let timer;
        try {
            return await Promise.race([
                (0, thenable_js_1.adoptThenable)(pending).then((value) => ({ ok: true, value })),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve({ ok: false }), this.portTimeoutMs);
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }
    async remembered() {
        // HB-872: a storage READ failure reads as "nothing stored",
        // exactly like a corrupt file — it must not reject resolve()
        // before the fetch is even tried, or a transient storage
        // fault would mask a perfectly learnable newer version.
        let text;
        try {
            // HB-1000 addendum 3: a read that never settles is
            // bounded like a failed one — nothing stored.
            const read = await this.settlePort(this.storage.read());
            if (!read.ok) {
                return undefined;
            }
            text = read.value;
        }
        catch {
            return undefined;
        }
        if (text === undefined) {
            return undefined;
        }
        // HB-982 addendum 31: cap the stored text before the parse
        // — a 5.000.031-char storage value was parsed whole to
        // answer a three-number version. A genuine record is a
        // tiny JSON object.
        if (typeof text !== 'string' || text.length > MAX_STORED_VERSION_TEXT_LENGTH) {
            return undefined;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            return undefined;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return undefined;
        }
        return trySanitizeVersion(parsed['version']);
    }
    // HB-1000 addendum 2: the chain an instance resolves on
    // is looked up when the resolve STARTS, not captured at
    // construction. A file entry dropped after an idle
    // instance was constructed left that instance holding
    // the orphaned chain while later instances built a
    // fresh one; looking the chain up per resolve means
    // every instance resolving at the same time joins the
    // one chain the map currently holds. Storage-port
    // chains live in a WeakMap and are never dropped, so
    // the captured chain stays authoritative there.
    currentShared() {
        if (this.file === undefined) {
            return this.shared;
        }
        this.shared = sharedChainForFile(this.file);
        return this.shared;
    }
    async resolve() {
        const shared = this.currentShared();
        // HB-795 add. 17/24: single-flight — concurrent
        // resolves sharing one fetch port (this instance, or
        // siblings over one storage) join the in-flight
        // resolve instead of each fetching and persisting.
        // Each caller still receives its own copy of the
        // version array.
        if (this.fetchLatest !== undefined) {
            const key = this.fetchLatest;
            let flight = shared.flights.get(key);
            if (flight === undefined) {
                flight = this.resolveOnce(shared);
                shared.flights.set(key, flight);
                const clearFlight = () => {
                    if (shared.flights.get(key) === flight) {
                        shared.flights.delete(key);
                    }
                };
                void flight.then(clearFlight, clearFlight);
            }
            const version = await flight;
            return [...version];
        }
        return this.resolveOnce(shared);
    }
    async resolveOnce(shared) {
        // HB-1000 addendum 2: count this execution as
        // in-flight on the chain from the synchronous start
        // (an async body runs to its first await before the
        // caller regains control, so a sibling starting
        // later in the same tick already sees the count).
        // The file map entry is dropped only when the count
        // returns to zero, so no in-flight sibling is ever
        // orphaned onto a chain the map no longer holds.
        shared.inFlight += 1;
        try {
            return await this.resolveOnceInner(shared);
        }
        finally {
            shared.inFlight -= 1;
            if (this.file !== undefined && shared.inFlight === 0 && sharedChainByFile.get(this.file) === shared) {
                // Nothing is in flight on this chain, so
                // dropping the path entry cannot split a
                // later commit from a concurrent one — the
                // next resolve builds or joins a chain
                // through currentShared(). The drop keeps
                // the map from growing with every path a
                // host ever named.
                sharedChainByFile.delete(this.file);
            }
        }
    }
    async resolveOnceInner(shared) {
        const stored = await this.remembered();
        if (this.fetchLatest === undefined) {
            if (stored !== undefined) {
                return stored;
            }
            return fail('version-unavailable', 'no version is remembered and no fetchLatest port is configured');
        }
        let fetched;
        try {
            // HB-1000 addendum 3: a fetch that never settles is a
            // failed fetch at the bound, judged by the same
            // remembered-floor fallback below.
            const fetchedPort = await this.settlePort(this.fetchLatest());
            if (!fetchedPort.ok) {
                throw new errors_js_1.KernelError('runtime/version-fetch-timeout', `the version fetch did not answer within ${this.portTimeoutMs}ms`, { timeoutMs: this.portTimeoutMs });
            }
            fetched = sanitizeVersion(fetchedPort.value, 'fetched version');
        }
        catch (error) {
            if (error instanceof errors_js_1.KernelError && error.code === 'runtime/version-invalid') {
                // A malformed port answer is a contract breach, not a
                // fetch failure: surface it instead of masking it with
                // the remembered version.
                throw error;
            }
            // A failed fetch never falls back to an older revision:
            // the remembered version is the floor. Re-read it: a
            // concurrent resolve may have remembered a newer one
            // while this fetch was in flight (HB-1000).
            const current = await this.remembered();
            const floor = current !== undefined && (stored === undefined || (0, exports.compareVersions)(current, stored) > 0) ? current : stored;
            if (floor !== undefined) {
                return floor;
            }
            return fail('version-unavailable', 'the version fetch failed and no version is remembered', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-1000: the compare-and-persist commit is serialized and
        // re-reads the remembered version inside the lock. Two
        // concurrent resolves used to compare against their stale
        // pre-fetch snapshot, so the older fetch answer landing last
        // overwrote (and returned) a downgrade of the newer one.
        const commit = shared.chain.then(async () => {
            const current = await this.remembered();
            const floor = current !== undefined && (stored === undefined || (0, exports.compareVersions)(current, stored) > 0) ? current : stored;
            if (floor === undefined || (0, exports.compareVersions)(fetched, floor) > 0) {
                // HB-872: persistence is best-effort — a failed write
                // must not discard the newer version just learned.
                // HB-1000 addendum 3: a write that never settles is
                // a failed write at the bound — the commit link
                // settles, so the next resolve is never parked
                // behind it.
                try {
                    await this.settlePort(this.storage.write(JSON.stringify({ version: fetched })));
                }
                catch {
                    // The fetched version is returned regardless.
                }
                return fetched;
            }
            return floor;
        });
        const tail = commit.then(() => undefined, () => undefined);
        shared.chain = tail;
        // HB-1000 addendum 2: the path entry is no longer
        // dropped here — this tail settling says nothing
        // about a sibling resolve still fetching on the same
        // chain, and dropping then orphaned that sibling.
        // resolveOnce drops the entry when the chain's
        // in-flight count returns to zero.
        return commit;
    }
}
/** Create a version memory store (recorded surface, entry J). */
const createVersionStore = (options) => new VersionStoreImpl(options);
exports.createVersionStore = createVersionStore;
//# sourceMappingURL=version-store.js.map