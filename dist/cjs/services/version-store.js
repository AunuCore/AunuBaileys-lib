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
const node_fs_1 = require("node:fs");
const node_fs_2 = require("node:fs");
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const stored_json_js_1 = require("../kernel/stored-json.js");
const thenable_js_1 = require("../kernel/thenable.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// HB-1004 addendum 272: shape probes and error classification
// on host-supplied values must survive a revoked Proxy —
// `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once
// revoked, replacing the structured verdict the probe exists
// to produce.
const probeIsArray = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return undefined;
    }
};
// fix2105 (HB-1015 addendum 107): a result record carrying
// acknowledged:false or a non-empty error field is the same
// definitive refusal in record form — an unwritten storage
// write read as a durable commit, clearing floorPending so
// no repair ever retried. Only those definitive fields
// judge; no per-dialect count is guessed. A throwing field
// getter proves nothing and is guarded.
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
// fix2355/fix2356 (HB-872 addendum 8, HB-975 addendum
// 113): the same definitive fields riding on lawful
// material — a version array, a storage port object, a
// read/write/fetchLatest function — are the same refusal
// beside the material, and the errors spelling joins the
// judgement. The empty spellings stay lawful and a
// throwing definitive-field getter is no-data, exactly
// this file's ack domain above.
const hasDefinitiveRefusalFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    if (isDefinitiveRefusalRecord(value)) {
        return true;
    }
    try {
        const errors = value['errors'];
        return (errors !== undefined &&
            errors !== null &&
            errors !== false &&
            errors !== '' &&
            errors !== 0 &&
            !(probeIsArray(errors) === true && errors.length === 0));
    }
    catch {
        return false;
    }
};
// fix2550 (HB-872 addendum 15): judging only the answer
// carrier the port returns is not enough — a lawful outer
// thenable fulfilling with a definitive thenable had that
// inner carrier adopted sight unseen, and the version it
// carried was adopted and persisted beside the refusal it
// declared. Adoption therefore judges every thenable
// level before calling its then(): a definitive level
// settles (so no rejection orphans) and reports the
// refusal instead of its fulfilment, while a plain
// definitive record is the resolved value itself and
// keeps its downstream verdict. Cycle and depth bounds
// mirror the kernel adoption this replaces at this slot.
const MAX_JUDGED_ADOPTION_DEPTH = 64;
const adoptJudgedAnswer = (answer) => new Promise((resolve, reject) => {
    const step = (value, seen, depth) => {
        if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
            resolve({ definitive: false, value: value });
            return;
        }
        if (seen.has(value)) {
            reject(new TypeError('thenable adoption cycle detected'));
            return;
        }
        if (depth > MAX_JUDGED_ADOPTION_DEPTH) {
            reject(new TypeError('thenable adoption chain exceeded the depth cap'));
            return;
        }
        let then;
        try {
            then = value.then;
        }
        catch (error) {
            // A definitive carrier whose then getter
            // throws has still declared its refusal;
            // a lawful one rejects as native
            // assimilation would.
            if (hasDefinitiveRefusalFields(value)) {
                resolve({ definitive: true });
                return;
            }
            reject(error);
            return;
        }
        if (typeof then !== 'function') {
            resolve({ definitive: false, value: value });
            return;
        }
        if (hasDefinitiveRefusalFields(value)) {
            let callbackFired = false;
            try {
                const returned = then.call(value, (fulfilled) => {
                    if (!callbackFired) {
                        callbackFired = true;
                        (0, thenable_js_1.settleThenable)(fulfilled);
                    }
                }, () => {
                    callbackFired = true;
                });
                (0, thenable_js_1.settleThenable)(returned);
            }
            catch {
                // The definitive verdict stands however
                // the refused carrier settles.
            }
            resolve({ definitive: true });
            return;
        }
        seen.add(value);
        let callbackFired = false;
        let returned;
        try {
            returned = then.call(value, (fulfilled) => {
                if (callbackFired) {
                    return;
                }
                callbackFired = true;
                step(fulfilled, seen, depth + 1);
            }, (error) => {
                if (callbackFired) {
                    return;
                }
                callbackFired = true;
                reject(error);
            });
        }
        catch (error) {
            if (!callbackFired) {
                reject(error);
                return;
            }
        }
        (0, thenable_js_1.settleThenable)(returned);
    };
    step(answer, new Set(), 0);
});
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
const isKernelError = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addenda 134/141: read one host-supplied option, converting
// a throwing getter into the structured invalid-options refusal.
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelError(error)) {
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
    // HB-974 addendum 33: the port deadline is a written
    // domain, not a rounding — a fractional timeout (1.5, 0.4)
    // used to be rounded and clamped silently, so the
    // deadline in force was never the one the host configured.
    // The other timeout domains in this tree refuse fractions
    // the same way.
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_PORT_TIMER_MS) {
        fail('version-invalid-options', `portTimeoutMs must be an integer in 1..${MAX_PORT_TIMER_MS} when present`);
    }
    return value;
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
    // HB-1004 addendum 272: the second Array.isArray sat
    // outside the guarded read above — a revoked version
    // array threw raw here instead of taking version-invalid.
    // The guarded shapeLength already carries the verdict.
    if (shapeLength < 0 || shapeLength === 0 || shapeLength > MAX_VERSION_COMPONENTS) {
        fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what });
    }
    const out = [];
    // fix2419 (HB-872 addendum 10): a lawful version array
    // whose iterator method, iterator, next function or
    // step carried a definitive field was accepted here —
    // the array itself was judged (fix2355), its carriers
    // were not. The walk is manual so each carrier judges
    // before its material is read, under this file's
    // no-data getter domain; the judged next is pinned.
    let iterator;
    let walkFinished = false;
    try {
        const iteratorMethod = value[Symbol.iterator];
        if (typeof iteratorMethod !== 'function') {
            fail('version-invalid', `${what} could not be read (an accessor threw)`, { what });
        }
        if (hasDefinitiveRefusalFields(iteratorMethod)) {
            fail('version-invalid', `${what} iterator carried a definitive refusal record`, { what });
        }
        const acquired = iteratorMethod.call(value);
        if (acquired === null || (typeof acquired !== 'object' && typeof acquired !== 'function')) {
            fail('version-invalid', `${what} could not be read (an accessor threw)`, { what });
        }
        iterator = acquired;
        if (hasDefinitiveRefusalFields(iterator)) {
            fail('version-invalid', `${what} iterator carried a definitive refusal record`, { what });
        }
        const nextMethod = iterator.next;
        if (typeof nextMethod !== 'function') {
            fail('version-invalid', `${what} could not be read (an accessor threw)`, { what });
        }
        if (hasDefinitiveRefusalFields(nextMethod)) {
            fail('version-invalid', `${what} iterator next carried a definitive refusal record`, { what });
        }
        const judgedNext = nextMethod;
        for (;;) {
            const step = judgedNext.call(iterator);
            if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                fail('version-invalid', `${what} could not be read (an accessor threw)`, { what });
            }
            if (hasDefinitiveRefusalFields(step)) {
                fail('version-invalid', `${what} iterator step carried a definitive refusal record`, { what });
            }
            const stepDone = step.done;
            if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                fail('version-invalid', `${what} could not be read (an accessor threw)`, { what });
            }
            if (stepDone === true) {
                walkFinished = true;
                break;
            }
            const part = step.value;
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
        // HB-676 addendum 131: reconcile the walk against the
        // pinned length claim. An iterator yielding fewer
        // components than its length promised was silently
        // truncated — a zero-yield answer committed [] as the
        // highest version and poisoned every later resolve on
        // the shared chain. A short (or non-integer-length)
        // walk is the same version-invalid verdict as a
        // malformed component.
        if (out.length !== shapeLength) {
            fail('version-invalid', `${what} must be an array of 1..${MAX_VERSION_COMPONENTS} version components`, { what });
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        fail('version-invalid', `${what} could not be read (an accessor threw)`, { what });
    }
    finally {
        // An early exit closes the iterator like the for..of
        // walk did; the close is guarded and its answer
        // settled, never replacing the walk's verdict.
        if (!walkFinished && iterator !== undefined) {
            try {
                const close = iterator.return;
                if (typeof close === 'function') {
                    (0, thenable_js_1.settleThenable)(close.call(iterator));
                }
            }
            catch {
                // Cleanup is best-effort; the verdict stands.
            }
        }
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
// fix2355 (HB-872 addendum 8): a lawful version array
// beside a definitive field on the array itself is a
// refused version, never components to compare — the
// public helpers judge the carrier like the fetch
// answer already was (fix2195).
const assertVersionArrayNotDefinitive = (value, what) => {
    if (probeIsArray(value) === true && hasDefinitiveRefusalFields(value)) {
        fail('version-invalid', `${what} carried a definitive refusal record`, { what });
    }
};
/** Lexicographic per-component comparison; missing components count as 0. Returns a negative, zero, or positive number. */
const compareVersions = (a, b) => {
    assertVersionArrayNotDefinitive(a, 'left version');
    assertVersionArrayNotDefinitive(b, 'right version');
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
    assertVersionArrayNotDefinitive(a, 'left version');
    assertVersionArrayNotDefinitive(b, 'right version');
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
        let handle;
        try {
            // HB-982 addendum 51: only a regular file within the
            // stored-text cap is read — an oversize (or non-file)
            // memory file reads as "nothing stored" without
            // being pulled whole into memory first.
            // HB-982 addendum 119: the cap binds the READ, not
            // only the stat before it — a file swapped or grown
            // between stat and readFile was pulled whole
            // regardless of size. Open once, stat the handle,
            // and pull at most cap+1 bytes: an over-cap answer
            // reads as "nothing stored" having cost cap+1
            // bytes of memory, never the whole file.
            // HB-982 addendum 51: O_NONBLOCK so opening a FIFO (or
            // other non-regular node) answers immediately and the
            // handle stat below refuses it, instead of the open
            // itself hanging until a writer appears.
            handle = await (0, promises_1.open)(file, node_fs_2.constants.O_RDONLY | node_fs_2.constants.O_NONBLOCK);
            const info = await handle.stat();
            if (!info.isFile() || info.size > MAX_STORED_VERSION_TEXT_LENGTH) {
                return undefined;
            }
            const buffer = Buffer.alloc(MAX_STORED_VERSION_TEXT_LENGTH + 1);
            let offset = 0;
            while (offset <= MAX_STORED_VERSION_TEXT_LENGTH) {
                const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
                if (bytesRead === 0) {
                    break;
                }
                offset += bytesRead;
            }
            if (offset > MAX_STORED_VERSION_TEXT_LENGTH) {
                return undefined;
            }
            return buffer.toString('utf8', 0, offset);
        }
        catch {
            return undefined;
        }
        finally {
            await handle?.close().catch(() => undefined);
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
const SHARED_CHAIN_REGISTRY_KEY = Symbol.for('aunucore.version-store.shared-chains.v1');
const sharedChainRegistry = () => {
    const host = globalThis;
    const existing = host[SHARED_CHAIN_REGISTRY_KEY];
    if (existing !== null &&
        typeof existing === 'object' &&
        existing.byStorage instanceof WeakMap &&
        existing.byFile instanceof Map) {
        return existing;
    }
    const registry = { byStorage: new WeakMap(), byFile: new Map() };
    host[SHARED_CHAIN_REGISTRY_KEY] = registry;
    return registry;
};
const sharedChainByStorage = sharedChainRegistry().byStorage;
const sharedChainByFile = sharedChainRegistry().byFile;
const sharedChainForStorage = (storage) => {
    let shared = sharedChainByStorage.get(storage);
    if (shared === undefined) {
        shared = { chain: Promise.resolve(), flights: new Map(), inFlight: 0, highestCommitted: undefined, highestReturned: undefined, committing: false, floorPending: false, floorRepairInFlight: false, fileKey: undefined, fileAliases: [] };
        sharedChainByStorage.set(storage, shared);
    }
    return shared;
};
/**
 * HB-1000 addendum 5: the chain key for a file is its canonical
 * path, never the caller's spelling. `/x/v.json`, `/x/./v.json`,
 * a relative spelling and a symlink to the same file are one
 * memory; keying by the raw string split the commit chain and
 * the single-flight per spelling, and concurrent commits raced
 * unserialized until the older version landed last. The file
 * itself may not exist yet, so realpath falls back to the
 * resolved parent directory plus the basename.
 */
const canonicalFilePath = (file, depth = 0) => {
    const absolute = (0, node_path_1.resolve)(file);
    try {
        return (0, node_fs_1.realpathSync)(absolute);
    }
    catch {
        // HB-1000 addendum 10: a dangling symlink's realpath
        // fails (its target does not exist yet), and the
        // parent+basename fallback spelled the SYMLINK's own
        // name — the target's direct spelling keyed a
        // different chain until the first write created the
        // file. Resolve the link target lexically against
        // the link's directory instead, so both spellings
        // name the target. The depth bound ends symlink
        // loops at the fallback below.
        if (depth < 16) {
            try {
                return canonicalFilePath((0, node_path_1.resolve)((0, node_path_1.dirname)(absolute), (0, node_fs_1.readlinkSync)(absolute)), depth + 1);
            }
            catch {
                // Not a symlink (or unreadable): fall through.
            }
        }
        try {
            return (0, node_path_1.join)((0, node_fs_1.realpathSync)((0, node_path_1.dirname)(absolute)), (0, node_path_1.basename)(absolute));
        }
        catch {
            return absolute;
        }
    }
};
/**
 * HB-1000 addendum 10: the chain key for a file that EXISTS
 * is its inode identity (dev + ino), not its path spelling.
 * Two hardlink names for one inode realpath to two
 * different paths, so path keying built two commit chains
 * (and two single-flights) over one memory file — the
 * unserialized commits addenda 1/5 exist to prevent. A
 * file that does not exist yet keys by its canonical path;
 * sharedChainForFile aliases that key to the inode key
 * once the file appears.
 */
const canonicalFileKey = (file) => {
    const path = canonicalFilePath(file);
    try {
        const info = (0, node_fs_1.statSync)(path);
        return `inode:${info.dev}:${info.ino}`;
    }
    catch {
        return path;
    }
};
const sharedChainForFile = (file) => {
    const fileKey = canonicalFileKey(file);
    let shared = sharedChainByFile.get(fileKey);
    if (shared === undefined) {
        // HB-1000 addendum 10: the file may have appeared
        // since a chain was filed under its canonical path
        // key — adopt that chain under the inode key
        // instead of splitting commits across two chains.
        const pathKey = canonicalFilePath(file);
        if (pathKey !== fileKey) {
            shared = sharedChainByFile.get(pathKey);
            if (shared !== undefined) {
                sharedChainByFile.set(fileKey, shared);
                shared.fileAliases.push(fileKey);
            }
        }
    }
    if (shared === undefined) {
        shared = { chain: Promise.resolve(), flights: new Map(), inFlight: 0, highestCommitted: undefined, highestReturned: undefined, committing: false, floorPending: false, floorRepairInFlight: false, fileKey, fileAliases: [fileKey] };
        sharedChainByFile.set(fileKey, shared);
    }
    return shared;
};
/** HB-1000 addendum 10: the chain filed for a file, without creating one (bare reads). */
const findFileChain = (file) => sharedChainByFile.get(canonicalFileKey(file)) ?? sharedChainByFile.get(canonicalFilePath(file));
/**
 * Drop a file chain's map entry once nothing is in flight on it
 * (HB-1000 addendum 2). HB-1000 addendum 6: never while a floor
 * repair is pending — the entry carries highestCommitted, and
 * dropping it after a failed repair write lost the monotonic
 * floor: the next instance over the regressed file remembered
 * the older version the late write had landed.
 */
const releaseFileChain = (shared) => {
    if (shared.fileKey !== undefined && shared.inFlight === 0 && !shared.floorPending) {
        // HB-1000 addendum 10: drop every alias filed for
        // this chain (path key and inode key alike).
        for (const alias of shared.fileAliases) {
            if (sharedChainByFile.get(alias) === shared) {
                sharedChainByFile.delete(alias);
            }
        }
    }
};
const resolveStorage = (options) => {
    const storageOption = hostRead(() => options.storage);
    if (storageOption !== undefined) {
        // fix2356 (HB-975 addendum 113): a lawful storage
        // port beside a definitive field is a port declared
        // failed — it must not become the memory versions
        // are read through, like an error-only port.
        if (hasDefinitiveRefusalFields(storageOption)) {
            fail('version-invalid-options', 'storage carried a definitive refusal record');
        }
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
        const read = hostRead(() => (storage && typeof storage === 'object' && probeIsArray(storage) === false ? storage.read : undefined));
        const write = hostRead(() => (storage && typeof storage === 'object' && probeIsArray(storage) === false ? storage.write : undefined));
        // HB-1004 addendum 283: the typeof verdict accepts a
        // revoked callable Proxy ('function' without
        // throwing), so a dead port passed construction —
        // its read then degraded to "nothing stored", the
        // remembered floor regressed, and the regression
        // was persisted. Probe liveness beside typeof,
        // like the BoundedMap hook verdicts: a callable
        // that cannot answer its own prototype is refused
        // at construction.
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
        if (!isLiveFunction(read) || !isLiveFunction(write)) {
            fail('version-invalid-options', 'storage must be a port with read/write functions when present');
        }
        // fix2356 (HB-975 addendum 113): a lawful read/write
        // function beside a definitive field is the same
        // declared-failed port, one level down.
        if (hasDefinitiveRefusalFields(read) || hasDefinitiveRefusalFields(write)) {
            fail('version-invalid-options', 'storage read/write carried a definitive refusal record');
        }
        const readFn = read;
        const writeFn = write;
        return {
            storage: { read: () => readFn.call(storage), write: (text) => writeFn.call(storage, text) },
            shared: sharedChainForStorage(storage)
        };
    }
    const file = hostRead(() => options.file);
    // fix2059 (HB-982 addendum 237): the file path is capped
    // like the auth store's — a megabyte path was stored
    // whole and copied by canonicalisation and temp naming
    // on every write and repair.
    if (typeof file === 'string' && file.length > 4096) {
        return fail('version-invalid-options', 'createVersionStore file path exceeds the length cap');
    }
    if (typeof file === 'string' && file.length > 0) {
        // HB-1000 addendum 5: storage and chain both take the
        // canonical spelling, so every alias of one file reads,
        // writes and serializes as the same memory.
        // HB-1000 addendum 10: the storage path is the
        // canonical PATH (a dangling symlink resolves to its
        // target, so writes land where the target spelling
        // reads); the chain keys by inode identity inside
        // sharedChainForFile.
        const canonical = canonicalFilePath(file);
        return { storage: fileStorage(canonical), shared: sharedChainForFile(canonical), file: canonical };
    }
    return fail('version-invalid-options', 'createVersionStore requires a file path or a storage port');
};
class VersionStoreImpl {
    storage;
    fetchLatest;
    /** The unbound fetch port's identity: the single-flight key, so siblings sharing one port still join one flight after binding (fix1875). */
    fetchLatestKey;
    portTimeoutMs;
    /** Serializes the compare-and-persist commit of resolve() (HB-1000), shared across instances over one storage (addendum 1); never rejects. Refreshed from the file map at resolve time (addendum 2), so it is not readonly. */
    shared;
    file;
    constructor(options) {
        if (!options || typeof options !== 'object' || probeIsArray(options) !== false) {
            fail('version-invalid-options', 'createVersionStore requires an options object');
        }
        // HB-729 addendum 19: an unknown option key is a
        // typo that silently dropped what it named — a
        // `storag` port beside a file was ignored, a
        // `portTimeoutMS` bound never applied, a
        // `fetchLatst` left the floor stale. Refuse keys
        // outside the written set.
        const optionKeys = hostRead(() => Object.keys(options));
        for (const optionKey of optionKeys) {
            if (optionKey !== 'file' && optionKey !== 'fetchLatest' && optionKey !== 'storage' && optionKey !== 'portTimeoutMs') {
                // HB-982 addendum 174: cap the refused
                // key's echo in message and context alike.
                fail('version-invalid-options', `createVersionStore options carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(optionKey, 512)}"`, { key: (0, safe_render_js_1.sliceWellFormed)(optionKey, 512) });
            }
        }
        const resolved = resolveStorage(options);
        this.storage = resolved.storage;
        this.shared = resolved.shared;
        this.file = resolved.file;
        const fetchLatest = hostRead(() => options.fetchLatest);
        // HB-1004 addendum 283: probe liveness beside
        // typeof (see resolveStorage) — a revoked fetch
        // port answered 'function', passed construction,
        // and masqueraded as an ordinary failed fetch on
        // every resolve.
        if (fetchLatest !== undefined) {
            let live = typeof fetchLatest === 'function';
            if (live) {
                try {
                    Object.getPrototypeOf(fetchLatest);
                }
                catch {
                    live = false;
                }
            }
            if (!live) {
                fail('version-invalid-options', 'fetchLatest must be a function when present');
            }
            // fix2356 (HB-975 addendum 113): a lawful
            // fetchLatest function beside a definitive field
            // is a fetch port declared failed, never a port
            // to resolve through.
            if (hasDefinitiveRefusalFields(fetchLatest)) {
                fail('version-invalid-options', 'fetchLatest carried a definitive refusal record');
            }
        }
        // HB-775 addendum 26 (fix1875): fetchLatest binds to
        // the options object that carried it — a method
        // port keeping audit state on `this` otherwise
        // wrote onto this store. The flight key keeps the
        // original port identity (see resolve()).
        this.fetchLatestKey = fetchLatest;
        if (fetchLatest === undefined) {
            this.fetchLatest = undefined;
        }
        else {
            try {
                this.fetchLatest = fetchLatest.bind(options);
            }
            catch {
                fail('version-invalid-options', 'fetchLatest could not be bound to its options');
            }
        }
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
        // fix2480 (HB-872 addendum 13): a lawful port answer
        // Promise carrying a definitive field on the Promise
        // object itself declared that call failed beside its
        // lawful settlement — it adopted and persisted the
        // new version as the monotonic floor. Only a thenable
        // carrier judges here: a plain answer is the resolved
        // value itself and keeps its downstream verdict. The
        // refusal throws the version-invalid verdict an
        // error-only fetch answer takes; the read path reads
        // it as nothing stored and the write paths as a
        // failed best-effort write, exactly like a rejection.
        // fix2550 (HB-872 addendum 15): the same judgement
        // runs at every thenable level of the answer, not
        // only the carrier the port returns — a definitive
        // thenable nested as a fulfilment adopted and
        // persisted beside its refusal. The judged adoption
        // keeps handlers on every level, so a late rejection
        // never orphans.
        let timer;
        try {
            return await Promise.race([
                adoptJudgedAnswer(pending).then((outcome) => {
                    if (outcome.definitive) {
                        return fail('version-invalid', 'a version store port answer carried a definitive refusal record');
                    }
                    return { ok: true, value: outcome.value };
                }),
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
    /** HB-1000 addendum 4: record a durably persisted version on the shared chain. */
    noteCommitted(shared, version) {
        if (shared.highestCommitted === undefined || (0, exports.compareVersions)(version, shared.highestCommitted) > 0) {
            shared.highestCommitted = [...version];
        }
    }
    /** HB-1000 addendum 9: record a version a resolve returned, persisted or not. */
    noteReturned(shared, version) {
        if (shared.highestReturned === undefined || (0, exports.compareVersions)(version, shared.highestReturned) > 0) {
            shared.highestReturned = [...version];
        }
    }
    /** HB-1000 addendum 9: the in-process floor — the newer of the persisted and the returned highs. */
    floorOf(shared) {
        const committed = shared.highestCommitted;
        const returned = shared.highestReturned;
        if (committed === undefined) {
            return returned;
        }
        if (returned === undefined) {
            return committed;
        }
        return (0, exports.compareVersions)(returned, committed) > 0 ? returned : committed;
    }
    /**
     * HB-1000 addendum 4: an abandoned write has finally
     * settled. If it landed, it may have overwritten a newer
     * commit; enqueue a repair on the shared chain that re-reads
     * storage and rewrites the highest committed version when
     * storage sits below it. The repair counts as in-flight so
     * the file chain entry survives until it settles, and a
     * repair write that itself times out registers its own
     * late-write repair. The abandoned promise keeps handlers
     * throughout, so a late rejection is never an orphan.
     */
    repairAfterLateWrite(shared, pendingWrite, written) {
        shared.inFlight += 1;
        const repair = async (landed) => {
            try {
                if (landed) {
                    this.noteCommitted(shared, written);
                }
                // HB-1000 addendum 9: the repair restores the
                // in-process floor (returned versions included),
                // not only the persisted high.
                const highest = this.floorOf(shared);
                if (highest === undefined) {
                    return;
                }
                const stored = await this.readStored();
                if (stored !== undefined && (0, exports.compareVersions)(stored, highest) >= 0) {
                    shared.floorPending = false;
                    return;
                }
                // HB-1000 addendum 6: storage sits below the
                // floor and the repair has not landed yet —
                // the floor is pending from here until a write
                // of `highest` settles in bound. A repair write
                // that rejects (the catch below) or times out
                // leaves it pending, so the chain entry (and
                // the floor it carries) survives the release in
                // the finally, and remembered() retries.
                shared.floorPending = true;
                try {
                    const pendingRepair = this.storage.write(JSON.stringify({ version: highest }));
                    const settled = await this.settlePort(pendingRepair);
                    // HB-1015 addendum 60 (fix1876): a false/null
                    // write ack is "not written" — it recorded a
                    // durable commit and cleared the pending
                    // floor, so no repair ever retried. It is a
                    // failed best-effort write, like a throw.
                    if (settled.ok && !isRefusedAck(settled.value)) {
                        this.noteCommitted(shared, highest);
                        shared.floorPending = false;
                    }
                    else if (settled.ok) {
                        shared.floorPending = true;
                    }
                    else {
                        this.repairAfterLateWrite(shared, pendingRepair, highest);
                    }
                }
                catch {
                    // Best-effort, like every write here: the
                    // remembered() floor still answers the
                    // highest committed version.
                }
            }
            finally {
                shared.inFlight -= 1;
                releaseFileChain(shared);
            }
        };
        void (0, thenable_js_1.adoptThenable)(pendingWrite).then(
        // HB-1015 addendum 60 (fix1876): a late write
        // answering false/null did not land.
        (ack) => {
            shared.chain = shared.chain.then(() => repair(!isRefusedAck(ack)));
        }, () => {
            shared.chain = shared.chain.then(() => repair(false));
        });
    }
    async remembered() {
        const stored = await this.readStored();
        // HB-1000 addendum 4: never answer below the highest
        // version a commit durably persisted on this chain. A
        // timed-out write can land late UNDER that version; the
        // repair rewrites storage, and until it lands this floor
        // keeps the answer monotonic.
        // HB-1000 addendum 9: the floor also covers versions
        // a resolve RETURNED whose persist write failed — the
        // process never answers older than it already handed
        // out.
        const shared = this.peekShared();
        const highest = this.floorOf(shared);
        if (highest !== undefined && (stored === undefined || (0, exports.compareVersions)(highest, stored) > 0)) {
            // HB-1000 addendum 6: a pending floor (the repair
            // write failed or timed out) is retried here,
            // opportunistically — storage may have recovered
            // since the failure. One attempt at a time; the
            // answer is the floor either way. A timed-out
            // attempt registers its own late-write repair; a
            // rejected one simply stays pending for the next
            // remembered().
            // HB-1000 addendum 7: the retry runs ON the shared
            // chain and re-reads storage inside it. The direct
            // write used to race a concurrent commit: the
            // repair's stale snapshot landed after the commit
            // and regressed storage below the version the
            // commit had just persisted, while its settle-ok
            // cleared floorPending for a floor storage no
            // longer held. Inside the chain, the repair reads
            // the current floor and storage, writes only when
            // storage still sits below the floor, and sets
            // floorPending from a post-settle comparison
            // against the then-current floor.
            if (shared.floorPending && !shared.floorRepairInFlight) {
                shared.floorRepairInFlight = true;
                shared.inFlight += 1;
                const repair = async () => {
                    try {
                        const floorNow = this.floorOf(shared);
                        if (floorNow === undefined) {
                            shared.floorPending = false;
                            return;
                        }
                        const storedNow = await this.readStored();
                        if (storedNow !== undefined && (0, exports.compareVersions)(storedNow, floorNow) >= 0) {
                            shared.floorPending = false;
                            return;
                        }
                        try {
                            const pendingRepair = this.storage.write(JSON.stringify({ version: floorNow }));
                            const settled = await this.settlePort(pendingRepair);
                            // HB-1015 addendum 60 (fix1876): a false/null
                            // ack did not persist the floor; it stays
                            // pending for the next remembered() retry.
                            if (settled.ok && isRefusedAck(settled.value)) {
                                shared.floorPending = true;
                            }
                            else if (settled.ok) {
                                this.noteCommitted(shared, floorNow);
                                const after = await this.readStored();
                                const floorAfter = this.floorOf(shared);
                                shared.floorPending =
                                    floorAfter !== undefined && (after === undefined || (0, exports.compareVersions)(after, floorAfter) < 0);
                            }
                            else {
                                this.repairAfterLateWrite(shared, pendingRepair, floorNow);
                            }
                        }
                        catch {
                            // Stays pending; the floor still answers.
                        }
                    }
                    finally {
                        shared.floorRepairInFlight = false;
                        shared.inFlight -= 1;
                        releaseFileChain(shared);
                    }
                };
                const enqueued = shared.chain.then(repair);
                shared.chain = enqueued.then(() => undefined, () => undefined);
                // A remembered() running INSIDE a commit link
                // must not await the link it is part of; the
                // enqueued repair runs right after it.
                if (!shared.committing) {
                    await enqueued;
                }
            }
            return [...highest];
        }
        return stored;
    }
    /** The chain this instance currently shares, without creating a file entry for a bare read. */
    peekShared() {
        if (this.file === undefined) {
            return this.shared;
        }
        return findFileChain(this.file) ?? this.shared;
    }
    async readStored() {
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
        // HB-1015 addendum 26: a duplicate JSON key resolved
        // last-wins through the plain parse — a file carrying
        // two "version" members read as the second one. This
        // store's writer emits each key once, so a duplicate
        // (escaped spellings included) is a corrupt record,
        // never a stored version: the same duplicate-key
        // scanner the auth-state stores apply.
        if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(text)) {
            return undefined;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            return undefined;
        }
        if (!parsed || typeof parsed !== 'object' || probeIsArray(parsed) !== false) {
            return undefined;
        }
        // HB-1015 addendum 29: the stored record's key set
        // is closed — this store's writer emits {version}
        // and nothing else, so a record carrying a foreign
        // key is corrupt by construction and reads as
        // nothing stored, like the duplicate-key record
        // above.
        for (const recordKey of Object.keys(parsed)) {
            if (recordKey !== 'version') {
                return undefined;
            }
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
            const key = this.fetchLatestKey;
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
            const version = await this.resolveOnceInner(shared);
            // HB-1000 addendum 9: every version handed to a
            // caller joins the in-process floor, persisted
            // or not.
            this.noteReturned(shared, version);
            return version;
        }
        finally {
            shared.inFlight -= 1;
            // Nothing is in flight on this chain, so dropping
            // the path entry cannot split a later commit from a
            // concurrent one — the next resolve builds or joins
            // a chain through currentShared(). The drop keeps
            // the map from growing with every path a host ever
            // named. A pending late-write repair counts as
            // in-flight (HB-1000 addendum 4), so the entry
            // survives until the repair settles.
            releaseFileChain(shared);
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
            // fix2195 (HB-872 addendum 6): a lawful version array
            // beside a definitive field on the array itself is
            // a refused fetch answer, not a version to adopt
            // and persist — it takes the malformed-answer
            // verdict below, with no persist. The record form
            // already fails sanitizeVersion the same way.
            if (fetchedPort.value !== null &&
                typeof fetchedPort.value === 'object' &&
                isDefinitiveRefusalRecord(fetchedPort.value)) {
                fail('version-invalid', 'fetched version carried a definitive refusal record', { what: 'fetched version' });
            }
            fetched = sanitizeVersion(fetchedPort.value, 'fetched version');
        }
        catch (error) {
            if (isKernelError(error) && error.code === 'runtime/version-invalid') {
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
            // HB-1000 addendum 7: mark the link's execution so
            // a remembered() inside it enqueues its floor
            // repair without awaiting this link.
            shared.committing = true;
            try {
                return await this.commitFetched(shared, stored, fetched);
            }
            finally {
                shared.committing = false;
            }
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
    /** The serialized compare-and-persist body of resolve() (HB-1000), run as one commit-chain link. */
    async commitFetched(shared, stored, fetched) {
        const current = await this.remembered();
        const floor = current !== undefined && (stored === undefined || (0, exports.compareVersions)(current, stored) > 0) ? current : stored;
        if (floor === undefined || (0, exports.compareVersions)(fetched, floor) > 0) {
            // HB-872: persistence is best-effort — a failed write
            // must not discard the newer version just learned.
            // HB-1000 addendum 3: a write that never settles is
            // a failed write at the bound — the commit link
            // settles, so the next resolve is never parked
            // behind it.
            // HB-1000 addendum 4: the bound limits the WAIT,
            // not the landing. A write abandoned at the bound
            // can still land after a newer commit persisted,
            // overwriting it with the older version. Track
            // the highest durably persisted version, and when
            // an abandoned write finally settles, repair
            // storage back up to it.
            try {
                const pendingWrite = this.storage.write(JSON.stringify({ version: fetched }));
                const settled = await this.settlePort(pendingWrite);
                if (settled.ok && isRefusedAck(settled.value)) {
                    // HB-1015 addendum 60 (fix1876): a false/null
                    // ack is a failed write, like a throw — the
                    // floor stays pending so remembered() retries
                    // the repair instead of recording a durable
                    // commit storage never took.
                    shared.floorPending = true;
                }
                else if (settled.ok) {
                    this.noteCommitted(shared, fetched);
                    // HB-1000 addendum 6: this write landed
                    // the floor version in bound — storage
                    // is confirmed at the floor.
                    shared.floorPending = false;
                }
                else {
                    // HB-1000 addendum 9: a write abandoned at
                    // the bound is a failed write (addendum 3),
                    // so the returned floor is pending until a
                    // repair persists it — remembered() retries
                    // it on the chain instead of waiting for a
                    // late landing that may never come. The
                    // late-write repair still guards the
                    // landing itself.
                    shared.floorPending = true;
                    this.repairAfterLateWrite(shared, pendingWrite, fetched);
                }
            }
            catch {
                // The fetched version is returned regardless.
                // HB-1000 addendum 9: it joins the returned
                // floor (resolveOnce), and the floor is
                // pending until a later repair persists it.
                shared.floorPending = true;
            }
            return fetched;
        }
        return floor;
    }
}
/**
 * Create a version memory store (recorded surface, entry J).
 * Instances over one storage or file in this process —
 * including instances from the package's other module copy
 * (dual ESM+CJS) — share one commit chain (HB-1000 addendum
 * 11), so concurrent resolves never regress the remembered
 * floor. Separate processes over one file are NOT
 * coordinated: run one writer process per memory file.
 */
const createVersionStore = (options) => new VersionStoreImpl(options);
exports.createVersionStore = createVersionStore;
//# sourceMappingURL=version-store.js.map