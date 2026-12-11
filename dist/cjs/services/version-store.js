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
exports.createVersionStore = exports.newerVersion = exports.compareVersions = void 0;
const promises_1 = require("node:fs/promises");
const errors_js_1 = require("../kernel/errors.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
const MAX_VERSION_COMPONENTS = 8;
const sanitizeVersion = (value, what) => {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_VERSION_COMPONENTS) {
        fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what });
    }
    const out = [];
    for (const part of value) {
        if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0) {
            fail('version-invalid', `${what} components must be non-negative safe integers`, { what });
        }
        out.push(part);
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
const fileStorage = (file) => ({
    read: async () => {
        try {
            return await (0, promises_1.readFile)(file, 'utf8');
        }
        catch {
            return undefined;
        }
    },
    write: async (text) => {
        // Atomic publish: write a sibling temp file, then rename over
        // the target, so a crash mid-write never leaves a torn memory.
        const temp = `${file}.tmp-${process.pid}`;
        await (0, promises_1.writeFile)(temp, text, 'utf8');
        await (0, promises_1.rename)(temp, file);
    }
});
const sharedChainByStorage = new WeakMap();
const sharedChainByFile = new Map();
const sharedChainForStorage = (storage) => {
    let shared = sharedChainByStorage.get(storage);
    if (shared === undefined) {
        shared = { chain: Promise.resolve() };
        sharedChainByStorage.set(storage, shared);
    }
    return shared;
};
const sharedChainForFile = (file) => {
    let shared = sharedChainByFile.get(file);
    if (shared === undefined) {
        shared = { chain: Promise.resolve() };
        sharedChainByFile.set(file, shared);
    }
    return shared;
};
const resolveStorage = (options) => {
    const storageOption = options.storage;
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
        const read = storage && typeof storage === 'object' ? storage.read : undefined;
        const write = storage && typeof storage === 'object' ? storage.write : undefined;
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
    const file = options.file;
    if (typeof file === 'string' && file.length > 0) {
        return { storage: fileStorage(file), shared: sharedChainForFile(file), file };
    }
    return fail('version-invalid-options', 'createVersionStore requires a file path or a storage port');
};
class VersionStoreImpl {
    storage;
    fetchLatest;
    /** Serializes the compare-and-persist commit of resolve() (HB-1000), shared across instances over one storage (addendum 1); never rejects. */
    shared;
    file;
    constructor(options) {
        if (!options || typeof options !== 'object') {
            fail('version-invalid-options', 'createVersionStore requires an options object');
        }
        const resolved = resolveStorage(options);
        this.storage = resolved.storage;
        this.shared = resolved.shared;
        this.file = resolved.file;
        const fetchLatest = options.fetchLatest;
        if (fetchLatest !== undefined && typeof fetchLatest !== 'function') {
            fail('version-invalid-options', 'fetchLatest must be a function when present');
        }
        this.fetchLatest = fetchLatest;
    }
    async remembered() {
        // HB-872: a storage READ failure reads as "nothing stored",
        // exactly like a corrupt file — it must not reject resolve()
        // before the fetch is even tried, or a transient storage
        // fault would mask a perfectly learnable newer version.
        let text;
        try {
            text = await this.storage.read();
        }
        catch {
            return undefined;
        }
        if (text === undefined) {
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
    async resolve() {
        const stored = await this.remembered();
        if (this.fetchLatest === undefined) {
            if (stored !== undefined) {
                return stored;
            }
            return fail('version-unavailable', 'no version is remembered and no fetchLatest port is configured');
        }
        let fetched;
        try {
            fetched = sanitizeVersion(await this.fetchLatest(), 'fetched version');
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
                reason: error instanceof Error ? error.message : String(error)
            });
        }
        // HB-1000: the compare-and-persist commit is serialized and
        // re-reads the remembered version inside the lock. Two
        // concurrent resolves used to compare against their stale
        // pre-fetch snapshot, so the older fetch answer landing last
        // overwrote (and returned) a downgrade of the newer one.
        const commit = this.shared.chain.then(async () => {
            const current = await this.remembered();
            const floor = current !== undefined && (stored === undefined || (0, exports.compareVersions)(current, stored) > 0) ? current : stored;
            if (floor === undefined || (0, exports.compareVersions)(fetched, floor) > 0) {
                // HB-872: persistence is best-effort — a failed write
                // must not discard the newer version just learned.
                try {
                    await this.storage.write(JSON.stringify({ version: fetched }));
                }
                catch {
                    // The fetched version is returned regardless.
                }
                return fetched;
            }
            return floor;
        });
        const tail = commit.then(() => undefined, () => undefined);
        this.shared.chain = tail;
        if (this.file !== undefined) {
            const file = this.file;
            const shared = this.shared;
            void tail.then(() => {
                // Drop the path entry once nothing is queued behind
                // this tail, so the map cannot grow with every path
                // a host ever named.
                if (shared.chain === tail && sharedChainByFile.get(file) === shared) {
                    sharedChainByFile.delete(file);
                }
            });
        }
        return commit;
    }
}
/** Create a version memory store (recorded surface, entry J). */
const createVersionStore = (options) => new VersionStoreImpl(options);
exports.createVersionStore = createVersionStore;
//# sourceMappingURL=version-store.js.map