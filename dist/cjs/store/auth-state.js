"use strict";
// Auth-state backends (spec/catalog-fragments/p2-auth-proto.md, Bagian A).
//
// An auth state in this tree is the pair of contracts that already
// exist: CredsStore (+ PairingWindowStore) for credentials and
// SignalStore for signal keys. Every backend below provides ONE
// string key/value store (AuthKeyValueStore); the generic adapter
// makeAuthStateFromStore maps both contracts onto it under a namespace
// prefix, so creds and keys share one backend, one namespace and one
// isolation rule instead of six near-identical typed implementations.
//
// External database backends take a minimal host-injected client: the
// host owns the driver (and its license), this package adds no hard
// dependency for them. The single-file backend is fully in-tree on
// node:fs and writes atomically (temp file in the same directory,
// then rename), as the CredsStore contract requires.
Object.defineProperty(exports, "__esModule", { value: true });
exports.useObjectStorageAuthState = exports.InMemoryObjectStorageClient = exports.ObjectStorageKeyValueStore = exports.useRedisAuthState = exports.RedisKeyValueStore = exports.useMongoAuthState = exports.MongoKeyValueStore = exports.usePostgresAuthState = exports.useMysqlAuthState = exports.useSqliteAuthState = exports.SqlKeyValueStore = exports.makeNodeSqliteClient = exports.useSingleFileAuthState = exports.SingleFileKeyValueStore = exports.makeAuthStateFromStore = exports.MemoryAuthKeyValueStore = exports.DEFAULT_BACKEND_TIMEOUT_MS = void 0;
const node_crypto_1 = require("node:crypto");
const node_fs_1 = require("node:fs");
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const stored_json_js_1 = require("../kernel/stored-json.js");
const thenable_js_1 = require("../kernel/thenable.js");
const creds_js_1 = require("../kernel/session/creds.js");
const signal_store_js_1 = require("../signal/signal-store.js");
// ---- errors, guards ---------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`auth-state/${code}`, message, context);
};
/**
 * HB-1004 addendum 214: shape probes must survive a revoked
 * Proxy — `Array.isArray`, `instanceof` and `typeof`-only
 * function verdicts run the proxy's traps, which throw a raw
 * TypeError once the proxy is revoked (or, for typeof, answer
 * 'function' for a callable that can never run again). A
 * value that cannot answer its own shape is refused with the
 * site's structured verdict instead of leaking the raw throw:
 * probeIsArray answers undefined for an unprobeable value so
 * each site refuses in its own vocabulary (a must-be-array
 * site and a must-not-be-array site both refuse it), and the
 * boolean helpers answer false so downstream structured
 * refusals speak.
 */
const probeIsArray = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return undefined;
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
/**
 * HB-1004 addendum 298: IteratorClose for the manual walks
 * below — a walk that leaves early (cap refusal, corrupt
 * step, collected failure) must call the iterator's
 * return() so a host generator's finally cleanup runs;
 * leaving without it abandoned the generator mid-yield.
 * The close is guarded and best-effort: a throwing
 * return() (or a throwing return getter) never replaces
 * the walk's own structured verdict.
 */
const closeIterator = (iterator) => {
    if (iterator === undefined) {
        return;
    }
    try {
        const close = iterator.return;
        if (typeof close === 'function') {
            // fix2125 (HB-676 addendum 250): the close answer
            // is settled, not discarded — an async close that
            // rejects (or a thenable whose then() returns a
            // rejection) orphaned that rejection, and a
            // custom thenable was never settled at all. The
            // Mongo cursor close already settles this way.
            (0, thenable_js_1.settleThenable)(close.call(iterator));
        }
    }
    catch {
        // Cleanup is best-effort; the walk's verdict stands.
    }
};
// fix2129 (HB-1015 addendum 113): a definitive record —
// { acknowledged: false } or a non-empty error field — is a
// refusal verdict, never material to read cursor/keys from.
// A throwing definitive-field getter is guarded and reads
// as the refusal (fail-closed). fix2191/fix2192 (HB-1015
// addenda 120/121): the same fields riding on an answer
// ARRAY (a key list, a rows/docs/batch array) are the same
// refusal beside lawful elements, so arrays judge here too;
// only an unprobeable (revoked) value is left to the shape
// probes at each site. fix2293-fix2297 (HB-1015 addenda
// 130-133, HB-1089 addendum 3): the same fields riding on a
// lawful adapter/client FUNCTION are the same refusal beside
// a callable — functions judge here too, so every snapshot
// site below reuses this one predicate for its methods.
const isDefinitiveRefusalRecord = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function') || probeIsArray(value) === undefined) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        return (error !== undefined &&
            error !== null &&
            error !== '' &&
            error !== false &&
            error !== 0 &&
            !(probeIsArray(error) === true && error.length === 0));
    }
    catch {
        return true;
    }
};
// fix2351-fix2354 (HB-625 addenda 37-40): save material —
// lawful key bytes or a lawful save array beside a
// definitive field — is judged at the adapter save
// boundary, mirroring the in-memory store (fix2271-
// fix2273, fix2222): the errors spelling joins the
// judgement, the empty spellings (undefined/null/''/
// false/0/[]) stay lawful, and a throwing definitive-
// field getter is no-data, never the refusal — the
// save-material domain the intrinsicByteLength root
// (fix2331) already judges bytes by, kept distinct from
// the fail-closed backend-answer predicate above.
const hasDefinitiveSaveMaterialFields = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        const error = record.error;
        const errors = record.errors;
        return (record.acknowledged === false ||
            (error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(probeIsArray(error) === true && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(probeIsArray(errors) === true && errors.length === 0)));
    }
    catch {
        return false;
    }
};
const isByteArrayValue = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
/**
 * HB-1004 addendum 215: a revoked callable Proxy keeps a
 * function's typeof while every call on it throws — a hook
 * accepted on typeof alone is dead on arrival and its
 * notifications vanish silently. The liveness probe beside
 * the typeof verdict refuses it like a non-function; a live
 * Proxy wrapping a function passes.
 */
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
// fix2415-fix2418, fix2420 (HB-1015 addenda 138-142): the
// errors spelling joins the backend-answer judgement for
// the iterator carriers and the trim accept below, under
// this file's fail-closed backend domain — a throwing
// definitive-field getter reads as the refusal, like the
// error field in isDefinitiveRefusalRecord above. The
// empty spellings stay lawful.
const hasDefinitiveBackendFields = (value) => {
    if (isDefinitiveRefusalRecord(value)) {
        return true;
    }
    if (value === null || (typeof value !== 'object' && typeof value !== 'function') || probeIsArray(value) === undefined) {
        return false;
    }
    try {
        const errors = value['errors'];
        return (errors !== undefined &&
            errors !== null &&
            errors !== '' &&
            errors !== false &&
            errors !== 0 &&
            !(probeIsArray(errors) === true && errors.length === 0));
    }
    catch {
        return true;
    }
};
// fix2415-fix2418 (HB-1015 addenda 138-141): a lawful
// backend answer array whose iterator method, iterator or
// next function carried a definitive field still drove
// the walk — the array itself was judged (fix2191/
// fix2192), its carriers were not. Acquisition judges
// each carrier before the first pull and pins the next
// function it judged, so a changing getter cannot swap
// in an unjudged one; a refused iterator is closed like
// any early walk exit. Steps judge in judgeIteratorStep.
const acquireJudgedIterator = (value, what) => {
    let iteratorMethod;
    try {
        iteratorMethod = value[Symbol.iterator];
    }
    catch {
        return fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
    }
    if (typeof iteratorMethod !== 'function') {
        return fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
    }
    if (hasDefinitiveBackendFields(iteratorMethod)) {
        fail('corrupt-record', `${what} iterator carried a definitive refusal record`, { what });
    }
    let iterator;
    try {
        iterator = iteratorMethod.call(value);
    }
    catch {
        return fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
    }
    if (iterator === null || (typeof iterator !== 'object' && typeof iterator !== 'function')) {
        return fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
    }
    if (hasDefinitiveBackendFields(iterator)) {
        closeIterator(iterator);
        fail('corrupt-record', `${what} iterator carried a definitive refusal record`, { what });
    }
    let nextMethod;
    try {
        nextMethod = iterator.next;
    }
    catch {
        closeIterator(iterator);
        return fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
    }
    if (typeof nextMethod !== 'function') {
        closeIterator(iterator);
        return fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
    }
    if (hasDefinitiveBackendFields(nextMethod)) {
        closeIterator(iterator);
        fail('corrupt-record', `${what} iterator next carried a definitive refusal record`, { what });
    }
    const judgedIterator = iterator;
    const judgedNext = nextMethod;
    return { iterator: judgedIterator, next: () => judgedNext.call(judgedIterator) };
};
const readJudgedThen = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return { kind: 'plain' };
    }
    const fieldsDefinitive = hasDefinitiveBackendFields(value);
    let then;
    try {
        then = value.then;
    }
    catch (error) {
        return { kind: 'unreadable', error, definitive: fieldsDefinitive };
    }
    if (typeof then !== 'function') {
        return { kind: 'plain' };
    }
    return {
        kind: 'thenable',
        then: then,
        definitive: fieldsDefinitive || hasDefinitiveBackendFields(then)
    };
};
const isDefinitiveThenableAnswer = (value) => {
    const judged = readJudgedThen(value);
    return judged.kind !== 'plain' && judged.definitive;
};
// The rejection a definitive answer layer settles with;
// each slot maps it to its own verdict (backend-failed
// in the funnel, drain-failed in the drain slot), the
// same verdict its error-only contrast already takes.
const DEFINITIVE_ANSWER = Symbol('definitive-answer');
const MAX_JUDGED_ADOPT_DEPTH = 64;
const adoptJudgedAnswer = (value, seen = new Set(), depth = 0) => new Promise((resolve, reject) => {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
        if (seen.has(value)) {
            reject(new TypeError('thenable adoption cycle detected'));
            return;
        }
        if (depth > MAX_JUDGED_ADOPT_DEPTH) {
            reject(new TypeError('thenable adoption chain exceeded the depth cap'));
            return;
        }
    }
    const judged = readJudgedThen(value);
    if (judged.kind === 'plain') {
        resolve(value);
        return;
    }
    if (judged.kind === 'unreadable') {
        reject(judged.definitive ? DEFINITIVE_ANSWER : judged.error);
        return;
    }
    seen.add(value);
    let callbackFired = false;
    let returned;
    try {
        returned = judged.then.call(value, (fulfilled) => {
            if (callbackFired) {
                return;
            }
            callbackFired = true;
            void adoptJudgedAnswer(fulfilled, seen, depth + 1).then((settled) => {
                if (judged.definitive) {
                    reject(DEFINITIVE_ANSWER);
                }
                else {
                    resolve(settled);
                }
            }, (error) => {
                reject(judged.definitive ? DEFINITIVE_ANSWER : error);
            });
        }, (error) => {
            if (callbackFired) {
                return;
            }
            callbackFired = true;
            reject(judged.definitive ? DEFINITIVE_ANSWER : error);
        });
    }
    catch (error) {
        // Native settlement locks in at the first
        // callback: a thenable that fulfilled and then
        // threw has fulfilled, and the throw is
        // discarded, like the kernel adoption.
        if (!callbackFired) {
            reject(judged.definitive ? DEFINITIVE_ANSWER : error);
            return;
        }
    }
    // Whatever then() handed back is settled and
    // swallowed so it cannot orphan a rejection.
    (0, thenable_js_1.settleThenable)(returned);
});
// fix2415-fix2418: a lawful step beside a definitive
// field is a refused walk, even a done step — the answer
// declared itself failed before the walk could stand on
// it. Judged before done/value are read.
const judgeIteratorStep = (step, what) => {
    if (hasDefinitiveBackendFields(step)) {
        fail('corrupt-record', `${what} iterator step carried a definitive refusal record`, { what });
    }
};
// fix2420 (HB-1015 addendum 142): a lawful listForTrim
// accept function beside a definitive field declared
// itself failed and must not choose trim victims; an
// error-only (non-function) accept took a raw TypeError
// at its first call. Both refuse corrupt-record at the
// head of each backend's listForTrim, before any backend
// call, so the trim deletes nothing from either.
const assertTrimAccept = (accept, what) => {
    if (typeof accept === 'function' && hasDefinitiveBackendFields(accept)) {
        fail('corrupt-record', `${what} trim accept carried a definitive refusal record`, { what });
    }
    if (typeof accept !== 'function' || !isLiveFunction(accept)) {
        fail('corrupt-record', `${what} trim accept must be a function`, { what });
    }
};
/**
 * HB-676 addendum 91: one wrap for every host-backend call. A
 * backend answering with a wrong-shaped value already took the
 * structured corrupt-record verdict, but a backend method that
 * threw synchronously or rejected with a plain Error escaped
 * load/save raw — a host branching on structured codes received
 * an unclassifiable Error indistinguishable from a programming
 * bug. KernelErrors pass through untouched (the backend's own
 * structured verdict); anything else becomes
 * `auth-state/backend-failed` carrying a sanitized reason. The
 * invoke thunk keeps a synchronous throw inside the wrap, and
 * the judged adoption keeps the HB-676 addenda 58/65/72
 * thenable settlement.
 */
/** HB-1043 addendum 12: default bound on one host-backend call. Mirrors the file-lock deadline — a legitimate backend call (a lock wait, a large file rewrite) settles well inside it, and a host with slower storage raises it through backendTimeoutMs. */
exports.DEFAULT_BACKEND_TIMEOUT_MS = 60_000;
const MAX_BACKEND_TIMER_MS = 2_147_483_647;
/** HB-1043 addendum 12: judge the backendTimeoutMs option — a safe integer within the timer domain, or the written default when absent. */
const resolveBackendTimeoutMs = (options) => {
    let raw;
    try {
        raw = options.backendTimeoutMs;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-backend-timeout', 'auth-state backendTimeoutMs could not be read');
    }
    if (raw === undefined) {
        return exports.DEFAULT_BACKEND_TIMEOUT_MS;
    }
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_BACKEND_TIMER_MS) {
        throw new errors_js_1.ConfigError('invalid-backend-timeout', `auth-state backendTimeoutMs must be an integer in 1..${MAX_BACKEND_TIMER_MS} when present`, {
            backendTimeoutMs: echoRejectedValue(raw)
        });
    }
    return raw;
};
/** HB-1043 addendum 38: the same timer domain binds a directly constructed backend store — the factory path validated it, the public constructors did not, so NaN/-5/1.5/0 clamped every backend call to ~1 ms and reported slow-but-lawful backends as failed. */
const assertBackendTimeoutMs = (backendTimeoutMs) => {
    if (typeof backendTimeoutMs !== 'number' || !Number.isSafeInteger(backendTimeoutMs) || backendTimeoutMs < 1 || backendTimeoutMs > MAX_BACKEND_TIMER_MS) {
        throw new errors_js_1.ConfigError('invalid-backend-timeout', `auth-state backendTimeoutMs must be an integer in 1..${MAX_BACKEND_TIMER_MS} when present`, {
            backendTimeoutMs: echoRejectedValue(backendTimeoutMs)
        });
    }
};
const trackBackendWrite = (tracker, raw) => {
    const settled = raw.then(() => undefined, () => undefined);
    tracker.pending.add(settled);
    void settled.then(() => {
        tracker.pending.delete(settled);
    });
};
/** Wait for every write registered so far to really settle (a snapshot: later writes are their own tails' charge). */
const drainBackendWrites = async (tracker) => {
    await Promise.all([...tracker.pending]);
};
const callBackend = async (operation, invoke, timeoutMs = exports.DEFAULT_BACKEND_TIMEOUT_MS, writeTracker) => {
    // HB-1043 addendum 12: the funnel's await is bounded. A
    // backend that never settles used to park its caller
    // forever — a creds load never answered, a save queue
    // stayed PENDING even after dispose(), clearAll never
    // settled. The race settles the call as a structured
    // backend-failed at the bound, so queues advance to
    // their next verdict; the timer is owned by the race
    // and cleared on settle, and the losing backend promise
    // keeps the race's handlers, so a late settlement is
    // never an orphan rejection.
    let timer;
    // HB-1043 addendum 40: the funnel's bound is an absolute
    // deadline from invocation — the post-race assimilation
    // below spends only what remains of it.
    // fix1331 (HB-1043 addendum 46): the assimilation deadline is monotonic — a wall-clock jump forward used to zero the remaining bound and fail a healthy assimilation, a jump backward stretched it (and past ~24.8 days overflowed the timer to 1 ms).
    const deadlineMs = performance.now() + timeoutMs;
    try {
        // HB-1043 addendum 24: the raw backend promise is
        // captured before the race so a write's real
        // settlement can be registered — the race alone
        // forgot the loser the moment the timer won.
        const answer = invoke();
        // fix2545-fix2549: the carrier verdict is snapshotted
        // BEFORE adoption — a custom thenable's then() runs
        // synchronously under adoption and can drop its own
        // definitive field before resolving, so a judgement
        // after adoption saw a clean carrier. The judged
        // adoption below re-judges every fulfilment layer
        // the same way before adopting it.
        const definitiveAnswer = isDefinitiveThenableAnswer(answer);
        const raw = adoptJudgedAnswer(answer);
        if (writeTracker !== undefined) {
            trackBackendWrite(writeTracker, raw);
        }
        // fix2475-fix2479: the answer carrier judges before
        // the race — a definitive Promise is a failed backend
        // call on the same backend-failed path a rejection
        // takes, for the host adapter and for every bundled
        // client (SQL/Mongo/Redis/object) riding this funnel.
        // The adopted raw settlement keeps handlers (and the
        // write tracker above), so a late landing is drained
        // and a late rejection never orphans.
        if (definitiveAnswer) {
            void raw.then(() => undefined, () => undefined);
            return fail('backend-failed', `the auth-state backend ${operation} answered a definitive refusal record`, { operation });
        }
        const settled = await Promise.race([
            raw.then((value) => ({ ok: true, value })),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
            })
        ]);
        if (!settled.ok) {
            return fail('backend-failed', `the auth-state backend ${operation} did not settle within ${timeoutMs}ms`, { operation, timeoutMs });
        }
        const result = settled.value;
        // HB-1004 addendum 214: returning the raw result from
        // this async function re-assimilates it — the return
        // resolution reads the value's `then` again, outside
        // this try. A backend answer revoked after adoption
        // (its `then` read cleanly while live) threw a raw
        // TypeError out of that second read, past the
        // backend-failed verdict below. Probe the answer's
        // readability here, inside the wrap: an answer that
        // cannot answer its own `then`/prototype is a failed
        // backend answer, and one revoked only after this
        // probe still meets the callers' shape probes.
        let resultThen;
        if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
            try {
                resultThen = result.then;
                Object.getPrototypeOf(result);
            }
            catch {
                return fail('backend-failed', `the auth-state backend ${operation} answered an unreadable value`, { operation });
            }
        }
        // HB-1004 addendum 264: the probe above is not the last
        // read — returning the raw result from this async
        // function re-assimilates it, reading `then` again
        // outside this try. An answer whose `then` read cleanly
        // for the probe but flipped (threw, or was revoked)
        // before that return assimilation escaped as a raw
        // TypeError past the backend-failed verdict. The
        // return assimilation is therefore judged here, in
        // the same synchronous stretch as the return itself:
        // a non-thenable answer is probed once more (the
        // assimilation's own read follows synchronously, so
        // no revocation can land between them, and one that
        // lands later still meets the callers' shape probes);
        // a thenable answer is assimilated inside the wrap
        // and its settled value probed the same way.
        if (typeof resultThen === 'function') {
            // HB-1043 addendum 40: this assimilation used to
            // await outside the race — an answer whose `then`
            // flipped to a never-settling function between
            // the race's read and this one hung the call
            // past the bound the funnel promises. Race it
            // against the same deadline; the losing
            // assimilation keeps its handlers through the
            // judged adoption, so a late settlement is never
            // an orphan rejection and a definitive carrier
            // surfacing only at this layer still refuses.
            const remainingMs = Math.min(deadlineMs - performance.now(), MAX_BACKEND_TIMER_MS);
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            const assimilation = await Promise.race([
                adoptJudgedAnswer(result).then((value) => ({ ok: true, value })),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve({ ok: false }), Math.max(remainingMs, 0));
                })
            ]);
            if (!assimilation.ok) {
                return fail('backend-failed', `the auth-state backend ${operation} did not settle within ${timeoutMs}ms`, { operation, timeoutMs });
            }
            const assimilated = assimilation.value;
            if (assimilated !== null && (typeof assimilated === 'object' || typeof assimilated === 'function')) {
                try {
                    void assimilated.then;
                    Object.getPrototypeOf(assimilated);
                }
                catch {
                    return fail('backend-failed', `the auth-state backend ${operation} answered an unreadable value`, { operation });
                }
            }
            return assimilated;
        }
        if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
            try {
                void result.then;
            }
            catch {
                return fail('backend-failed', `the auth-state backend ${operation} answered an unreadable value`, { operation });
            }
        }
        return result;
    }
    catch (err) {
        if (err === DEFINITIVE_ANSWER) {
            return fail('backend-failed', `the auth-state backend ${operation} answered a definitive refusal record`, { operation });
        }
        if (isKernelError(err)) {
            throw err;
        }
        return fail('backend-failed', `the auth-state backend ${operation} failed: ${(0, errors_js_1.safeErrorMessage)(err)}`, { operation });
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
// HB-1043 addendum 52: a multi-step backend walk (a document
// cursor, a SCAN cursor) runs under ONE absolute deadline from
// the walk's start — each step spends only what remains, the
// addendum-40 funnel pattern. Per-step bounds alone let a
// slow-drip server hold a walk for steps × latency with no
// total bound.
const walkStepTimeoutMs = (deadlineMs, operation, timeoutMs) => {
    const remainingMs = deadlineMs - performance.now();
    if (!(remainingMs > 0)) {
        fail('backend-failed', `the auth-state backend ${operation} walk did not settle within ${timeoutMs}ms`, { operation, timeoutMs });
    }
    return Math.max(1, Math.min(Math.ceil(remainingMs), MAX_BACKEND_TIMER_MS));
};
const isRecord = (value) => typeof value === 'object' && value !== null && probeIsArray(value) === false;
// HB-1015 addendum 84 (fix1977) + addendum 89 (fix1998): a
// write/drain acknowledgement is lawful only as void or a
// driver result object. Every primitive (false/null already
// judged, plus 0, '', 'ERR', true, NaN, symbols) and every
// array is a definitive non-acknowledgement, never proof the
// write landed or the drain waited the landing out.
// fix2085 (HB-1015 addendum 104): a result record can refuse
// in its own fields — acknowledged:false, or a non-empty
// error field, is the backend stating the write did not land,
// the same definitive refusal as a false/null ack. Only those
// definitive fields judge; per-dialect counts (changes,
// matchedCount, …) are never guessed at here, and an
// acknowledged:true or an empty/absent error stays lawful. A
// field read that throws proves nothing landed, so it refuses
// like the other definitive shapes.
const isLawfulAck = (ack) => {
    if (ack === undefined) {
        return true;
    }
    if (!isRecord(ack)) {
        return false;
    }
    try {
        if (ack['acknowledged'] === false) {
            return false;
        }
        const error = ack['error'];
        return error === undefined || error === null || error === '' || error === false;
    }
    catch {
        return false;
    }
};
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;
/** HB-974 addenda 7 + 19: epoch-millisecond ceiling (year 2100), mirroring the creds boundary. */
const MAX_EPOCH_MS = 4_102_444_800_000;
// HB-1004 addendum 69: Buffer.from(bytes) copies the CLAIMED
// length of a shadowed view, persisting bytes from outside it;
// new Uint8Array(bytes) copies the intrinsic view.
const encodeB64 = (bytes) => Buffer.from(new Uint8Array(bytes)).toString('base64');
const decodeB64 = (value, what) => {
    if (typeof value !== 'string' || !BASE64_SHAPE.test(value) || value.length % 4 !== 0) {
        fail('corrupt-record', `${what} is not valid base64 in the stored record`, { what });
    }
    const bytes = Buffer.from(value, 'base64');
    // HB-636 addendum 22: a stored record this store wrote
    // carries the canonical encoding — a padding-bits
    // variant decodes to the same bytes but is not a record
    // the writer could have produced, and two spellings of
    // one key must not both load as fact.
    if (bytes.toString('base64') !== value) {
        fail('corrupt-record', `${what} is not canonical base64 in the stored record`, { what });
    }
    return bytes;
};
// HB-1015 addendum 4: the load-side decode mirrors the save-side
// semantic caps. A stored record this store could never have
// written (1-byte key material, a 1.000-entry skipped/retired list,
// duplicate skipped iterations) used to load as a legitimate record
// and only fail — or silently reopen a replay hole — downstream.
const decodeB64Exact = (value, what, exactLength, publicKey = false) => {
    const bytes = decodeB64(value, what);
    if (bytes.length !== exactLength ||
        (publicKey && bytes[0] !== 0x05) ||
        (publicKey && isZeroPoint(bytes)) ||
        // HB-609 addendum 109: a non-canonical spelling
        // (u >= p) is the same point to the engine but a
        // different byte string to the pin and every
        // compare — the load side refuses it like the
        // small-order points, mirroring the other stores.
        (publicKey && !(0, signal_store_js_1.isCanonicalCurvePoint)(bytes.subarray(1))) ||
        (publicKey && (0, signal_store_js_1.isLowOrderCurvePoint)(bytes.subarray(1)))) {
        fail('corrupt-record', `${what} must be exactly ${exactLength} bytes${publicKey ? ' with the 0x05 public-key prefix and a non-zero curve point' : ''} in the stored record`, { what });
    }
    return bytes;
};
/** HB-974 addendum 16: the all-zero curve point (0x05 + 32 zero bytes) is not a public key. */
const isZeroPoint = (bytes) => {
    for (let index = 1; index < bytes.length; index += 1) {
        if (bytes[index] !== 0) {
            return false;
        }
    }
    return bytes.length > 1;
};
const reqStoredId = (value, what, min, max) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        fail('corrupt-record', `${what} must be an integer in [${min}, ${max}] in the stored record`, { what });
    }
    return value;
};
const reqStoredString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('corrupt-record', `${what} must be a non-empty string in the stored record`, { what });
    }
    return value;
};
// HB-625 addendum 10: save-boundary callers pass the field's real
// range (mirroring the provider's load guards and the in-memory
// store); load/decode callers keep the wide default so a stored
// record's diagnosis stays with the provider.
// HB-982 addendum 112: a rejected value echoed into an error
// message is capped like safeErrorMessage caps foreign error
// text — a 100.000-character rejected id used to ride whole
// into the message (and every log line printing it).
const echoRejectedValue = (value) => (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512);
const reqId = (value, what, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        fail('invalid-id', `${what} must be an integer in [${min}, ${max}], got ${echoRejectedValue(value)}`, { what });
    }
    return value;
};
/**
 * HB-1015 addendum 5: a pre-key id recovered from a store key
 * suffix is an id only when the suffix round-trips canonically
 * inside the minted range [1, 0x7fffffff]. A foreign suffix of 0,
 * 2147483648, or 007 used to enumerate as an id the save side
 * refuses — the oversized signed id won "newest" and wedged
 * every bundle, and 007 duplicated id 7 in the count.
 */
const canonicalPreKeyIdSuffix = (suffix) => {
    if (!/^\d+$/.test(suffix)) {
        return undefined;
    }
    const id = Number(suffix);
    return Number.isSafeInteger(id) && id >= 1 && id <= 0x7fffffff && String(id) === suffix ? id : undefined;
};
const parseJsonRecord = (text, what) => {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        fail('corrupt-record', `${what} is not valid JSON in the store`, { what });
    }
    if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(text)) {
        fail('corrupt-record', `${what} carries a duplicate JSON key in the store`, { what });
    }
    if (!isRecord(parsed)) {
        fail('corrupt-record', `${what} must be a JSON object in the store`, { what });
    }
    return parsed;
};
/**
 * HB-1015 addendum 29: a stored record's key set is
 * closed — every record this store decodes was written by
 * this store's own encoders, whose key sets are fixed. A
 * record carrying an unknown key (a typo'd `mee`, a
 * `pairingCod` that demotes a placeholder defence, a
 * foreign field) is corrupt by construction; tolerating
 * it read the record as a different one and the foreign
 * field vanished on the next save.
 */
const assertStoredRecordKeys = (record, allowed, what) => {
    for (const recordKey of Object.keys(record)) {
        if (!allowed.has(recordKey)) {
            fail('corrupt-record', `${what} carries an unknown key "${echoRejectedValue(recordKey)}" in the stored record`, { what });
        }
    }
};
/**
 * HB-729 addendum 29: the save-side mirror of the closed
 * key set — a record handed to a save with an unknown key
 * (a typo'd field, a foreign annotation) used to have that
 * key silently dropped by the encoder, so the save
 * resolved as though the whole record landed. The save
 * refuses instead, under its own verdict code.
 */
const assertSaveRecordKeys = (record, allowed, what, code) => {
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail(code, `${what} could not be read (an accessor threw)`);
    }
    for (const recordKey of keys) {
        if (!allowed.has(recordKey)) {
            fail(code, `${what} carries an unknown key "${echoRejectedValue(recordKey)}"`, { what });
        }
    }
};
const SENDER_KEY_STATE_SAVE_KEYS = new Set([
    'keyId',
    'iteration',
    'chainKey',
    'signingPublicKey',
    'skippedMessageKeys',
    'skippedEvictedThrough',
    'skippedEvictedRanges',
    'signingPrivateKey',
    'distributionMessage'
]);
const EVICTED_RANGE_SAVE_KEYS = new Set(['from', 'through']);
/** HB-627 addenda 19/20: validate one evicted-ranges list at a save boundary. */
const validateEvictedRanges = (raw, what, maxThrough) => {
    if (probeIsArray(raw) !== true) {
        fail('invalid-record', `${what} must be an array of evicted ranges`);
    }
    // fix2353/fix2354 (HB-625 addenda 39/40): a lawful
    // evicted-ranges array beside a definitive field is a
    // refused save, never ranges to persist.
    if (hasDefinitiveSaveMaterialFields(raw)) {
        fail('invalid-record', `${what} carried a definitive refusal record`, { what });
    }
    const validated = [];
    let previousThrough = -1;
    try {
        for (const entry of raw) {
            if (validated.length >= signal_store_js_1.MAX_EVICTED_RANGES) {
                fail('invalid-record', `${what} exceed the written range cap`);
            }
            if (!isRecord(entry)) {
                fail('invalid-record', `${what} entries must be objects`);
            }
            const rangeRecord = entry;
            assertSaveRecordKeys(rangeRecord, EVICTED_RANGE_SAVE_KEYS, `${what} entry`, 'invalid-record');
            const from = reqId(rangeRecord['from'], `${what} range start`, 0, maxThrough);
            const through = reqId(rangeRecord['through'], `${what} range end`, 0, maxThrough);
            if (from > through || from <= previousThrough) {
                fail('invalid-record', `${what} are not sorted evicted ranges`);
            }
            previousThrough = through;
            validated.push({ from, through });
        }
    }
    catch (error) {
        if (isKernelError(error))
            throw error;
        fail('invalid-record', `${what} could not be read (an accessor threw)`);
    }
    return validated;
};
/** HB-627 addenda 19/20: decode one stored evicted-ranges list. */
const decodeEvictedRanges = (raw, what, maxThrough) => {
    if (!Array.isArray(raw)) {
        fail('corrupt-record', `${what} must be a JSON array of evicted ranges`);
    }
    const decoded = [];
    let previousThrough = -1;
    for (const entry of raw) {
        // HB-982 addendum 155: count while iterating —
        // the length check alone let a hostile iterator
        // yield past the cap unbounded.
        if (decoded.length >= signal_store_js_1.MAX_EVICTED_RANGES) {
            fail('corrupt-record', `${what} exceed the written range cap`);
        }
        if (!isRecord(entry)) {
            fail('corrupt-record', `${what} entries must be objects`);
        }
        const rangeRecord = entry;
        assertStoredRecordKeys(rangeRecord, EVICTED_RANGE_SAVE_KEYS, `${what} entry`);
        const from = reqStoredId(rangeRecord['from'], `${what} range start`, 0, maxThrough);
        const through = reqStoredId(rangeRecord['through'], `${what} range end`, 0, maxThrough);
        if (from > through || from <= previousThrough) {
            fail('corrupt-record', `${what} are not sorted evicted ranges`);
        }
        previousThrough = through;
        decoded.push({ from, through });
    }
    return decoded;
};
// HB-729 addendum 34: the save-side closed key sets for
// identity/pre-key records — the encoders below read the
// known fields only, so an unknown key used to vanish
// while the save resolved.
const IDENTITY_SAVE_KEYS = new Set(['publicKey', 'privateKey']);
const KEY_PAIR_SAVE_KEYS = new Set(['publicKey', 'privateKey']);
const PRE_KEY_SAVE_KEYS = new Set(['keyId', 'keyPair']);
const SIGNED_PRE_KEY_SAVE_KEYS = new Set(['keyId', 'keyPair', 'signature']);
const SKIPPED_ENTRY_SAVE_KEYS = new Set(['iteration', 'messageKey']);
const HOLDERS_SAVE_KEYS = new Set(['keyId', 'holders', 'previousHolders', 'holderAccounts']);
const TOMBSTONE_SAVE_KEYS = new Set(['chainId', 'evictedThrough', 'wholeChain', 'evictedRanges']);
const PAIRING_WINDOW_SAVE_KEYS = new Set(['attempts', 'windowStartedAt']);
/**
 * HB-627 addendum 22: the tombstone chainId domain the
 * memory store enforces (canonical base64 of a 33-byte
 * 0x05-prefixed, canonical, non-low-order public key) —
 * the adapter accepted any short string, storing entries
 * no chain lookup can ever name.
 */
const assertCanonicalTombstoneChainId = (chainId, code) => {
    const chainKeyBytes = Buffer.from(chainId, 'base64');
    if (chainKeyBytes.toString('base64') !== chainId ||
        chainKeyBytes.length !== 33 ||
        chainKeyBytes[0] !== 0x05 ||
        !(0, signal_store_js_1.isCanonicalCurvePoint)(new Uint8Array(chainKeyBytes.subarray(1, 33))) ||
        (0, signal_store_js_1.isLowOrderCurvePoint)(new Uint8Array(chainKeyBytes.subarray(1, 33)))) {
        fail(code, 'a session prune tombstone chainId is not the canonical base64 encoding of a public key');
    }
};
// ---- the key/value contract ---------------------------------------------------
/** Largest single stored value (characters); auth records are keys and small blobs, never bulk data. */
const MAX_VALUE_LENGTH = 8 * 1024 * 1024;
// HB-1059 addendum 1: per-collection write-queue depth cap,
// mirroring the apply queue's MAX_APPLY_QUEUE_DEPTH (500).
// HB-1059 addendum 5: the same depth caps
// SingleFileKeyValueStore's own write chain.
const MAX_SERIALIZE_QUEUE_DEPTH = 500;
/** Largest store key (characters); keys embed addresses and state keys, which are short by construction. */
const MAX_KEY_LENGTH = 1024;
/** HB-625 addendum 23: the MySQL utf8mb4 primary-key ceiling in characters (3072 bytes / 4). */
const MYSQL_MAX_KEY_LENGTH = 768;
/**
 * Largest backend key enumeration one list/clear sweep will walk
 * (HB-982 addendum 26): every signal collection this adapter keeps
 * is capped in the low thousands, so a backend answering past this
 * bound is corrupt or foreign — refuse instead of reading its whole
 * answer element by element. Mirrors the file backend's entry cap.
 */
const MAX_BACKEND_KEY_ENUMERATION = 50_000;
/**
 * HB-982 addendum 91: hard bound on rows one SQL list walk will
 * step over, foreign rows included. The enumeration cap above
 * counts only rows carrying the requested prefix (foreign rows
 * in a shared table must not wedge the list), so the walk
 * itself needs its own termination bound against a client
 * answering an endless row stream — the prefix filter runs in
 * the query, so a conforming database never returns foreign
 * rows for this bound to count.
 */
const MAX_SQL_LIST_WALK = MAX_BACKEND_KEY_ENUMERATION * 20;
/**
 * HB-982 addendum 94: the Mongo list walk splits the same way
 * (see MAX_SQL_LIST_WALK) — this bound counts every document
 * stepped over, foreign documents included, while the
 * enumeration cap counts only documents carrying the requested
 * prefix. The prefix filter rides in the query, so a conforming
 * driver never returns foreign documents for this bound to
 * count; a legacy adapter ignoring the filter is stepped over,
 * not wedged on.
 */
const MAX_MONGO_LIST_WALK = MAX_BACKEND_KEY_ENUMERATION * 20;
// HB-625 addendum 13 / HB-1018 addendum 26: whitespace or a C0/DEL
// control ANYWHERE in a key (padded, internal, embedded) persists a
// ghost slot no real peer lookup can ever name. The write-side key
// guard and the backend-return cap check share this alphabet, so a
// control-bearing key can neither be written nor surface verbatim
// from a backend list as a peer address.
const KEY_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const checkKey = (key) => {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || KEY_FORBIDDEN_CHARS.test(key)) {
        fail('invalid-key', 'a store key must be a non-empty string without whitespace or control characters, within the length cap', { length: typeof key === 'string' ? key.length : -1 });
    }
};
/**
 * HB-1015 addendum 9: `list(prefix)` takes the same key-domain
 * guard as get/set/delete — a non-string prefix was coerced by
 * startsWith/template interpolation (list(undefined) matched
 * 'undefinedX') or threw a raw TypeError (Symbol, the redis
 * replace). An empty prefix stays valid: it lists everything.
 */
const checkListPrefix = (prefix) => {
    // HB-1015 addendum 39: the charset half of the key
    // guard was missing here — a NUL/lone-surrogate/space
    // prefix resolved (empty) while get() refused the
    // same spelling, and the NUL rode verbatim into the
    // Mongo filter and the SQL LIKE parameter. A prefix
    // is a key prefix: it carries the key alphabet. The
    // empty prefix stays valid.
    if (typeof prefix !== 'string' || prefix.length > MAX_KEY_LENGTH || KEY_FORBIDDEN_CHARS.test(prefix)) {
        fail('invalid-key', 'a store list prefix must be a string without whitespace or control characters, within the length cap', { length: typeof prefix === 'string' ? prefix.length : -1 });
    }
};
/**
 * HB-625 addendum 16: remove/load identifiers carry the save-side
 * guard. Template-coercing a non-string identifier deleted (or
 * read) the real record named by its string form — removeSession(42)
 * removed session '42', removePeerIdentity(true) removed pin
 * 'true', and a Symbol threw a raw TypeError with no code.
 */
const checkValue = (value) => {
    // HB-1018 addendum 57: a value carrying a lone surrogate is
    // not text any backend can store faithfully — UTF-8 backends
    // mangle it to U+FFFD on write, so the record read back is
    // not the record saved. Refuse it at the write boundary,
    // like the key guard refuses it in keys.
    if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH || (0, safe_render_js_1.hasLoneSurrogate)(value)) {
        fail('invalid-value', 'a store value must be a well-formed string within the length cap', { length: typeof value === 'string' ? value.length : -1 });
    }
};
// HB-1015: a backend's RETURN values are untrusted input exactly
// like its stored records. A host client answering a non-string
// value, a null row/document, or a non-string key used to leak
// verbatim through get/loadSession or throw a raw TypeError out of
// list — validate the shape at the boundary and refuse with the
// same structured corrupt-record error the decode paths use. The
// key list is snapshotted element by element so a getter element
// cannot change between validation and use.
const checkBackendValue = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string') {
        fail('corrupt-record', `${what} must be a string or undefined`, { what });
    }
    // HB-1015 addendum 3: the write-side value ceiling binds the
    // return side too — a foreign or corrupt entry past 8 MiB is a
    // record this store could never have written, and loading it
    // whole re-parses megabytes on every read.
    if (value.length > MAX_VALUE_LENGTH) {
        fail('corrupt-record', `${what} exceeds the stored-value length cap`, {
            what,
            length: value.length
        });
    }
    // HB-1018 addendum 57: the write-side well-formedness bound
    // binds the return side too — a stored value carrying a lone
    // surrogate could never have been written through checkValue.
    if ((0, safe_render_js_1.hasLoneSurrogate)(value)) {
        fail('corrupt-record', `${what} is not well-formed text`, { what });
    }
    return value;
};
/**
 * Shape-only snapshot of a backend key list (array of strings,
 * deduped). Split from the cap check below (HB-1015 addendum 3)
 * so callers can first narrow to the keys that are actually
 * theirs — a foreign over-cap key in another namespace must not
 * refuse a list, and clearAll must be able to isolate one
 * undeletable key instead of wedging on it.
 */
const snapshotBackendKeys = (value, what) => {
    // HB-1004 addendum 214: the shape probe is guarded — a
    // revoked Proxy answer threw a raw TypeError here instead
    // of the corrupt-record verdict.
    if (probeIsArray(value) !== true) {
        fail('corrupt-record', `${what} must be an array of key strings`, { what });
    }
    // fix2191 (HB-1015 addendum 120): lawful keys beside a
    // definitive field on the list array itself are still a
    // refused listing — the sweep/enumeration it drives must
    // not stand on an answer its owner declared failed.
    if (isDefinitiveRefusalRecord(value)) {
        fail('corrupt-record', `${what} carried a definitive refusal record`, { what });
    }
    const keys = [];
    const seen = new Set();
    let enumerated = 0;
    // HB-1004 addendum 146: a throwing element/iterator getter
    // in the backend's answer takes the corrupt-record verdict.
    // HB-1004 addendum 153: the iterator ACQUISITION takes the
    // same verdict — only next() was guarded, so a throwing
    // Symbol.iterator getter (or a step that is not an object)
    // escaped raw past the verdict the comment promised.
    const { iterator: iterator, next: iteratorNext } = acquireJudgedIterator(value, what);
    let walkFinished = false;
    try {
        for (;;) {
            let step = { done: true, value: undefined };
            let entry;
            try {
                step = iteratorNext();
                if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                    fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
                }
                judgeIteratorStep(step, what);
                // HB-676 addendum 107: IteratorResult.done is a
                // boolean in the contract. A present non-boolean
                // (done: 1) is a malformed listing, not a finished
                // one — walking past it silently dropped the
                // entries behind it from clear/trim accounting.
                const stepDone = step.done;
                if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                    fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
                }
                if (stepDone === true) {
                    walkFinished = true;
                    break;
                }
                entry = step.value;
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
            }
            // HB-982 addendum 26: bound the walk itself — dedup kept the
            // result at one key while 20.000 duplicates were all read.
            enumerated += 1;
            if (enumerated > MAX_BACKEND_KEY_ENUMERATION) {
                fail('corrupt-record', `${what} enumerates more than ${MAX_BACKEND_KEY_ENUMERATION} keys`, { what });
            }
            if (typeof entry !== 'string') {
                fail('corrupt-record', `${what} must be an array of key strings`, { what });
            }
            // HB-1015 addendum 2: a backend answering the same key
            // twice duplicated ids/addresses downstream and made
            // clearAll delete one key repeatedly — first wins.
            if (!seen.has(entry)) {
                seen.add(entry);
                keys.push(entry);
            }
        }
    }
    finally {
        if (!walkFinished) {
            closeIterator(iterator);
        }
    }
    return keys;
};
/**
 * HB-1015 addendum 3: the write-side key ceiling (non-empty, no
 * NUL, <= MAX_KEY_LENGTH) binds keys a backend RETURNS too. A
 * returned key past the cap could never be deleted through the
 * backend's own checkKey, and a NUL-bearing session key surfaced
 * verbatim as a peer address. `maxLength` exists for the redis
 * backend, whose returned keys still carry its own prefix.
 */
const assertBackendKeyCaps = (keys, what, maxLength = MAX_KEY_LENGTH) => {
    for (const entry of keys) {
        if (entry.length === 0 || entry.length > maxLength || KEY_FORBIDDEN_CHARS.test(entry)) {
            fail('corrupt-record', `${what} holds a key outside the store key cap`, {
                what,
                length: entry.length
            });
        }
    }
    return keys;
};
const checkBackendKeys = (value, what, maxLength = MAX_KEY_LENGTH) => assertBackendKeyCaps(snapshotBackendKeys(value, what), what, maxLength);
/** HB-725 addendum 5: entries one bounded trim walk will step over, foreign and malformed included. */
const MAX_TRIM_WALK = 1_000_000;
/** HB-725 addendum 7: victims one save's trim will read and delete at most — the trim converges across saves, so one save over a flooded collection no longer pays the whole excess sequentially before resolving. */
const MAX_TRIM_VICTIMS_PER_SAVE = 1_000;
/** fix2088 (HB-982 addendum 245): aggregate character budget for the victim value reads one trim pays for eviction fingerprints — the per-victim cap alone let one save read, retain and hash up to 1.000 victims at the 8 MiB value cap. Past the budget the remaining victims' fingerprints are skipped, degrading their rescue judgement like an unreadable victim. */
const MAX_TRIM_VICTIM_READ_CHARS = 32 * 1024 * 1024;
/**
 * HB-725 addendum 5: the cap trim's bounded key snapshot.
 * snapshotBackendKeys refuses the WHOLE list past its
 * 50.000-entry walk cap, and enforceCap swallowed that
 * refusal — a collection grown past 50.000 keys under one
 * prefix (a foreign writer, a pre-cap legacy store) could
 * never be trimmed again and grew without bound. This
 * walk is bounded in work instead of all-or-nothing: it
 * steps over at most MAX_TRIM_WALK entries, counts every
 * key the caller's accept predicate admits, and collects
 * at most MAX_BACKEND_KEY_ENUMERATION of them as victim
 * candidates. The trim then removes the counted excess
 * from the collected subset; a remainder past the subset
 * is trimmed by the next save. Non-string entries are
 * stepped over like foreign keys (they name no record of
 * this store); a malformed iterator still refuses, like
 * snapshotBackendKeys.
 */
const snapshotBackendKeysBounded = (value, what, accept) => {
    if (probeIsArray(value) !== true) {
        fail('corrupt-record', `${what} must be an array of key strings`, { what });
    }
    // fix2191 (HB-1015 addendum 120): see snapshotBackendKeys
    // — a definitive field on the trim list array refuses the
    // listing before any victim is chosen from it. This also
    // judges the object-storage trim walk (fix2192).
    if (isDefinitiveRefusalRecord(value)) {
        fail('corrupt-record', `${what} carried a definitive refusal record`, { what });
    }
    const keys = [];
    const seen = new Set();
    let acceptedTotal = 0;
    let walked = 0;
    let truncated = false;
    const { iterator: iterator, next: iteratorNext } = acquireJudgedIterator(value, what);
    let walkFinished = false;
    try {
        for (;;) {
            let step = { done: true, value: undefined };
            let entry;
            try {
                step = iteratorNext();
                if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                    fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
                }
                judgeIteratorStep(step, what);
                const stepDone = step.done;
                if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                    fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
                }
                if (stepDone === true) {
                    walkFinished = true;
                    break;
                }
                entry = step.value;
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
            }
            walked += 1;
            if (walked > MAX_TRIM_WALK) {
                truncated = true;
                break;
            }
            if (typeof entry !== 'string' || seen.has(entry)) {
                continue;
            }
            seen.add(entry);
            if (!accept(entry)) {
                continue;
            }
            acceptedTotal += 1;
            if (keys.length < MAX_BACKEND_KEY_ENUMERATION) {
                keys.push(entry);
            }
            else {
                truncated = true;
            }
        }
    }
    finally {
        if (!walkFinished) {
            closeIterator(iterator);
        }
    }
    return { keys, acceptedTotal, truncated };
};
/**
 * HB-725 addendum 9: judge a backend's trim listing like
 * the bounded snapshot judges a raw list — collected keys
 * are deduped, each must pass the same accept predicate
 * the backend counted with, and the counted total must
 * cohere with the collected subset (a complete walk
 * counts exactly what it collected).
 */
const validateTrimListing = (value, what, accept) => {
    if (!isRecord(value)) {
        fail('corrupt-record', `${what} trim listing must be a record`, { what });
    }
    // fix2155 (HB-1015 addendum 115): a lawful listing beside
    // a definitive field on the listing record is a refused
    // listing — enforceCap swallows this verdict like a
    // malformed listing, so no victim is deleted from it.
    if (isDefinitiveRefusalRecord(value)) {
        fail('corrupt-record', `${what} trim listing carried a definitive refusal record`, { what });
    }
    const listing = value;
    let keysRaw;
    let acceptedTotal;
    let truncated;
    try {
        keysRaw = listing['keys'];
        acceptedTotal = listing['acceptedTotal'];
        truncated = listing['truncated'];
    }
    catch {
        fail('corrupt-record', `${what} trim listing could not be read (an accessor threw)`, { what });
    }
    if (probeIsArray(keysRaw) !== true ||
        typeof acceptedTotal !== 'number' ||
        !Number.isSafeInteger(acceptedTotal) ||
        acceptedTotal < 0 ||
        typeof truncated !== 'boolean') {
        fail('corrupt-record', `${what} trim listing is malformed`, { what });
    }
    // fix2193 (HB-1015 addendum 122): the nested keys array
    // judges like the listing record (fix2155) — a definitive
    // field on it refuses the listing, so the trim deletes
    // no victim from an array its owner declared refused.
    if (isDefinitiveRefusalRecord(keysRaw)) {
        fail('corrupt-record', `${what} trim listing keys carried a definitive refusal record`, { what });
    }
    const keys = [];
    const seen = new Set();
    const { iterator: iterator, next: iteratorNext } = acquireJudgedIterator(keysRaw, `${what} trim listing`);
    let walkFinished = false;
    try {
        for (;;) {
            let step = { done: true, value: undefined };
            let entry;
            try {
                step = iteratorNext();
                if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                    fail('corrupt-record', `${what} trim listing could not be read (an accessor threw)`, { what });
                }
                judgeIteratorStep(step, `${what} trim listing`);
                const stepDone = step.done;
                if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                    fail('corrupt-record', `${what} trim listing could not be read (an accessor threw)`, { what });
                }
                if (stepDone === true) {
                    walkFinished = true;
                    break;
                }
                entry = step.value;
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('corrupt-record', `${what} trim listing could not be read (an accessor threw)`, { what });
            }
            if (typeof entry !== 'string' || seen.has(entry) || !accept(entry)) {
                fail('corrupt-record', `${what} trim listing holds a key outside the trim subset`, { what });
            }
            seen.add(entry);
            keys.push(entry);
            if (keys.length > MAX_BACKEND_KEY_ENUMERATION) {
                fail('corrupt-record', `${what} trim listing collects more than ${MAX_BACKEND_KEY_ENUMERATION} keys`, { what });
            }
        }
    }
    finally {
        if (!walkFinished) {
            closeIterator(iterator);
        }
    }
    if (acceptedTotal < keys.length || (truncated === false && acceptedTotal !== keys.length)) {
        fail('corrupt-record', `${what} trim listing total does not cohere with its collected keys`, { what });
    }
    return { keys, acceptedTotal: acceptedTotal, truncated: truncated };
};
/**
 * HB-1015 addendum 36: the enumeration snapshot. The
 * strict snapshotBackendKeys vetoed the WHOLE list past
 * 50.000 RAW entries — duplicates and foreign keys
 * counted before any narrowing — so a namespace flooded
 * past that by a foreign writer wedged every enumeration
 * (peerIdentityIds, the reseed sweeps, the current
 * signed-pre-key lookup) forever while per-id loads and
 * the subset trim kept working. This walk dedupes before
 * counting and counts only keys the caller's accept
 * predicate admits; its work bound is the trim walk's
 * MAX_TRIM_WALK stepped entries, past which the
 * enumeration refuses structured (an enumeration cannot
 * converge across calls the way a trim does, so a silent
 * subset would lie about the collection). A malformed
 * list itself (non-string entries, a broken iterator)
 * keeps the strict corrupt-record verdict.
 */
const snapshotBackendKeysForEnumeration = (value, what, accept) => {
    if (probeIsArray(value) !== true) {
        fail('corrupt-record', `${what} must be an array of key strings`, { what });
    }
    // fix2191 (HB-1015 addendum 120): see snapshotBackendKeys
    // — a definitive field on the enumeration list array
    // refuses it whole. This also judges the redis KEYS and
    // object-storage list answers (fix2192).
    if (isDefinitiveRefusalRecord(value)) {
        fail('corrupt-record', `${what} carried a definitive refusal record`, { what });
    }
    const keys = [];
    const seen = new Set();
    let walked = 0;
    const { iterator: iterator, next: iteratorNext } = acquireJudgedIterator(value, what);
    let walkFinished = false;
    try {
        for (;;) {
            let step = { done: true, value: undefined };
            let entry;
            try {
                step = iteratorNext();
                if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                    fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
                }
                judgeIteratorStep(step, what);
                const stepDone = step.done;
                if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                    fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
                }
                if (stepDone === true) {
                    walkFinished = true;
                    break;
                }
                entry = step.value;
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('corrupt-record', `${what} could not be read (an accessor threw)`, { what });
            }
            walked += 1;
            if (walked > MAX_TRIM_WALK) {
                fail('corrupt-record', `${what} enumerates more than ${MAX_TRIM_WALK} entries`, { what });
            }
            if (typeof entry !== 'string') {
                fail('corrupt-record', `${what} must be an array of key strings`, { what });
            }
            if (seen.has(entry)) {
                continue;
            }
            seen.add(entry);
            if (accept(entry)) {
                keys.push(entry);
            }
        }
    }
    finally {
        if (!walkFinished) {
            closeIterator(iterator);
        }
    }
    return keys;
};
/** In-tree in-memory AuthKeyValueStore: the reference backend and the one tests diff the others against. */
class MemoryAuthKeyValueStore {
    entries = new Map();
    async get(key) {
        checkKey(key);
        return this.entries.get(key);
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        // HB-982 addendum 159: the entry ceiling every sibling
        // backend enforces (the file backend's 50.000, the
        // adapter's enumeration cap) binds here too — without
        // it this reference backend grew without bound and
        // every list copied the whole key set before the
        // adapter's walk cap could judge it. Overwriting an
        // existing entry at the ceiling stays lawful.
        if (!this.entries.has(key) && this.entries.size >= MAX_BACKEND_KEY_ENUMERATION) {
            fail('corrupt-record', `the in-memory auth store holds at most ${MAX_BACKEND_KEY_ENUMERATION} entries`, {
                entries: this.entries.size
            });
        }
        this.entries.set(key, value);
    }
    async delete(key) {
        checkKey(key);
        this.entries.delete(key);
    }
    async list(prefix) {
        checkListPrefix(prefix);
        // HB-982 addendum 159: one bounded pass over the key
        // set instead of spreading it whole first. The walk
        // does not refuse past the enumeration ceiling: the
        // set ceiling stops this backend growing there, but a
        // foreign-flooded store must stay listable or the
        // adapter trim (HB-725 addendum 5) could never shrink
        // it back under its caps.
        const keys = [];
        for (const key of this.entries.keys()) {
            if (key.startsWith(prefix)) {
                keys.push(key);
            }
        }
        return keys;
    }
}
exports.MemoryAuthKeyValueStore = MemoryAuthKeyValueStore;
// ---- credential / record codecs ----------------------------------------------
// HB-1004 addendum 153: read one host credentials field,
// converting a throwing getter into this surface's
// invalid-credentials verdict (the creds hostRead discipline).
const credHostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return fail('invalid-credentials', 'credentials could not be read (an accessor threw)');
    }
};
const credentialsToRawView = (creds) => {
    // HB-729 addendum 19: an unknown key on the
    // credentials object is refused before the raw view
    // rebuilds the record from known fields — a typo'd
    // optional field used to vanish in that rebuild while
    // the save resolved as if the identity had landed
    // whole (the MemoryCredsStore twin of this check).
    if (creds && typeof creds === 'object' && probeIsArray(creds) === false) {
        const CREDENTIAL_KEYS = new Set([
            'identityKey',
            'noiseKey',
            'registrationId',
            'me',
            'advSecretKey',
            'accountDetails',
            'pairingCode',
            'pairingEphemeralKeyPair',
            'pairingCodeRef',
            'pairingCodeGeneratedAt',
            'lastAccountSyncTimestamp',
            'lastPropHash',
            'appStateSyncKeys',
            'appStateCollections',
            'companionEncStatic'
        ]);
        for (const credsKey of credHostRead(() => Object.keys(creds))) {
            if (!CREDENTIAL_KEYS.has(credsKey)) {
                fail('invalid-credentials', `credentials carry an unknown key "${echoRejectedValue(credsKey)}"`);
            }
        }
    }
    // HB-1004 add. 22/39: read each pair and field exactly once.
    // Guarding one read of identityKey/noiseKey/
    // pairingEphemeralKeyPair and dereferencing a later read let a
    // getter returning a pair then null throw a raw TypeError past
    // this structured guard.
    // HB-1004 addendum 153: the reads themselves are guarded —
    // a throwing identityKey/ephemeral getter escaped raw.
    const identityKey = credHostRead(() => (creds && typeof creds === 'object' && !Array.isArray(creds) ? creds.identityKey : undefined));
    const noiseKey = credHostRead(() => (creds && typeof creds === 'object' && !Array.isArray(creds) ? creds.noiseKey : undefined));
    // HB-1004 addendum 214: the pair shape probes are guarded
    // — a revoked Proxy pair threw a raw TypeError here
    // instead of the invalid-credentials verdict.
    if (!identityKey ||
        typeof identityKey !== 'object' ||
        probeIsArray(identityKey) !== false ||
        !noiseKey ||
        typeof noiseKey !== 'object' ||
        probeIsArray(noiseKey) !== false) {
        fail('invalid-credentials', 'cannot save credentials without identityKey and noiseKey pairs');
    }
    // HB-729 addendum 19: the pair records' key sets are
    // closed too — a foreign key beside the pair halves
    // was dropped by the rebuild below.
    for (const pairValue of [identityKey, noiseKey]) {
        for (const pairKey of credHostRead(() => Object.keys(pairValue))) {
            if (pairKey !== 'publicKey' && pairKey !== 'privateKey') {
                fail('invalid-credentials', 'a credentials key pair carries an unknown key');
            }
        }
    }
    const identity = identityKey;
    const noise = noiseKey;
    const identityPublic = credHostRead(() => identity.publicKey);
    const identityPrivate = credHostRead(() => identity.privateKey);
    const noisePublic = credHostRead(() => noise.publicKey);
    const noisePrivate = credHostRead(() => noise.privateKey);
    const registrationId = credHostRead(() => creds.registrationId);
    const me = credHostRead(() => creds.me);
    const advSecretKey = credHostRead(() => creds.advSecretKey);
    const accountDetails = credHostRead(() => creds.accountDetails);
    const pairingCode = credHostRead(() => creds.pairingCode);
    const pairingEphemeralKeyPair = credHostRead(() => creds.pairingEphemeralKeyPair);
    const pairingCodeRef = credHostRead(() => creds.pairingCodeRef);
    const pairingCodeGeneratedAt = credHostRead(() => creds.pairingCodeGeneratedAt);
    // HB-1035 addendum 7: the session-sync marks travel with the
    // creds — dropping them here defeated the add. 6 dirty-clean
    // and props-hash echo on every restart for adapter-backed
    // stores (the dirty mark looked perpetually first-seen).
    const lastAccountSyncTimestamp = credHostRead(() => creds.lastAccountSyncTimestamp);
    const lastPropHash = credHostRead(() => creds.lastPropHash);
    // HB-1035 addendum 14: the app-state records travel with the
    // creds — dropping them here would lose every shared key
    // and collection version on the first adapter save.
    const appStateSyncKeys = credHostRead(() => creds.appStateSyncKeys);
    const appStateCollections = credHostRead(() => creds.appStateCollections);
    const companionEncStatic = credHostRead(() => creds.companionEncStatic);
    // HB-975 addendum 52: a present non-record ephemeral
    // (a property-carrying array above all) is refused
    // before its fields are read — rebuilding a plain
    // object from an array's fields laundered the shape
    // snapshotCredentials rejects into a persisted pair,
    // the same divergence MemoryCredsStore.save carried.
    if (pairingEphemeralKeyPair !== undefined && !isRecord(pairingEphemeralKeyPair)) {
        fail('invalid-credentials', 'credentials.pairingEphemeralKeyPair must be a key pair of 32-byte arrays');
    }
    if (pairingEphemeralKeyPair !== undefined) {
        for (const pairKey of credHostRead(() => Object.keys(pairingEphemeralKeyPair))) {
            if (pairKey !== 'publicKey' && pairKey !== 'privateKey') {
                fail('invalid-credentials', 'a credentials key pair carries an unknown key');
            }
        }
    }
    const ephemeralPublic = credHostRead(() => (pairingEphemeralKeyPair ? pairingEphemeralKeyPair.publicKey : undefined));
    const ephemeralPrivate = credHostRead(() => (pairingEphemeralKeyPair ? pairingEphemeralKeyPair.privateKey : undefined));
    // HB-975 addendum 15: presence is `!== undefined`, never
    // truthiness — falsy-but-present optional fields reach the
    // normalization boundary and fail there instead of vanishing.
    return {
        identityKey: { public: identityPublic, private: identityPrivate },
        noiseKey: { public: noisePublic, private: noisePrivate },
        registrationId,
        ...(me !== undefined ? { me } : {}),
        ...(advSecretKey !== undefined ? { advSecretKey } : {}),
        ...(accountDetails !== undefined ? { accountDetails } : {}),
        // The provisional pairing markers travel with the creds (SCAN-S1):
        // dropping them here silently promoted a never-registered
        // placeholder `me` to a registration on the next load, defeating
        // the HB-611 load-side defence for every adapter-backed store.
        ...(pairingCode !== undefined ? { pairingCode } : {}),
        ...(pairingEphemeralKeyPair !== undefined
            ? { pairingEphemeralKeyPair: { public: ephemeralPublic, private: ephemeralPrivate } }
            : {}),
        ...(pairingCodeRef !== undefined ? { pairingCodeRef } : {}),
        ...(pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt } : {}),
        ...(lastAccountSyncTimestamp !== undefined ? { lastAccountSyncTimestamp } : {}),
        ...(lastPropHash !== undefined ? { lastPropHash } : {}),
        ...(appStateSyncKeys !== undefined ? { appStateSyncKeys } : {}),
        ...(appStateCollections !== undefined ? { appStateCollections } : {}),
        ...(companionEncStatic !== undefined ? { companionEncStatic } : {})
    };
};
const encodeCredentials = (creds) => {
    // Re-run the tree's single normalization boundary on the way in, so a
    // hand-assembled object is validated exactly like raw host input.
    const normalized = (0, creds_js_1.snapshotCredentials)((0, creds_js_1.normalizeCredentials)(credentialsToRawView(creds)));
    const record = {
        identityKey: { public: encodeB64(normalized.identityKey.publicKey), private: encodeB64(normalized.identityKey.privateKey) },
        noiseKey: { public: encodeB64(normalized.noiseKey.publicKey), private: encodeB64(normalized.noiseKey.privateKey) },
        registrationId: normalized.registrationId
    };
    if (normalized.me) {
        record['me'] = normalized.me;
    }
    if (normalized.advSecretKey) {
        record['advSecretKey'] = encodeB64(normalized.advSecretKey);
    }
    if (normalized.accountDetails) {
        record['accountDetails'] = encodeB64(normalized.accountDetails);
    }
    if (normalized.pairingCode !== undefined) {
        record['pairingCode'] = normalized.pairingCode;
    }
    if (normalized.pairingEphemeralKeyPair) {
        record['pairingEphemeralKeyPair'] = {
            public: encodeB64(normalized.pairingEphemeralKeyPair.publicKey),
            private: encodeB64(normalized.pairingEphemeralKeyPair.privateKey)
        };
    }
    if (normalized.pairingCodeRef) {
        record['pairingCodeRef'] = encodeB64(normalized.pairingCodeRef);
    }
    if (normalized.pairingCodeGeneratedAt !== undefined) {
        record['pairingCodeGeneratedAt'] = normalized.pairingCodeGeneratedAt;
    }
    // HB-1035 addendum 7: write the session-sync marks — the
    // record builder is the third drop site beside the raw view
    // and the decode.
    if (normalized.lastAccountSyncTimestamp !== undefined) {
        record['lastAccountSyncTimestamp'] = normalized.lastAccountSyncTimestamp;
    }
    if (normalized.lastPropHash !== undefined) {
        record['lastPropHash'] = normalized.lastPropHash;
    }
    // HB-1035 addendum 14: write the app-state records — they
    // are canonical-base64 JSON shapes already, so the record
    // carries them verbatim.
    if (normalized.appStateSyncKeys !== undefined) {
        record['appStateSyncKeys'] = normalized.appStateSyncKeys;
    }
    if (normalized.appStateCollections !== undefined) {
        record['appStateCollections'] = normalized.appStateCollections;
    }
    if (normalized.companionEncStatic !== undefined) {
        record['companionEncStatic'] = normalized.companionEncStatic;
    }
    return JSON.stringify(record);
};
const decodeCredentials = (text) => {
    const record = parseJsonRecord(text, 'credentials');
    assertStoredRecordKeys(record, new Set([
        'identityKey',
        'noiseKey',
        'registrationId',
        'me',
        'advSecretKey',
        'accountDetails',
        'pairingCode',
        'pairingEphemeralKeyPair',
        'pairingCodeRef',
        'pairingCodeGeneratedAt',
        'lastAccountSyncTimestamp',
        'lastPropHash',
        'appStateSyncKeys',
        'appStateCollections',
        'companionEncStatic'
    ]), 'credentials');
    const pair = (value, what) => {
        if (!isRecord(value)) {
            fail('corrupt-record', `credentials.${what} must be an object in the stored record`, { what });
        }
        const rec = value;
        assertStoredRecordKeys(rec, new Set(['public', 'private']), `credentials.${what}`);
        return { public: reqStoredString(rec['public'], `${what}.public`), private: reqStoredString(rec['private'], `${what}.private`) };
    };
    const raw = {
        identityKey: pair(record['identityKey'], 'identityKey'),
        noiseKey: pair(record['noiseKey'], 'noiseKey'),
        registrationId: record['registrationId']
    };
    if (record['me'] !== undefined) {
        if (!isRecord(record['me'])) {
            fail('corrupt-record', 'credentials.me must be an object in the stored record');
        }
        const me = record['me'];
        assertStoredRecordKeys(me, new Set(['id', 'name']), 'credentials.me');
        raw.me = { id: me['id'], ...(me['name'] !== undefined ? { name: me['name'] } : {}) };
    }
    if (record['advSecretKey'] !== undefined) {
        raw.advSecretKey = reqStoredString(record['advSecretKey'], 'advSecretKey');
    }
    if (record['accountDetails'] !== undefined) {
        raw.accountDetails = decodeB64(record['accountDetails'], 'accountDetails');
    }
    if (record['pairingCode'] !== undefined) {
        raw.pairingCode = record['pairingCode'];
    }
    if (record['pairingEphemeralKeyPair'] !== undefined) {
        raw.pairingEphemeralKeyPair = pair(record['pairingEphemeralKeyPair'], 'pairingEphemeralKeyPair');
    }
    if (record['pairingCodeRef'] !== undefined) {
        raw.pairingCodeRef = decodeB64(record['pairingCodeRef'], 'pairingCodeRef');
    }
    if (record['pairingCodeGeneratedAt'] !== undefined) {
        raw.pairingCodeGeneratedAt = record['pairingCodeGeneratedAt'];
    }
    // HB-1035 addendum 7: read the session-sync marks back —
    // normalizeCredentials validates them at the boundary.
    if (record['lastAccountSyncTimestamp'] !== undefined) {
        raw.lastAccountSyncTimestamp = record['lastAccountSyncTimestamp'];
    }
    if (record['lastPropHash'] !== undefined) {
        raw.lastPropHash = record['lastPropHash'];
    }
    // HB-1035 addendum 14: read the app-state records back —
    // normalizeCredentials validates every field at the boundary.
    if (record['appStateSyncKeys'] !== undefined) {
        raw.appStateSyncKeys = record['appStateSyncKeys'];
    }
    if (record['appStateCollections'] !== undefined) {
        raw.appStateCollections = record['appStateCollections'];
    }
    if (record['companionEncStatic'] !== undefined) {
        raw.companionEncStatic = record['companionEncStatic'];
    }
    // Decode goes through the same normalization boundary as load: bad
    // lengths or a bad registrationId surface as structured errors.
    // HB-1015 addendum 34: the normalization boundary speaks
    // the save side's vocabulary (session/bad-credentials,
    // session/bad-key-material) — on the LOAD path every
    // other decoder answers auth-state/corrupt-record, and
    // a host branching on that code to detect a corrupt
    // store missed registrationId/me/key-material
    // corruption entirely. Wrap the boundary's verdicts
    // into the load vocabulary, keeping the reason.
    try {
        return (0, creds_js_1.normalizeCredentials)(raw);
    }
    catch (error) {
        if (isKernelError(error) && error.code.startsWith('auth-state/')) {
            throw error;
        }
        return fail('corrupt-record', `a stored credentials record is corrupt: ${(0, errors_js_1.safeErrorMessage)(error)}`);
    }
};
const encodePair = (pair) => {
    // HB-1004 addendum 214: guarded shape probe (see probeIsArray).
    if (!pair || typeof pair !== 'object' || probeIsArray(pair) !== false) {
        fail('invalid-record', 'an identity key pair needs byte-array public and private keys');
    }
    // HB-1004 add. 39: read each key once, so the stored pair is
    // the pair the caller handed in, not a getter's second answer.
    // HB-1004 addendum 153: the reads are guarded — a throwing
    // publicKey getter escaped raw instead of invalid-record.
    let publicKey;
    let privateKey;
    try {
        publicKey = pair.publicKey;
        privateKey = pair.privateKey;
    }
    catch {
        fail('invalid-record', 'an identity key pair could not be read (an accessor threw)');
    }
    const validPublicKey = reqKeyBytes(publicKey, 'identity public key', 33, true);
    const validPrivateKey = reqKeyBytes(privateKey, 'identity private key', 32);
    // HB-625 addendum 15: refuse a mismatched pair before it can
    // overwrite a healthy identity slot (mirrors the memory store).
    (0, signal_store_js_1.assertKeyPairConsistent)(validPublicKey, validPrivateKey, (reason) => fail('invalid-record', `an identity key pair is inconsistent: ${reason}`), 'identity');
    return JSON.stringify({
        public: encodeB64(validPublicKey),
        private: encodeB64(validPrivateKey)
    });
};
const decodePair = (text, what) => {
    const record = parseJsonRecord(text, what);
    assertStoredRecordKeys(record, new Set(['public', 'private']), what);
    const publicKey = decodeB64Exact(record['public'], `${what}.public`, 33, true);
    const privateKey = decodeB64Exact(record['private'], `${what}.private`, 32);
    // HB-1015 addendum 20: decode mirrors the save-side
    // consistency assert — a stored pair whose private key is
    // not the pair of its public key could never have been
    // written by this store, and loading it verbatim only
    // deferred the diagnosis to a misleading provider failure.
    (0, signal_store_js_1.assertKeyPairConsistent)(publicKey, privateKey, (reason) => fail('corrupt-record', `a stored ${what} key pair is inconsistent: ${reason}`), what);
    return { publicKey, privateKey };
};
/**
 * Save-boundary shape guard (HB-625), the same rule `saveIdentity`
 * and `savePeerIdentity` already enforce: every key-material field
 * must be a Uint8Array. Anything else — a missing field, a base64
 * string, a plain array — is rejected with
 * `auth-state/invalid-record` instead of dereferencing into a raw
 * TypeError or silently base64-encoding a string's UTF-8 bytes as
 * if they were key material. Strings are REJECTED, not decoded:
 * accepting them here would store different bytes than the caller
 * meant, and the identity boundary in this same file rejects them.
 */
const reqKeyBytes = (value, what, exactLength, publicKey = false, maxLength) => {
    // HB-1004 addendum 214: the instanceof probe is guarded —
    // a revoked Proxy threw a raw TypeError here instead of
    // the invalid-record verdict.
    if (!isByteArrayValue(value)) {
        fail('invalid-record', `${what} must be a byte array`, { what });
    }
    // fix2351/fix2352 (HB-625 addenda 37/38): lawful bytes
    // beside a definitive field are material declared
    // failed, never key material to persist — the explicit
    // save-boundary gate for every byte field this helper
    // guards (identity, pre-key, signed pre-key, secret,
    // peer pin, sender-key arms), mirroring the in-memory
    // store instead of relying on the measurement root's
    // refusal alone.
    if (hasDefinitiveSaveMaterialFields(value)) {
        fail('invalid-record', `${what} carried a definitive refusal record`, { what });
    }
    // Zero-length key material is rejected at the same boundary
    // (HB-717): it would encode to an empty base64 string, which the
    // load-side decoder refuses as `auth-state/corrupt-record`, so a
    // record saved here could never be read back by this same store.
    // HB-1004 addendum 69: measure the view intrinsically — a
    // shadowed length claimed 33/32 for a 1-byte array and the
    // out-of-view bytes were persisted as key material.
    let byteLength = -1;
    try {
        byteLength = (0, signal_store_js_1.intrinsicByteLength)(value);
    }
    catch {
        fail('invalid-record', `${what} must be a measurable byte array`, { what });
    }
    if (byteLength === 0) {
        fail('invalid-record', `${what} must not be empty`, { what });
    }
    // HB-1004 addenda 266/271: judge (and hand back) an
    // intrinsic copy, never the host view itself. The view's
    // own subarray could throw raw past this boundary (a
    // shadowed/species subarray on a genuine view) or lie —
    // answering a genuine u-coordinate for bytes that are
    // intrinsically small-order, so the save accepted a pin
    // the load side then refused as corrupt, poisoning the
    // slot with a record this store could not read back.
    // `new Uint8Array(view)` copies the intrinsic bytes
    // (HB-1004 addendum 69); every check below and every
    // caller downstream works on that copy.
    let bytes;
    try {
        bytes = new Uint8Array(value);
    }
    catch {
        return fail('invalid-record', `${what} must be a measurable byte array`, { what });
    }
    if (bytes.length !== byteLength) {
        fail('invalid-record', `${what} must be a measurable byte array`, { what });
    }
    // HB-625 addendum 8: exact length per field, mirroring the
    // in-memory store (33-byte prefixed public keys, 32-byte
    // private/chain/message keys, 64-byte signatures). The adapter
    // accepted 1-byte key material the memory store rejects, so the
    // two SignalStore implementations diverged on what a record is.
    if (exactLength !== undefined && byteLength !== exactLength) {
        fail('invalid-record', `${what} must be exactly ${exactLength} bytes`, { what });
    }
    // HB-625 addendum 10: a 33-byte public key without the 0x05
    // type prefix is refused by the provider on every load —
    // refuse it at save, mirroring the in-memory store.
    if (publicKey && bytes[0] !== 0x05) {
        fail('invalid-record', `${what} must carry the 0x05 public-key prefix`, { what });
    }
    // HB-974 addendum 16: the all-zero point is refused by
    // the provider on every load too — refuse it at save.
    if (publicKey && isZeroPoint(bytes)) {
        fail('invalid-record', `${what} must not be the all-zero curve point`, { what });
    }
    // HB-609 addendum 109: a non-canonical spelling (u >= p,
    // bit 255 set) passes the engine's pair proof — its
    // field arithmetic reduces modulo p — yet never matches
    // a canonical peer key bytewise, wedging the pin as
    // identity-changed. Refuse it at save, mirroring the
    // in-memory store.
    if (publicKey && !(0, signal_store_js_1.isCanonicalCurvePoint)(bytes.subarray(1, 33))) {
        fail('invalid-record', `${what} must be the canonical encoding of its curve point`, { what });
    }
    // HB-609 addendum 75: neither is any other small-order point.
    if (publicKey && (0, signal_store_js_1.isLowOrderCurvePoint)(bytes.subarray(1, 33))) {
        fail('invalid-record', `${what} must not be a small-order curve point`, { what });
    }
    // HB-625 addendum 14: the one variable-length byte field (the
    // distribution snapshot) carries the in-memory store's 4096
    // ceiling here too — the adapter persisted a 100.000-byte
    // snapshot the memory store refuses.
    if (maxLength !== undefined && byteLength > maxLength) {
        fail('invalid-record', `${what} must be at most ${maxLength} bytes`, { what });
    }
    return bytes;
};
const encodePreKey = (record, signed) => {
    // HB-1004 add. 39: read keyPair (and each field) exactly once.
    // Guarding one read of record.keyPair and dereferencing a later
    // read let a getter returning a pair then null throw a raw
    // TypeError past the invalid-record guard.
    // HB-1004 addendum 153: every record read is guarded — a
    // throwing keyPair/publicKey/signature getter escaped raw
    // instead of the invalid-record verdict.
    let keyPair;
    try {
        keyPair = isRecord(record) ? record['keyPair'] : undefined;
    }
    catch {
        fail('invalid-record', 'a pre-key record could not be read (an accessor threw)');
    }
    if (!isRecord(keyPair)) {
        fail('invalid-record', 'a pre-key record needs a keyPair object');
    }
    const pair = keyPair;
    let keyId;
    let publicKey;
    let privateKey;
    let signature;
    try {
        keyId = record.keyId;
        publicKey = pair.publicKey;
        privateKey = pair.privateKey;
        signature = signed ? record.signature : undefined;
    }
    catch {
        fail('invalid-record', 'a pre-key record could not be read (an accessor threw)');
    }
    const validPublicKey = reqKeyBytes(publicKey, 'pre-key public key', 33, true);
    const validPrivateKey = reqKeyBytes(privateKey, 'pre-key private key', 32);
    // HB-625 addendum 15: shape is not consistency — a mismatched
    // pair would poison the slot for every provider load.
    (0, signal_store_js_1.assertKeyPairConsistent)(validPublicKey, validPrivateKey, (reason) => fail('invalid-record', `a pre-key record is inconsistent: ${reason}`), 'pre-key');
    const out = {
        keyId: reqId(keyId, 'pre-key id', 1, 0x7fffffff),
        public: encodeB64(validPublicKey),
        private: encodeB64(validPrivateKey)
    };
    if (signed) {
        out['signature'] = encodeB64(reqKeyBytes(signature, 'signed pre-key signature', 64));
    }
    return JSON.stringify(out);
};
const decodePreKey = (text, expectedId, signed) => {
    const record = parseJsonRecord(text, signed ? 'signed pre-key' : 'pre-key');
    // HB-1015 addendum 29: the stored key set is closed
    // (the signed record additionally carries the
    // identity fingerprint stamp this store writes).
    assertStoredRecordKeys(record, signed
        ? new Set(['keyId', 'public', 'private', 'signature', 'identityFingerprint'])
        : new Set(['keyId', 'public', 'private']), signed ? 'signed pre-key' : 'pre-key');
    const keyId = record['keyId'];
    // HB-1015 addendum 16: equality with the store key is
    // not enough — the id itself must sit in the save domain.
    if (typeof keyId !== 'number' || !Number.isSafeInteger(keyId) || keyId < 1 || keyId > 0x7fffffff || keyId !== expectedId) {
        fail('corrupt-record', 'a stored pre-key record carries a keyId that does not match its store key', { expected: expectedId });
    }
    const base = {
        keyId: expectedId,
        keyPair: {
            publicKey: decodeB64Exact(record['public'], 'pre-key.public', 33, true),
            privateKey: decodeB64Exact(record['private'], 'pre-key.private', 32)
        }
    };
    // HB-1015 addendum 20: the same save-side pair-consistency
    // mirror as decodePair — a mismatched stored pre-key pair
    // is corrupt at load, not a record the provider must trip
    // over later.
    (0, signal_store_js_1.assertKeyPairConsistent)(base.keyPair.publicKey, base.keyPair.privateKey, (reason) => fail('corrupt-record', `a stored pre-key record is inconsistent: ${reason}`), 'pre-key');
    if (!signed) {
        return base;
    }
    return { ...base, signature: decodeB64Exact(record['signature'], 'signed-pre-key.signature', 64) };
};
const encodeSenderKeyState = (state) => {
    // HB-975 addendum 32: an array is not a sender-key state record.
    // HB-1004 addendum 214: the probe is guarded — a revoked
    // Proxy state threw a raw TypeError here.
    if (!state || typeof state !== 'object' || probeIsArray(state) !== false) {
        fail('invalid-record', 'a sender-key state must be an object');
    }
    assertSaveRecordKeys(state, SENDER_KEY_STATE_SAVE_KEYS, 'a sender-key state', 'invalid-record');
    // HB-1004 add. 27/39: snapshot every field exactly once, then
    // validate and encode those locals. Guarding one read of
    // skippedMessageKeys/signingPrivateKey and using a later read
    // let a changing getter throw a raw TypeError or store bytes
    // that were never the ones checked.
    // HB-1004 addendum 131: the snapshot reads are guarded — a
    // throwing state getter escaped raw instead of the
    // invalid-record verdict.
    let skippedMessageKeys;
    let keyId;
    let iteration;
    let chainKey;
    let signingPublicKey;
    let signingPrivateKey;
    let distributionMessage;
    let skippedEvictedThrough;
    let skippedEvictedRangesRaw;
    try {
        skippedMessageKeys = state.skippedMessageKeys;
        keyId = state.keyId;
        iteration = state.iteration;
        chainKey = state.chainKey;
        signingPublicKey = state.signingPublicKey;
        signingPrivateKey = state.signingPrivateKey;
        distributionMessage = state.distributionMessage;
        skippedEvictedThrough = state.skippedEvictedThrough;
        skippedEvictedRangesRaw = state.skippedEvictedRanges;
    }
    catch {
        fail('invalid-record', 'a sender-key state could not be read');
    }
    if (probeIsArray(skippedMessageKeys) !== true) {
        fail('invalid-record', 'a sender-key state needs a skippedMessageKeys array');
    }
    // fix2353 (HB-625 addendum 39): a lawful
    // skippedMessageKeys array beside a definitive field
    // is a refused save, never skipped keys to persist.
    if (hasDefinitiveSaveMaterialFields(skippedMessageKeys)) {
        fail('invalid-record', 'a sender-key state skippedMessageKeys carried a definitive refusal record');
    }
    // HB-625 addendum 8: the skipped-key cap the in-memory store
    // enforces (200) applies here too — the adapter persisted
    // unbounded skipped arrays.
    let skippedLength = 0;
    try {
        skippedLength = skippedMessageKeys.length;
    }
    catch {
        fail('invalid-record', 'a sender-key state skippedMessageKeys could not be read');
    }
    if (skippedLength > 200) {
        fail('invalid-record', 'a sender-key state holds at most 200 skipped message keys');
    }
    // HB-1004 addendum 76: the length claim above is not the bound —
    // a Proxy answering length 1 with a 5.000-entry iterator passed
    // it and persisted a record no load accepts. Materialise at
    // most cap+1 entries and refuse past the cap.
    const skippedSnapshot = [];
    try {
        for (const entry of skippedMessageKeys) {
            skippedSnapshot.push(entry);
            if (skippedSnapshot.length > 200) {
                fail('invalid-record', 'a sender-key state holds at most 200 skipped message keys');
            }
        }
    }
    catch (err) {
        if (isKernelError(err))
            throw err;
        fail('invalid-record', 'a sender-key state skippedMessageKeys could not be read');
    }
    const validKeyId = reqId(keyId, 'sender-key id', 0, 0xffffffff);
    const validIteration = reqId(iteration, 'sender-key iteration', 0, 0x7fffffff);
    const validChainKey = reqKeyBytes(chainKey, 'sender-key chain key', 32);
    const validSigningPublicKey = reqKeyBytes(signingPublicKey, 'sender-key signing public key', 33, true);
    const validSigningPrivateKey = signingPrivateKey === undefined ? undefined : reqKeyBytes(signingPrivateKey, 'sender-key signing private key', 32);
    const validDistributionMessage = distributionMessage === undefined
        ? undefined
        : reqKeyBytes(distributionMessage, 'sender-key distribution message', undefined, false, 4096);
    const skippedValidated = [];
    const out = {
        keyId: validKeyId,
        iteration: validIteration,
        chainKey: encodeB64(validChainKey),
        signingPublicKey: encodeB64(validSigningPublicKey),
        skippedMessageKeys: (() => {
            // HB-625 addendum 10: duplicate skipped iterations
            // (a replay hole, HB-936 addendum 1) are refused at
            // save, mirroring the in-memory store.
            const seen = new Set();
            return skippedSnapshot.map((entry) => {
                if (!isRecord(entry)) {
                    fail('invalid-record', 'a skipped message key entry must be an object');
                }
                const rec = entry;
                assertSaveRecordKeys(rec, SKIPPED_ENTRY_SAVE_KEYS, 'a skipped message key entry', 'invalid-record');
                // HB-1004 addendum 131: a throwing entry getter is
                // the invalid-record verdict, never raw.
                let entryIteration;
                let entryMessageKey;
                try {
                    entryIteration = rec.iteration;
                    entryMessageKey = rec.messageKey;
                }
                catch {
                    fail('invalid-record', 'a skipped message key entry could not be read');
                }
                const validIteration = reqId(entryIteration, 'skipped message-key iteration', 0, 0x7fffffff);
                if (seen.has(validIteration)) {
                    fail('invalid-record', 'skippedMessageKeys holds two entries for one iteration');
                }
                seen.add(validIteration);
                const validMessageKey = reqKeyBytes(entryMessageKey, 'skipped message key', 32);
                skippedValidated.push({ iteration: validIteration, messageKey: validMessageKey });
                return {
                    iteration: validIteration,
                    messageKey: encodeB64(validMessageKey)
                };
            });
        })()
    };
    const validSkippedEvictedThrough = skippedEvictedThrough === undefined
        ? undefined
        : reqId(skippedEvictedThrough, 'sender-key skipped eviction watermark', 0, 0x7fffffff);
    if (validSkippedEvictedThrough !== undefined) {
        out['skippedEvictedThrough'] = validSkippedEvictedThrough;
    }
    const validSkippedEvictedRanges = skippedEvictedRangesRaw === undefined
        ? undefined
        : validateEvictedRanges(skippedEvictedRangesRaw, 'sender-key skipped eviction ranges', 0x7fffffff);
    if (validSkippedEvictedRanges !== undefined) {
        out['skippedEvictedRanges'] = validSkippedEvictedRanges;
    }
    if (validSigningPrivateKey !== undefined) {
        out['signingPrivateKey'] = encodeB64(validSigningPrivateKey);
    }
    if (validDistributionMessage !== undefined) {
        out['distributionMessage'] = encodeB64(validDistributionMessage);
    }
    // HB-625 addendum 12: shape is not consistency — refuse a state
    // the provider would refuse on every load, mirroring the
    // in-memory store, before it can overwrite a healthy slot.
    (0, signal_store_js_1.assertSenderKeyStateConsistent)({
        keyId: validKeyId,
        iteration: validIteration,
        chainKey: validChainKey,
        signingPublicKey: validSigningPublicKey,
        ...(validSigningPrivateKey !== undefined ? { signingPrivateKey: validSigningPrivateKey } : {}),
        skippedMessageKeys: skippedValidated,
        ...(validSkippedEvictedThrough !== undefined ? { skippedEvictedThrough: validSkippedEvictedThrough } : {}),
        ...(validSkippedEvictedRanges !== undefined ? { skippedEvictedRanges: validSkippedEvictedRanges } : {}),
        ...(validDistributionMessage !== undefined ? { distributionMessage: validDistributionMessage } : {})
    }, (reason) => fail('invalid-record', `a sender-key state is inconsistent: ${reason}`));
    return JSON.stringify(out);
};
const decodeSenderKeyState = (text) => {
    const record = parseJsonRecord(text, 'sender-key state');
    assertStoredRecordKeys(record, new Set([
        'keyId',
        'iteration',
        'chainKey',
        'signingPublicKey',
        'skippedMessageKeys',
        'skippedEvictedThrough',
        'skippedEvictedRanges',
        'signingPrivateKey',
        'distributionMessage'
    ]), 'sender-key state');
    const skippedRaw = record['skippedMessageKeys'];
    if (!Array.isArray(skippedRaw)) {
        fail('corrupt-record', 'a stored sender-key state needs a skippedMessageKeys array');
    }
    if (skippedRaw.length > 200) {
        fail('corrupt-record', 'a stored sender-key state holds more than 200 skipped message keys');
    }
    const seenSkipped = new Set();
    const state = {
        keyId: reqStoredId(record['keyId'], 'sender-key id', 0, 0xffffffff),
        iteration: reqStoredId(record['iteration'], 'sender-key iteration', 0, 0x7fffffff),
        chainKey: decodeB64Exact(record['chainKey'], 'sender-key.chainKey', 32),
        signingPublicKey: decodeB64Exact(record['signingPublicKey'], 'sender-key.signingPublicKey', 33, true),
        skippedMessageKeys: skippedRaw.map((entry) => {
            if (!isRecord(entry)) {
                fail('corrupt-record', 'a stored skipped message key needs a numeric iteration');
            }
            const rec = entry;
            assertStoredRecordKeys(rec, new Set(['iteration', 'messageKey']), 'a stored skipped message key');
            const entryIteration = reqStoredId(rec['iteration'], 'skipped message-key iteration', 0, 0x7fffffff);
            if (seenSkipped.has(entryIteration)) {
                fail('corrupt-record', 'a stored sender-key state holds two skipped entries for one iteration');
            }
            seenSkipped.add(entryIteration);
            return { iteration: entryIteration, messageKey: decodeB64Exact(rec['messageKey'], 'skipped.messageKey', 32) };
        })
    };
    if (record['skippedEvictedThrough'] !== undefined) {
        state.skippedEvictedThrough = reqStoredId(record['skippedEvictedThrough'], 'sender-key skipped eviction watermark', 0, 0x7fffffff);
    }
    if (record['skippedEvictedRanges'] !== undefined) {
        state.skippedEvictedRanges = decodeEvictedRanges(record['skippedEvictedRanges'], 'sender-key skipped eviction ranges', 0x7fffffff);
    }
    if (record['signingPrivateKey'] !== undefined) {
        state.signingPrivateKey = decodeB64Exact(record['signingPrivateKey'], 'sender-key.signingPrivateKey', 32);
    }
    if (record['distributionMessage'] !== undefined) {
        const distribution = decodeB64(record['distributionMessage'], 'sender-key.distributionMessage');
        if (distribution.length === 0 || distribution.length > 4096) {
            fail('corrupt-record', 'a stored sender-key distribution message is outside the size cap');
        }
        state.distributionMessage = distribution;
    }
    // HB-1015 addendum 6: shape is not consistency — the save
    // path refuses a state whose skipped iteration is not
    // behind the chain iteration (or whose signing pair
    // mismatches, or whose distribution snapshot disagrees);
    // the decode used to hand the same state back verbatim.
    (0, signal_store_js_1.assertSenderKeyStateConsistent)(state, (reason) => fail('corrupt-record', `a stored sender-key state is inconsistent: ${reason}`));
    return state;
};
const NAMESPACE_SHAPE = /^[A-Za-z0-9._-]{1,64}$/;
const resolveNamespace = (options) => {
    // HB-975 addendum 27: only an absent namespace defaults — an
    // explicit null used to collapse into 'default', silently
    // merging two accounts' isolation scopes.
    // HB-1004 addendum 125: read once under a guard — a throwing
    // namespace getter escaped raw (and the ternary read it
    // twice). Unreadable is the invalid-namespace verdict.
    let namespaceRaw;
    try {
        namespaceRaw = options.namespace;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-namespace', 'auth-state namespace could not be read');
    }
    const namespace = namespaceRaw === undefined ? 'default' : namespaceRaw;
    if (typeof namespace !== 'string' || !NAMESPACE_SHAPE.test(namespace)) {
        throw new errors_js_1.ConfigError('invalid-namespace', 'auth-state namespace must be 1-64 characters of [A-Za-z0-9._-]', { namespace: echoRejectedValue(namespace) });
    }
    return namespace;
};
const checkStoreShape = (store, backendTimeoutMs, shared) => {
    // fix2239 (HB-1015 addendum 124): a lawful store object
    // carrying a definitive refusal field beside its methods
    // is the backend declaring itself failed — it must not
    // become the foundation creds/signal records are read
    // through. Same verdict as an error-only store.
    if (isDefinitiveRefusalRecord(store)) {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore store carried a definitive refusal record');
    }
    // HB-1004 add. 18: read each method exactly once, validate the
    // locals, and hand back bound snapshots. Validating one read
    // and re-reading the method on every operation let a getter
    // returning a function then a string throw a raw TypeError
    // past this constructor guard.
    // HB-1004 addendum 125: the method reads are guarded — a
    // throwing `get` getter escaped raw past this guard.
    let get;
    let set;
    let del;
    let list;
    let listForTrim;
    let dispose;
    let drainSlot;
    try {
        const usable = store && typeof store === 'object' && !Array.isArray(store);
        get = usable ? store.get : undefined;
        set = usable ? store.set : undefined;
        del = usable ? store.delete : undefined;
        list = usable ? store.list : undefined;
        listForTrim = usable ? store.listForTrim : undefined;
        dispose = usable ? store.dispose : undefined;
        drainSlot = usable ? store.drainBackendWrites : undefined;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore store methods could not be read');
    }
    // HB-1004 addendum 344: typeof alone answers 'function' for a
    // revoked callable Proxy, yet every call on it throws — a
    // revoked drain settled the write chain before the inner
    // landing (clearAll then resurrected records) and a revoked
    // listForTrim silently disabled the cap trim. The liveness
    // probe refuses a dead callable like a non-function.
    if (typeof get !== 'function' || !isLiveFunction(get) || typeof set !== 'function' || !isLiveFunction(set) || typeof del !== 'function' || !isLiveFunction(del) || typeof list !== 'function' || !isLiveFunction(list)) {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore needs an AuthKeyValueStore with get/set/delete/list methods');
    }
    // HB-975 addendum 27: a present-but-non-function dispose was
    // silently treated as absent, so the backend's resources were
    // never closed while the host believed teardown ran. Only an
    // absent dispose is optional.
    // HB-725 addendum 9: a present-but-non-function
    // listForTrim is a config mistake, not a request for
    // the list() fallback (the dispose rule below).
    if (listForTrim !== undefined && !isLiveFunction(listForTrim)) {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore needs listForTrim to be a function when present', {
            received: typeof listForTrim
        });
    }
    if (dispose !== undefined && !isLiveFunction(dispose)) {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore needs dispose to be a function when present', {
            received: typeof dispose
        });
    }
    // HB-1043 addendum 41 (fix1245): a present-but-unusable
    // drain slot degraded silently to no drain, so inner
    // landings were never waited out and a late write could
    // resurrect a cleared record. Only an absent slot is
    // optional, like dispose/listForTrim above; a throwing
    // getter already took the invalid-auth-store verdict in
    // the guarded read.
    if (drainSlot !== undefined && !isLiveFunction(drainSlot)) {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore needs drainBackendWrites to be a function when present', {
            received: typeof drainSlot
        });
    }
    // fix2293 (HB-1015 addendum 130): a lawful adapter
    // function carrying a definitive refusal field is the
    // backend declaring that operation failed — it must not
    // be bound into the snapshot beside the judged store
    // object (fix2239). Same verdict as a non-function.
    for (const method of [get, set, del, list, listForTrim, dispose, drainSlot]) {
        if (method !== undefined && isDefinitiveRefusalRecord(method)) {
            throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore store method carried a definitive refusal record');
        }
    }
    // HB-676 addenda 58/65/72: adopt every backend result at
    // this one boundary — native await assimilation discards
    // whatever a foreign then() returns, so a backend answering
    // with a thenable whose then() hands back a rejected
    // promise orphaned that rejection on every adapter get/set/
    // delete/list, the clearAll sweep and the enforceCap
    // deletions alike. A dispose answering asynchronously is
    // settled the same way instead of orphaning.
    // HB-676 addendum 91: adoption alone passed a backend's own
    // synchronous throw and plain-Error rejection through raw;
    // callBackend wraps both into auth-state/backend-failed at
    // this same boundary, so no adapter load/save can leak an
    // unstructured backend failure.
    // HB-1043 addendum 24: writes register their raw
    // settlement; a store that itself funnels writes
    // through a bounded backend (the SQL store) exposes
    // drainBackendWrites so its inner landings are
    // waited out too — the outer raw promise settles at
    // the inner timeout while the inner write is still
    // in flight.
    const writeTracker = shared.writeTracker;
    let storeDrain;
    if (isLiveFunction(drainSlot)) {
        storeDrain = async () => {
            const drainAnswer = drainSlot.call(store);
            // fix2624: the carrier verdict is snapshotted
            // BEFORE adoption, like the funnel — a custom
            // thenable's then() runs synchronously under
            // adoption and can drop its own definitive field
            // before resolving the void ack, so a judgement
            // after adoption read the drain as landed. The
            // judged adoption re-judges every fulfilment
            // layer before adopting it.
            const definitiveDrain = isDefinitiveThenableAnswer(drainAnswer);
            const adoptedDrain = adoptJudgedAnswer(drainAnswer);
            // fix2475 same-class: a definitive drain answer
            // Promise is the host declaring the drain failed
            // beside its lawful settlement — the same
            // drain-failed verdict a refused ack takes below.
            if (definitiveDrain) {
                void adoptedDrain.then(() => undefined, () => undefined);
                fail('drain-failed', 'the auth-state backend drain answered a definitive refusal record', { operation: 'drainBackendWrites' });
            }
            let ack;
            try {
                ack = await adoptedDrain;
            }
            catch (error) {
                if (error === DEFINITIVE_ANSWER) {
                    fail('drain-failed', 'the auth-state backend drain answered a definitive refusal record', { operation: 'drainBackendWrites' });
                }
                throw error;
            }
            // HB-1015 addendum 59 (fix1873): a false/null
            // drain ack is the host store's definitive
            // "not drained" verdict — the chain and
            // clearAll advanced as if the inner landing
            // had been waited out, and the late write
            // resurrected a cleared record. A void ack
            // stays lawful. Addendum 89 (fix1998): every
            // other primitive/array ack takes the same
            // verdict; void or a result object stays lawful.
            if (!isLawfulAck(ack)) {
                fail('drain-failed', 'the auth-state backend drain answered no acknowledgement', { operation: 'drainBackendWrites' });
            }
        };
    }
    const trackedWrite = (result) => {
        if (storeDrain !== undefined) {
            const drain = storeDrain;
            // HB-1015 addendum 59 (fix1873): a drain failure
            // is recorded for the next drainWrites verdict
            // instead of dying in the tracker — the chain
            // tail / clearAll awaiting that drain is where
            // the verdict belongs.
            const drained = result.then(() => drain(), () => drain());
            trackBackendWrite(writeTracker, drained.then(() => undefined, (error) => {
                // One pending verdict at a time: a
                // clear that meets it fails once and
                // its retry sweeps whatever landed.
                if (shared.drainFailures.length === 0) {
                    shared.drainFailures.push(error);
                }
            }));
        }
    };
    // HB-1043 addendum 24: a drain waits real settlement,
    // but dispose releases it — a backend write that
    // never settles must not park the chains (and the
    // queued saves' closed verdicts) behind it forever
    // once the host has torn the auth state down. A
    // write landing after dispose lands on a closed
    // auth state whose backend the host owns again.
    // Read live off the shared chains: a fresh instance
    // epoch re-arms the latch (see buildAuthState).
    return {
        get: (key) => callBackend('get', () => get.call(store, key), backendTimeoutMs),
        set: (key, value) => {
            const result = callBackend('set', () => set.call(store, key, value), backendTimeoutMs, writeTracker);
            trackedWrite(result);
            // HB-1015 addendum 45 (fix1833): a false/null ack is
            // the host store's definitive "not written" answer —
            // the bundled backends judge their clients' acks
            // (addenda 7/8/28), but this wrapper forwarded the
            // result unjudged, so a refused write resolved as
            // stored and the record was silently lost. A void
            // ack stays lawful, like the bundled backends.
            // Addendum 84 (fix1977): every other primitive/array
            // ack takes the same verdict; void or a result
            // object stays lawful.
            return result.then((ack) => {
                if (!isLawfulAck(ack)) {
                    fail('write-failed', 'the auth-state backend set answered no acknowledgement', { operation: 'set' });
                }
            });
        },
        delete: (key) => {
            const result = callBackend('delete', () => del.call(store, key), backendTimeoutMs, writeTracker);
            trackedWrite(result);
            return result.then((ack) => {
                if (!isLawfulAck(ack)) {
                    fail('write-failed', 'the auth-state backend delete answered no acknowledgement', { operation: 'delete' });
                }
            });
        },
        list: (prefix) => callBackend('list', () => list.call(store, prefix), backendTimeoutMs),
        listForTrim: typeof listForTrim === 'function'
            ? (prefix, accept) => callBackend('listForTrim', () => listForTrim.call(store, prefix, accept), backendTimeoutMs)
            : undefined,
        drainWrites: async (deliverFailure = true) => {
            await Promise.race([drainBackendWrites(writeTracker), shared.drainReleased]);
            // HB-1015 addendum 59 (fix1873): deliver the
            // recorded drain failure to a verdict-bearing
            // drain (clearAll / creds clear). A chain
            // tail's drain only waits — rejecting the
            // tail would orphan the verdict in the tail
            // map and poison the next queued save.
            if (deliverFailure) {
                const failure = shared.drainFailures.shift();
                if (failure !== undefined) {
                    throw failure;
                }
            }
        },
        releaseWrites: () => {
            shared.releaseDrain();
        },
        dispose: typeof dispose === 'function'
            ? () => {
                try {
                    (0, thenable_js_1.settleThenable)(dispose.call(store));
                }
                catch (err) {
                    if (isKernelError(err)) {
                        throw err;
                    }
                    fail('backend-failed', `the auth-state backend dispose failed: ${(0, errors_js_1.safeErrorMessage)(err)}`, { operation: 'dispose' });
                }
            }
            : undefined
    };
};
/**
 * Generic adapter (recorded name: `auth-store` / makeAuthStateFromStore).
 * Maps the tree's CredsStore + SignalStore contracts onto any
 * AuthKeyValueStore under `<namespace>:`.
 */
/**
 * Every auth-state factory takes an options object; the default
 * parameter only covers `undefined` (HB-808). An explicit `null`
 * from a JS host (a parsed config, a conditional spread) used to
 * sail past the default and throw a raw TypeError on the first
 * dereference inside the factory — refuse it up front with the
 * same structured shape the sibling factories use for bad input.
 */
const checkOptionsShape = (options, extraKeys = []) => {
    // HB-975 addendum 21: an array is not an options record.
    // HB-1004 addendum 214: the probe is guarded — a revoked
    // Proxy options value threw a raw TypeError here instead
    // of the invalid-options verdict.
    if (!options || typeof options !== 'object' || probeIsArray(options) !== false) {
        throw new errors_js_1.ConfigError('invalid-options', 'auth-state options must be an object when supplied', {
            received: options === null ? 'null' : typeof options
        });
    }
    // HB-729 addendum 19: an unknown option key is a typo
    // that silently dropped what it named — a `namespce`
    // collapsed two tenants into 'default', a `tabl` or
    // `keyPrefx` misrouted every record, an `onEvic` hook
    // never fired. The key set is closed: the shared keys
    // plus the one key the calling factory owns.
    let optionKeys;
    try {
        optionKeys = Object.keys(options);
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-options', 'auth-state options could not be read');
    }
    for (const optionKey of optionKeys) {
        if (optionKey !== 'namespace' &&
            optionKey !== 'onEvict' &&
            optionKey !== 'backendTimeoutMs' &&
            !extraKeys.includes(optionKey)) {
            throw new errors_js_1.ConfigError('invalid-options', `auth-state options carry an unknown key "${echoRejectedValue(optionKey)}"`, {
                key: echoRejectedValue(optionKey)
            });
        }
    }
};
const sharedChainsByBackend = new WeakMap();
/**
 * HB-1043 addendum 50: the shared chains live on the
 * backend object itself, under a global-registry
 * symbol — the WeakMap alone is per module copy, so
 * an ESM instance and a CJS instance over one backend
 * each kept their own epoch/clearDepth and a save
 * from one copy landed after the other copy's
 * clearAll, resurrecting cleared records. Symbol.for
 * is shared across the dual copies in one realm, so
 * both copies find the one registry. A backend that
 * refuses the property (frozen, hostile) falls back
 * to the per-copy WeakMap — its cross-copy
 * coordination degrades to the pre-addendum shape,
 * never to a raw throw.
 */
const SHARED_CHAINS_SYMBOL = Symbol.for('aunucore.auth-state.shared-chains.v1');
// HB-975 addendum 93 (fix1700): the shared-chains object
// is the identity two sibling auth states over one
// backend and namespace have in common, so each
// sub-store exposes it under this key for the migration
// latch to claim. Symbol.for keeps the identity one
// across the dual ESM/CJS copies, like the registry.
const MIGRATION_BACKEND_IDENTITY_SYMBOL = Symbol.for('aunucore.migration.backendIdentity');
const sharedChainsRegistryFor = (store) => {
    try {
        const existing = store[SHARED_CHAINS_SYMBOL];
        if (existing instanceof Map) {
            return existing;
        }
        const registry = new Map();
        Object.defineProperty(store, SHARED_CHAINS_SYMBOL, { value: registry, configurable: true });
        return registry;
    }
    catch {
        let byNamespace = sharedChainsByBackend.get(store);
        if (byNamespace === undefined) {
            byNamespace = new Map();
            sharedChainsByBackend.set(store, byNamespace);
        }
        return byNamespace;
    }
};
const sharedChainsFor = (store, namespace) => {
    // fix1277 (HB-1004 addendum 340): a primitive store
    // (null, a string, a number from an unfilled config
    // slot) is not a WeakMap key — the set below threw a
    // raw TypeError before checkStoreShape could return
    // its structured verdict. Judge the key shape first.
    if ((typeof store !== 'object' || store === null) && typeof store !== 'function') {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore needs an AuthKeyValueStore with get/set/delete/list methods');
    }
    const byNamespace = sharedChainsRegistryFor(store);
    let shared = byNamespace.get(namespace);
    if (shared === undefined) {
        let releaseDrain = () => { };
        const drainReleased = new Promise((resolve) => {
            releaseDrain = resolve;
        });
        shared = {
            tails: new Map(),
            epoch: 0,
            clearDepth: 0,
            depths: new Map(),
            writeTracker: { pending: new Set() },
            drainFailures: [],
            drainReleased,
            releaseDrain,
            instances: 0
        };
        byNamespace.set(namespace, shared);
    }
    return shared;
};
/**
 * HB-1043 addendum 57 (fix1765): the registry entry is
 * released only once the namespace is truly idle. The
 * last instance's dispose used to delete the entry
 * unconditionally (addendum 56), so a write still
 * parked in the backend outlived its epoch/write
 * tracker: a fresh instance over the same backend and
 * namespace built new chains with no knowledge of
 * that write, its clearAll resolved, and the parked
 * write then landed and resurrected the cleared
 * record. While writes are pending or collection
 * tasks are unsettled the entry stays as a tombstone
 * the next instance inherits (epoch, tails and
 * tracker included); the release is retried when the
 * outstanding work settles, and only while no live
 * instance has claimed the chains again.
 */
const sharedChainsIdle = (shared) => shared.writeTracker.pending.size === 0 && [...shared.depths.values()].every((depth) => depth === 0);
const releaseSharedChains = (store, namespace, shared) => {
    if (shared.instances !== 0) {
        return;
    }
    if (!sharedChainsIdle(shared)) {
        void Promise.all([...shared.tails.values(), drainBackendWrites(shared.writeTracker)]).then(() => releaseSharedChains(store, namespace, shared), () => undefined);
        return;
    }
    try {
        const byNamespace = sharedChainsRegistryFor(store);
        if (byNamespace.get(namespace) === shared) {
            byNamespace.delete(namespace);
        }
    }
    catch {
        // Dispose never throws; a registry that cannot be
        // reached keeps its entry, the pre-fix shape.
    }
};
const buildAuthState = (store, options, ownsStore, extraOptionKeys = []) => {
    checkOptionsShape(options, extraOptionKeys);
    const namespace = resolveNamespace(options);
    const sharedChains = sharedChainsFor(store, namespace);
    // HB-1043 addendum 56 (fix1704): a construction that
    // throws before the instance count rises releases the
    // registry entry it created, like dispose does at
    // zero — otherwise the failed namespace leaks its
    // chains object on the backend forever.
    let storeMethods;
    let onEvict;
    try {
        storeMethods = checkStoreShape(store, resolveBackendTimeoutMs(options), sharedChains);
        // HB-1043 addendum 42 (fix1246): onEvict is validated
        // BEFORE the instance count rises — a construction that
        // threw after the increment leaked the count forever, so
        // dispose never reached zero and the drain latch never
        // released for the epoch.
        // HB-1004 add. 22: read onEvict once; validating one read and
        // storing a later read let a getter swap the hook for a
        // non-function whose throw was swallowed at notify time, so
        // evictions were counted but never delivered.
        // HB-1004 addendum 125: a throwing onEvict getter is the
        // invalid-eviction-hook verdict, never a raw escape.
        try {
            onEvict = options.onEvict;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'makeAuthStateFromStore onEvict could not be read');
        }
        // HB-1004 addendum 215: the verdict probes liveness — a
        // revoked callable Proxy hook was accepted here and every
        // eviction notice then vanished into its throw at notify
        // time, counted but never delivered.
        if (onEvict !== undefined && !isLiveFunction(onEvict)) {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'makeAuthStateFromStore onEvict must be a function', { received: typeof onEvict });
        }
        // fix2293 (HB-1015 addendum 130): a lawful onEvict
        // hook carrying a definitive refusal field declared
        // itself failed — judged on the read function before
        // the bind below would strip the field. Same verdict
        // as a non-function hook.
        if (onEvict !== undefined && isDefinitiveRefusalRecord(onEvict)) {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'makeAuthStateFromStore onEvict carried a definitive refusal record');
        }
        // HB-775 addendum 4 (fix1797): the hook is bound to
        // the options object it was read from, like every
        // backend/client method in this file is called on
        // its owner. A host defining onEvict as an options
        // method (its state can only live dynamically on
        // the closed options key set) used to receive
        // this === undefined, throw, and lose the notice
        // silently while the counts still rose.
        if (onEvict !== undefined) {
            try {
                onEvict = onEvict.bind(options);
            }
            catch {
                throw new errors_js_1.ConfigError('invalid-eviction-hook', 'makeAuthStateFromStore onEvict could not be bound to its options');
            }
        }
    }
    catch (error) {
        // HB-1043 addendum 57 (fix1765): the failed
        // construction releases through the same tombstone
        // discipline as dispose — a predecessor's parked
        // write must not lose its tracker here either.
        releaseSharedChains(store, namespace, sharedChains);
        throw error;
    }
    sharedChains.instances += 1;
    if (sharedChains.instances === 1) {
        // HB-1043 addendum 24: a fresh instance epoch
        // re-arms the drain latch a previous epoch's
        // dispose released.
        let releaseDrain = () => { };
        sharedChains.drainReleased = new Promise((resolve) => {
            releaseDrain = resolve;
        });
        sharedChains.releaseDrain = releaseDrain;
    }
    const evictionCountsByKind = new Map();
    const prefix = `${namespace}:`;
    // HB-759: eviction notifications are delivered only after the
    // eviction loop that produced them has finished deleting, and
    // evictions caused by a hook that saves back into this same auth
    // state are counted but NOT notified. Notifying from inside the
    // loop let a rescue/pin hook re-enter the save path recursively —
    // for this async adapter each cycle starts a fresh stack, so the
    // ping-pong never even hit a stack limit and the save never
    // settled. The suppression is sticky, not just a during-delivery
    // flag: an async hook's save lands AFTER delivery returns, so a
    // flag alone would already be cleared when its eviction arrives.
    // Suppression therefore holds until a later save fits within its
    // collection's cap (see enforceCap), which a ping-pong chain —
    // every hop over cap by construction — never produces.
    let notifyingEvictions = false;
    let evictionNoticeSuppressed = false;
    // HB-759 addendum 1: the full keys of the most recently
    // DELIVERED eviction batch. The sticky suppression above was
    // designed for one chain — a hook rescuing its own evicted
    // keys — but it also swallowed every later batch for as long
    // as the collection stayed over cap, so during a prolonged
    // eviction stream (a host rotating thousands of sessions)
    // the hook heard only the first batch and stayed blind while
    // the counts kept climbing. Suppression now also lifts when
    // an over-cap save's own key is not part of that last batch:
    // such a save cannot be a hop of the rescue chain (a rescue
    // writes back exactly a just-notified key), so its evictions
    // are a fresh event the hook must hear. See enforceCap.
    // HB-759 addendum 4: key membership alone misjudged one
    // case — a freed key reused with a FRESH value (the peer
    // sent again, a new pin/session under the evicted key) is
    // genuine reuse, not a rescue hop, yet its victim's notice
    // was suppressed whole. The batch now records a fingerprint
    // of each evicted record's stored bytes, and a hop counts
    // as a rescue only when the save writes back the very bytes
    // that were evicted — the value-identity judgement
    // BoundedMap addendum 3 already makes. Fingerprints, not
    // the bytes themselves: an evicted session blob must not be
    // retained past its eviction.
    const valueFingerprint = (stored) => (0, node_crypto_1.createHash)('sha256').update(stored).digest('hex');
    let lastNotifiedEvictedValues = new Map();
    const isRescueHop = (fullKey, storedValue) => lastNotifiedEvictedValues.has(fullKey) && lastNotifiedEvictedValues.get(fullKey) === valueFingerprint(storedValue);
    const noteEvictions = (kind, fullKeys, evictedValues) => {
        for (const fullKey of fullKeys) {
            evictionCountsByKind.set(kind, (evictionCountsByKind.get(kind) ?? 0) + 1);
        }
        if (onEvict === undefined || fullKeys.length === 0 || notifyingEvictions || evictionNoticeSuppressed) {
            return;
        }
        notifyingEvictions = true;
        try {
            for (const fullKey of fullKeys) {
                try {
                    // HB-676 add. 22: swallow an async hook's
                    // rejection like its sync throw.
                    const returned = onEvict({ kind, key: fullKey.slice(prefix.length) });
                    // HB-676 addendum 36 (same class as the in-memory
                    // store): assimilate through Promise.resolve — a
                    // thenable without catch, or a catch returning a
                    // rejected promise, escaped as unhandled.
                    // HB-676 addendum 72: settleThenable also
                    // settles whatever the hook's then() returns,
                    // which Promise.resolve assimilation discarded.
                    (0, thenable_js_1.settleThenable)(returned);
                }
                catch {
                    // The count above already recorded the eviction; a
                    // failing hook must not break the save in progress.
                }
            }
        }
        finally {
            notifyingEvictions = false;
            evictionNoticeSuppressed = true;
            // HB-759 addendum 4: fingerprint the evicted bytes
            // per key. A victim whose bytes could not be read
            // back gets a fingerprint no save can match, so a
            // later reuse of that key is judged fresh (the
            // notice is delivered) rather than rescued.
            lastNotifiedEvictedValues = new Map(fullKeys.map((fullKey) => {
                const stored = evictedValues.get(fullKey);
                return [fullKey, stored === undefined ? '' : valueFingerprint(stored)];
            }));
        }
    };
    let closed = false;
    const assertOpen = () => {
        if (closed) {
            fail('closed', 'this auth state has been disposed');
        }
    };
    const key = (inner) => `${prefix}${inner}`;
    /**
     * HB-625 addendum 18: one key-length contract. The backend
     * caps the FULL key (namespace + inner prefix + entry part)
     * at MAX_KEY_LENGTH, so the entry part's effective cap is
     * what remains after this instance's namespace and the
     * collection prefix — the adapter used to advertise the
     * bare 1024 part cap (the in-memory store's domain) and
     * then fail parts of 1009..1024 deep inside the backend
     * with a generic invalid-key. The part is judged here,
     * against the effective cap, and the refusal names it.
     */
    const entryCapFor = (innerPrefix) => MAX_KEY_LENGTH - key(innerPrefix).length;
    const reqAdapterEntryId = (value, what, innerPrefix) => {
        const cap = entryCapFor(innerPrefix);
        if (typeof value !== 'string' || value.length === 0 || value.length > cap || KEY_FORBIDDEN_CHARS.test(value)) {
            fail('invalid-id', `${what} must be a non-empty string without whitespace or control characters, within the effective ${cap}-character entry cap for this namespace`, { cap });
        }
        return value;
    };
    // fix2087 (HB-625 addendum 25): a message-secret record key
    // is the composite of two ids, so the pair is judged
    // against the entry cap together — each id alone fitting
    // the full cap let a pair whose joined key passes the
    // backend key cap explode inside the backend as a generic
    // invalid-key instead of the named cap verdict at this
    // boundary (the addendum 18 class). Save, load and remove
    // share the one judgement.
    const reqMessageSecretIds = (chatId, messageId) => {
        const validChatId = reqAdapterEntryId(chatId, 'a message-secret chat id', 'message-secret:');
        const validMessageId = reqAdapterEntryId(messageId, 'a message-secret message id', 'message-secret:');
        if (validChatId.includes(':') || validMessageId.includes(':')) {
            fail('invalid-id', 'message-secret chat and message ids must not contain ":"');
        }
        const cap = entryCapFor('message-secret:');
        if (validChatId.length + 1 + validMessageId.length > cap) {
            fail('invalid-id', `a message-secret chat and message id pair must fit the effective ${cap}-character entry cap for this namespace together`, { cap });
        }
        return [validChatId, validMessageId];
    };
    // fix2074 (HB-625 addendum 24): the holders key takes the
    // provider's group-id domain (validateGroupId) on top of
    // the adapter entry cap — a baseline saved under a ghost
    // spelling ('999@newsletter', '00123@g.us', '123:5@g.us',
    // a 300-char id) is a record the provider can never load.
    // A bare host-chosen id (no '@') stays opaque.
    const reqGroupHoldersId = (value) => {
        const valid = reqAdapterEntryId(value, 'a group sender-key holders key', 'group-sender-key-holders:');
        if (valid.length > 256 ||
            valid.trim().length === 0 ||
            (valid.includes('@') && !/^[1-9][0-9]{0,31}(?:-[1-9][0-9]{0,31})?@g\.us$/.test(valid))) {
            fail('invalid-id', 'a group sender-key holders key must be a group id of at most 256 characters');
        }
        return valid;
    };
    const get = async (inner) => {
        assertOpen();
        // HB-1015 addendum 43: the latch is re-judged
        // after the backend settles — a load issued
        // before dispose() used to resolve its value
        // into a torn-down auth state, where a load
        // issued after dispose refuses closed. The
        // value a disposed store answers is the closed
        // verdict either way.
        const text = await storeMethods.get(key(inner));
        assertOpen();
        // HB-1015: validate the backend's answer here, the one
        // funnel every load path shares, so a non-string value can
        // never leak out typed as a stored string.
        return checkBackendValue(text, 'a stored value');
    };
    const set = async (inner, value) => {
        assertOpen();
        await storeMethods.set(key(inner), value);
    };
    const del = async (inner) => {
        assertOpen();
        await storeMethods.delete(key(inner));
    };
    const listInner = async (innerPrefix) => {
        assertOpen();
        // HB-1015 addendum 3: narrow to this namespace's keys
        // before the cap check, so a foreign over-cap key the
        // backend volunteered cannot refuse the list — but a key
        // that IS ours and past the cap (or NUL-bearing) is a
        // corrupt record, never a verbatim peer address.
        const listed = await storeMethods.list(key(innerPrefix));
        // HB-1015 addendum 43: a listing issued before
        // dispose() answers the closed verdict, not
        // its keys (see get).
        assertOpen();
        const full = snapshotBackendKeys(listed, 'a backend key list');
        return assertBackendKeyCaps(full.filter((entry) => entry.startsWith(key(innerPrefix))), 'a backend key list');
    };
    /**
     * HB-725 addendum 4: the cap trim's own listing. listInner
     * refuses the WHOLE list when one of our keys is corrupt
     * (over-cap or control-bearing), and enforceCap swallowed
     * that refusal — one corrupt key disabled trimming forever
     * and the collection grew without bound. The trim instead
     * works on the cap-valid subset: corrupt keys are excluded
     * from the victim candidates (the backend's own delete
     * guard would refuse them anyway) and the valid keys are
     * trimmed to the cap. Enumerations take the same subset
     * (HB-1015 addendum 21, listInnerForEnumeration below).
     */
    const listInnerForTrim = async (innerPrefix, accept) => {
        // One snapshot, judged once: the earlier try/catch shape
        // re-listed on ANY listInner refusal, so a list that
        // tripped the enumeration walk cap (HB-982 addendum 26)
        // was walked twice — 100.002 element reads against a
        // 50.000 cap — and a closed adapter's refusal was
        // swallowed into a backend call. The subset verdict is
        // identical without the second walk: cap-invalid
        // own keys are excluded from the candidates.
        // HB-725 addendum 5: the walk is the bounded trim
        // snapshot — past 50.000 keys the strict snapshot
        // refused whole and the trim died with it.
        assertOpen();
        const fullPrefix = key(innerPrefix);
        const acceptFull = (entry) => entry.startsWith(fullPrefix) && entry.length <= MAX_KEY_LENGTH && !KEY_FORBIDDEN_CHARS.test(entry) && accept(entry);
        // HB-725 addendum 9: a backend with a bounded trim
        // listing counts past its own enumeration cap —
        // the plain list() refused at 50.001 keys and the
        // trim died with it on SQL/Mongo/Redis.
        if (storeMethods.listForTrim !== undefined) {
            const trimListing = await storeMethods.listForTrim(fullPrefix, acceptFull);
            // HB-1015 addendum 43: see get.
            assertOpen();
            return validateTrimListing(trimListing, 'a backend key list', acceptFull);
        }
        const listed = await storeMethods.list(fullPrefix);
        assertOpen();
        return snapshotBackendKeysBounded(listed, 'a backend key list', acceptFull);
    };
    /**
     * HB-1015 addendum 21: the enumeration listing. The strict
     * listInner asserted the key cap over the whole namespace
     * before any suffix filter ran, so ONE over-cap own key
     * wedged every enumeration (sessionAddresses, preKeyIds,
     * the current-signed-pre-key lookup, the reseed sweeps)
     * while per-id loads kept working. Enumerations judge each
     * suffix on its own — canonical ids, entry-id guards — so
     * an over-cap own key is skipped, never a veto over the
     * valid keys beside it. A malformed backend list itself
     * (non-string entries, or one past the enumeration walk
     * cap) fails snapshotBackendKeys.
     * HB-1015 addendum 22: a control-bearing own key is skipped
     * the same way. Addendum 21 kept the loud corrupt-record
     * verdict for it on the premise that no suffix guard could
     * name it safely — but every enumeration caller guards its
     * suffix per entry (reqAdapterEntryId in try/catch,
     * canonicalPreKeyIdSuffix), so the veto only wedged the
     * reseed sweeps over one foreign-written key. The loud
     * verdict stays on the per-id load paths.
     */
    const listInnerForEnumeration = async (innerPrefix) => {
        // One snapshot, judged once (see listInnerForTrim): the
        // try/catch shape re-listed on ANY listInner refusal, so
        // the enumeration walk cap (HB-982 addendum 26) was paid
        // twice per enumeration and its verdict discarded in
        // favour of a second backend answer. Snapshot failures
        // propagate; the per-key verdicts below are unchanged.
        // HB-1015 addendum 36: the snapshot is the
        // enumeration walk — dedupe before counting, only
        // accepted keys counted, work bounded by the trim
        // walk — so a flooded namespace enumerates its
        // valid keys instead of wedging on the raw-entry
        // veto (see snapshotBackendKeysForEnumeration).
        assertOpen();
        const fullPrefix = key(innerPrefix);
        const listed = await storeMethods.list(fullPrefix);
        // HB-1015 addendum 43: see get.
        assertOpen();
        return snapshotBackendKeysForEnumeration(listed, 'a backend key list', (entry) => entry.startsWith(fullPrefix) && entry.length <= MAX_KEY_LENGTH && !KEY_FORBIDDEN_CHARS.test(entry));
    };
    // Collection caps for the signal collections (HB-613), identical
    // to the in-memory store's budgets in src/signal/memory-store.ts:
    // design invariant A requires every collection to be bounded with
    // a written eviction policy, and the two SignalStore
    // implementations must not diverge in how much state they retain.
    // Eviction policy: after each save, while a collection exceeds
    // its cap the excess keys are deleted through the KV contract's
    // own list + delete. The address/key-string collections choose
    // victims oldest-written first, mirroring the in-memory store's
    // oldest-inserted eviction: keys already present at this
    // instance's FIRST trim of the collection (pre-existing backend
    // state — the KV contract carries no insertion order to consult
    // for them) go first, then keys in the order this instance
    // wrote them. A key that only APPEARS after that first trim was
    // written by a sibling instance sharing the backend while this
    // instance lives (HB-725 addendum 2): it is treated as freshly
    // written, never as a pre-existing leftover, so a live
    // sibling's just-saved record is not the first victim of this
    // instance's trim. Among keys of equal write age the order is
    // plain lexicographic.
    // The id-keyed collections (pre-keys, signed pre-keys) evict
    // by ascending id instead (HB-1046 addendum 5): ids are minted
    // monotonically, so the smallest id is the oldest generation
    // and the highest id — the current signed pre-key — is evicted
    // last, in this instance and after a restart alike. Write age
    // breaks only (impossible) id ties there.
    const MAX_ADAPTER_PRE_KEYS = 10_000;
    const MAX_ADAPTER_SIGNED_PRE_KEYS = 1_000;
    const MAX_ADAPTER_SESSIONS = 2_000;
    const MAX_ADAPTER_SENDER_KEY_STATES = 1_000;
    const MAX_ADAPTER_PEER_IDENTITIES = 10_000;
    // HB-795 addendum 93: retained message secrets mirror the
    // in-memory store's 10.000-entry budget.
    const MAX_ADAPTER_MESSAGE_SECRETS = 10_000;
    // HB-788: the retired sender-key id collection is bounded by the
    // same 1,000-state-key budget the in-memory store applies to its
    // retiredSenderKeyIds map (MAX_SENDER_KEY_STATES there) — the cap
    // counts STATE KEYS, not ids; the per-state-key id list stays
    // bounded by the provider, exactly as in the in-memory store.
    const MAX_ADAPTER_RETIRED_SENDER_KEY_STATES = 1_000;
    // HB-1044 addendum 1: the group holder snapshot collection
    // takes the same 1,000-group budget (the in-memory store
    // bounds its holder map by MAX_SENDER_KEY_STATES); the
    // per-group holder list stays bounded by the provider's
    // 1,024-member snapshot cap.
    const MAX_ADAPTER_GROUP_HOLDER_STATES = 1_000;
    // HB-627 addendum 9: the prune-tombstone collection mirrors
    // the session budget (one slot per session address).
    const MAX_ADAPTER_TOMBSTONE_STATES = 2_000;
    const MAX_PRUNE_TOMBSTONES_PER_ADDRESS = 64;
    // Write-order tracking for eviction (HB-725 addendum 1): a
    // per-collection map from full key to the sequence number of this
    // instance's most recent write of that key. Instance state only —
    // the KV contract carries no insertion order, and module-level
    // state is forbidden by the dual-package rule. Entries are pruned
    // to the live key set on every trim (see enforceCap), and the
    // outer map's only keys are the six collection prefixes, so the
    // tracking is bounded by the collections' own sizes.
    const writeOrderByCollection = new Map();
    // HB-725 addendum 2: per-collection snapshot of the keys present
    // at this instance's first trim of that collection. Membership
    // is what separates a pre-existing leftover (age 0, evicted
    // first) from a key a sibling instance saved afterwards (treated
    // as fresh). Pruned to the live key set on every trim, like the
    // write-order map, so it stays bounded by the collection's size.
    const baselineByCollection = new Map();
    // HB-725 addenda 10 + 11: the clear epoch each
    // collection's baseline was fixed under. The epoch is
    // shared namespace state (sharedChains), so a sibling
    // instance's clear is visible here even though this
    // instance's maps are its own: when the epoch moves, the
    // baseline and write order restart — every key now
    // present arrived after the clear. Keying on the epoch
    // also covers a collection this instance never trimmed
    // before the clear, whose baseline the clearing
    // instance's own reset could not reach.
    const baselineEpochByCollection = new Map();
    let writeSequence = 0;
    const writeOrderFor = (innerPrefix) => {
        let order = writeOrderByCollection.get(innerPrefix);
        if (order === undefined) {
            order = new Map();
            writeOrderByCollection.set(innerPrefix, order);
        }
        return order;
    };
    // HB-1046 addendum 6: a load-hit stamp is recency
    // bookkeeping, not collection state — read-heavy load
    // over a flooded backend grew the stamp map with every
    // distinct key ever loaded, unbounded between trims
    // (invariant A). The stamp map is capped at the
    // collection's own cap: past it the oldest stamps are
    // evicted (their keys age by the baseline/fresh rules
    // at the next trim, like keys this instance never
    // stamped), so stamp memory stays proportional to the
    // collection budget, never to the load history.
    const stampWriteOrder = (innerPrefix, fullKey, cap) => {
        const order = writeOrderFor(innerPrefix);
        writeSequence += 1;
        order.delete(fullKey);
        order.set(fullKey, writeSequence);
        while (order.size > cap) {
            const oldest = order.keys().next();
            if (oldest.done) {
                break;
            }
            order.delete(oldest.value);
        }
        return order;
    };
    // HB-725: eviction runs AFTER the save it belongs to, so it must
    // never turn that successful save into a failure, and it must
    // never evict the record that was just saved. The deterministic
    // key order below would otherwise happily pick the just-saved
    // key itself (a session whose address sorts first, the smallest
    // pre-key id), and a backend throw mid-eviction would reject a
    // save whose record is already durably stored. So: the
    // just-saved full key is excluded from the victim candidates of
    // this call, every eviction is surfaced through noteEvictions,
    // and any eviction failure is swallowed here — the collection
    // may stay over its cap until the next save retries the trim.
    const enforceCap = async (innerPrefix, cap, numericIds, kind, protectedFullKey, protectedValue, rescueOrigin) => {
        // HB-725 add. 3: victims already deleted when a later delete
        // fails must still be counted and notified; the catch below
        // reports this subset instead of dropping it silently.
        const deletedVictims = [];
        const deletedVictimValues = new Map();
        let evictionsNoted = false;
        try {
            // HB-725 addenda 10 + 11: a clear by ANY instance
            // of this namespace bumps the shared epoch; this
            // instance's eviction state restarts with it. The
            // restart runs before the just-saved key is
            // stamped, so post-clear stamps survive it, and a
            // collection first trimmed after a clear starts
            // from an empty baseline instead of fixing one
            // over post-clear keys. The one fixation that is
            // not a restart is the first ever, under epoch 0
            // (no clear has happened): pre-existing keys are
            // the baseline there, as addendum 2 wrote.
            const epoch = sharedChains.epoch;
            if (baselineEpochByCollection.get(innerPrefix) !== epoch) {
                if (baselineEpochByCollection.has(innerPrefix) || epoch !== 0) {
                    baselineByCollection.set(innerPrefix, new Set());
                    writeOrderByCollection.delete(innerPrefix);
                }
                baselineEpochByCollection.set(innerPrefix, epoch);
            }
            // HB-725 addendum 1, second half: stamp the just-saved key
            // with this instance's write order BEFORE victims are
            // chosen. Serialization (serializeCollection) stops two
            // trims from working off overlapping snapshots, but on its
            // own it does not save the earlier record: the later save's
            // trim lists fresh state in which the earlier save's key
            // may sort FIRST, and key order alone would pick it as the
            // victim even though its save already resolved. Oldest-
            // written-first victim order (see the policy above) makes
            // a record this instance just wrote the LAST candidate,
            // behind every pre-existing and older-written key.
            const writeOrder = stampWriteOrder(innerPrefix, protectedFullKey, cap);
            // HB-982 addendum 70: the cap counts only keys whose
            // suffix is a valid id of this collection — foreign
            // keys under the prefix (a sibling writer's
            // `pre-key:foreign1`) inflated the excess and
            // evicted legitimate records while the foreign keys
            // themselves survived. A non-id key neither counts
            // toward the cap nor becomes a victim; the
            // just-saved key always counts (it is a valid id
            // by construction).
            const fullPrefix = key(innerPrefix);
            const isCollectionKey = (candidate) => {
                if (candidate === protectedFullKey) {
                    return true;
                }
                const suffix = candidate.slice(fullPrefix.length);
                if (numericIds) {
                    // HB-982 addendum 82: the numeric branch must
                    // judge ids exactly like the read side
                    // (canonicalPreKeyIdSuffix) — a foreign
                    // `signed-pre-key:007` or `:0` counted toward
                    // the cap yet aged as freshest (absent from
                    // baseline and write order), so it was never
                    // a victim: the slot was lost permanently and
                    // legitimate records evicted early.
                    return canonicalPreKeyIdSuffix(suffix) !== undefined;
                }
                return suffix.length > 0 && suffix.length <= MAX_KEY_LENGTH && !KEY_FORBIDDEN_CHARS.test(suffix);
            };
            // HB-725 addendum 4: trim from the cap-valid subset
            // (see listInnerForTrim) — a corrupt own key must
            // not disable the trim for every later save.
            // HB-725 addendum 5: the subset is the bounded
            // trim snapshot — the counted total (not the
            // collected subset) judges the excess, so a
            // collection past the old 50.000-key walk cap
            // trims down over successive saves instead of
            // never trimming again.
            const trimList = await listInnerForTrim(innerPrefix, isCollectionKey);
            const validKeys = trimList.keys;
            const validTotal = trimList.acceptedTotal;
            // Prune the write-order tracking to the keys that actually
            // exist, so it stays bounded by the collection's own size
            // (invariant A) no matter how many distinct keys a
            // long-lived instance writes over its lifetime. A
            // truncated walk cannot prove a tracked key gone,
            // so pruning waits for a complete walk.
            const present = new Set(validKeys);
            if (!trimList.truncated) {
                for (const tracked of writeOrder.keys()) {
                    if (!present.has(tracked)) {
                        writeOrder.delete(tracked);
                    }
                }
            }
            // HB-725 addendum 2: the first trim of a collection fixes
            // its baseline — the keys that count as pre-existing.
            // Later trims only prune the baseline to the live set;
            // a key absent from BOTH maps arrived after the baseline
            // (a sibling instance's live write) and ages as fresh.
            let baseline = baselineByCollection.get(innerPrefix);
            if (baseline === undefined) {
                baseline = new Set(validKeys);
                baselineByCollection.set(innerPrefix, baseline);
            }
            else if (!trimList.truncated) {
                for (const tracked of baseline) {
                    if (!present.has(tracked)) {
                        baseline.delete(tracked);
                    }
                }
            }
            if (validTotal <= cap) {
                // A save that fits breaks any eviction ping-pong chain
                // (HB-759): eviction notification suppression lifts.
                evictionNoticeSuppressed = false;
                lastNotifiedEvictedValues = new Map();
                return;
            }
            // HB-759 addendum 1: an over-cap save whose own key was
            // NOT in the last notified batch is not a hop of the
            // hook's rescue chain — a rescue writes back a key the
            // hook was just told about — so the suppression lifts
            // for this save and its evictions are delivered. The
            // chain itself stays suppressed: every rescue hop's
            // protected key IS in the batch that provoked it.
            // HB-759 addendum 4: membership is not enough — the
            // hop must also carry the evicted bytes, or have
            // been issued by the hook during delivery of the
            // batch that evicted its key (see
            // serializeCollection). A freed key reused with a
            // fresh value by anyone else is genuine reuse, and
            // its victim is notified like any other eviction.
            const rescueHop = (rescueOrigin && lastNotifiedEvictedValues.has(protectedFullKey)) || isRescueHop(protectedFullKey, protectedValue);
            if (evictionNoticeSuppressed && !rescueHop) {
                evictionNoticeSuppressed = false;
            }
            const prefixLength = fullPrefix.length;
            const writeAge = (candidate) => writeOrder.get(candidate) ?? (baseline.has(candidate) ? 0 : writeSequence);
            // HB-695 addendum 13: sender-key victim selection
            // mirrors the in-memory store's CURRENT-class
            // protection (HB-695 addendum 10) — the adapter's
            // write-age-only order evicted a quiet group's
            // CURRENT slot while its peer-previous fallback
            // survived, wedging the group on every production
            // backend. Previous slots are victims first; a
            // CURRENT slot (own:/peer:, and any key outside
            // the provider's naming) only when no previous
            // slot remains.
            const senderKeyClass = (candidate) => innerPrefix === 'sender-key:' && candidate.slice(prefixLength).startsWith('peer-previous:') ? 0 : 1;
            // HB-1046 addendum 5: for the numeric collections
            // (pre-keys, signed pre-keys) ascending id order IS
            // the victim order — write age only breaks ties.
            // The stable write-age sort below used to override
            // the numeric order, so a bulk save that wrote the
            // current signed pre-key (the highest id, the one
            // loadSignedPreKey answers) before lower ids
            // evicted that current key first, while the same
            // collection after a restart trimmed by id — one
            // store, two policies. Ids are minted
            // monotonically, so the smallest id is the oldest
            // generation and the highest id (the current key)
            // is evicted last; the just-saved key stays
            // protected by the victim filter below either way.
            const sorted = [...validKeys].sort((a, b) => {
                if (numericIds) {
                    const byId = Number(a.slice(prefixLength)) - Number(b.slice(prefixLength));
                    return byId !== 0 ? byId : writeAge(a) - writeAge(b);
                }
                return a < b ? -1 : a > b ? 1 : 0;
            });
            if (!numericIds) {
                // Oldest-written first: Array.prototype.sort is
                // stable, so this reorders the deterministic key
                // order above by write age while keeping key
                // order among keys of equal age (in particular
                // among baseline keys, age 0). A key in neither
                // map appeared after this instance's baseline —
                // a sibling instance's fresh write (HB-725
                // addendum 2) — so it ages as the newest, behind
                // every key this instance wrote itself.
                // HB-695 addendum 13: the sender-key class
                // ranks ahead of write age (previous slots
                // first, CURRENT last).
                sorted.sort((a, b) => senderKeyClass(a) - senderKeyClass(b) || writeAge(a) - writeAge(b));
            }
            // HB-725 addendum 5: the excess is judged on the
            // counted total; the victims come from the
            // collected subset, so a truncated walk trims
            // what it collected and the next save continues.
            // HB-725 addendum 7: one save's trim work is
            // capped — a collection flooded to 50.001 keys
            // against a 10.000 cap used to run 40.002
            // sequential backend gets and deletes inside
            // the triggering save (every later save of the
            // collection queued behind it). The remainder
            // is trimmed by the next saves, exactly like a
            // truncated walk's remainder.
            const excess = validTotal - cap;
            const victims = sorted
                .filter((candidate) => candidate !== protectedFullKey)
                .slice(0, Math.min(excess, MAX_TRIM_VICTIMS_PER_SAVE));
            // HB-1046 addendum 9 (fix1741): the victim list is
            // frozen at sort time, but the value reads and
            // deletes below await the backend per victim — a
            // load hit landing in that window stamps the
            // victim fresh (the addendum 1/3/4/8 protection)
            // yet the frozen list still evicted it. Pin the
            // selection sequence; a victim stamped after it
            // is re-judged at delete time and skipped.
            const victimSelectionSequence = writeSequence;
            // HB-759 addendum 4: read each victim's stored bytes
            // before deleting it, so the delivered batch can
            // fingerprint what was evicted. A victim whose bytes
            // cannot be read is still deleted; its fingerprint
            // simply never matches a later save (see
            // noteEvictions).
            // HB-982 addendum 211 (fix1801): the reads exist
            // only for a batch noteEvictions will actually
            // deliver. With no hook, mid-delivery, or under
            // sticky suppression the batch returns before any
            // fingerprint is computed, so up to 1.000 victim
            // gets (network round-trips on the bundled
            // backends) were paid and discarded whole on
            // every trim. The counts and deletes below do
            // not need the bytes.
            const victimValues = deletedVictimValues;
            const willNotify = onEvict !== undefined && !notifyingEvictions && !evictionNoticeSuppressed;
            // fix2088 (HB-982 addendum 245): the victim reads
            // share one aggregate budget per trim — once it is
            // spent no further victim value is read at all, and
            // a value that would carry retention past it is not
            // retained, so its fingerprint degrades exactly
            // like an unreadable victim's (addendum 121) while
            // the deletes and the eviction notice proceed.
            let victimCharsRead = 0;
            for (const victim of willNotify ? victims : []) {
                if (victimCharsRead >= MAX_TRIM_VICTIM_READ_CHARS) {
                    break;
                }
                try {
                    const stored = await storeMethods.get(victim);
                    if (typeof stored === 'string') {
                        victimCharsRead += stored.length;
                    }
                    // HB-982 addendum 121: this direct backend read
                    // bypasses the capped funnel every other read
                    // takes — a foreign oversize value under a
                    // collection key was retained whole and
                    // sha256'd whole for its fingerprint. A value
                    // past the write cap can never be one this
                    // store wrote, so its fingerprint could never
                    // match a legitimate rescue save either;
                    // retain only values within the cap.
                    if (typeof stored === 'string' && stored.length <= MAX_VALUE_LENGTH && victimCharsRead <= MAX_TRIM_VICTIM_READ_CHARS) {
                        victimValues.set(victim, stored);
                    }
                }
                catch {
                    // The trim proceeds; only the rescue judgement
                    // for this key degrades to fresh-reuse.
                }
            }
            // Delete every victim BEFORE any hook runs (HB-759): the
            // hook observes the collection already trimmed, and its own
            // writes cannot interleave with this loop's deletions.
            for (const victim of victims) {
                assertOpen();
                // fix1741: skip a victim a load (or save) stamped
                // after selection — it is no longer the cold
                // record the sort judged, and the next save's
                // trim re-judges the collection whole.
                if ((writeOrder.get(victim) ?? 0) > victimSelectionSequence) {
                    continue;
                }
                await storeMethods.delete(victim);
                deletedVictims.push(victim);
            }
            evictionsNoted = true;
            noteEvictions(kind, deletedVictims, victimValues);
        }
        catch {
            // Eviction is bookkeeping after a successful save (HB-725):
            // its failure is reported through the missing trim, never
            // by rejecting the save whose record is already stored.
            // The victims that DID get deleted are still surfaced
            // (HB-725 add. 3) — a partial failure must not turn a
            // real eviction into a silent one.
            if (!evictionsNoted && deletedVictims.length > 0) {
                noteEvictions(kind, deletedVictims, deletedVictimValues);
            }
        }
    };
    // HB-725 addendum 1: a save and its cap trim must be atomic with
    // respect to other saves of the SAME collection. The HB-725 fix
    // protected only the calling save's own key, so two concurrent
    // saves trimmed from overlapping snapshots: one call's trim could
    // delete the record another in-flight save had just written (and
    // that save still resolved successfully), and the overlapping
    // trims counted the same victim twice. Serializing set+trim per
    // collection makes each trim list exactly the state its
    // predecessors left behind, and the write-order victim selection
    // in enforceCap keeps that later trim from picking a
    // predecessor's just-written record as its victim. The stored
    // chain tail swallows a
    // failed save so it cannot poison later saves of the collection;
    // the caller still receives its own rejection through the
    // returned promise. The chain map is bounded by construction —
    // its only keys are the six collection prefixes, the
    // pairing-window slot (HB-732 addendum 1) and the four bare
    // slots (HB-1014 addendum 1).
    const collectionTails = sharedChains.tails;
    // HB-1014: clearAll bumps this generation before waiting the
    // chains out. A serialized task issued before the clear but
    // still queued behind a slow predecessor observes the newer
    // generation when its turn comes and is skipped, so a save
    // issued before a logout can never land after the clear that
    // reported the namespace empty. The generation lives on the
    // shared chains (addendum 3), so a sibling instance's queued
    // tasks observe this instance's clear too.
    const serializeCollection = (innerPrefix, task) => {
        const epoch = sharedChains.epoch;
        // HB-759 addendum 4: a save issued while an eviction
        // batch is being delivered was issued BY the hook (or
        // synchronously under it) — capture that origin here,
        // at issue time, because the task itself runs after
        // delivery ends. enforceCap judges such a save a
        // rescue hop when its key is in the delivered batch,
        // even when the bytes it writes differ from the
        // evicted record's (a hook re-saving a session it
        // re-serialised); a save issued any other time is
        // judged by value identity alone.
        const rescueOrigin = notifyingEvictions;
        // HB-1059 addendum 1: the chain is depth-capped like
        // the apply queue (MAX_APPLY_QUEUE_DEPTH). Behind a
        // stalled backend every save used to queue silently —
        // unbounded promise retention, and no signal to the
        // caller that its write was parked behind hundreds of
        // others. Past the cap the save refuses structured at
        // issue time; the caller can retry once the backend
        // drains. The depth counts queued + running tasks and
        // is released exactly once, when the task settles.
        const depth = sharedChains.depths.get(innerPrefix) ?? 0;
        if (depth >= MAX_SERIALIZE_QUEUE_DEPTH) {
            return fail('queue-full', `the auth-state ${innerPrefix} write queue is full (${MAX_SERIALIZE_QUEUE_DEPTH} writes pending)`, { collection: innerPrefix });
        }
        sharedChains.depths.set(innerPrefix, depth + 1);
        const previous = collectionTails.get(innerPrefix) ?? Promise.resolve();
        // HB-1014 addendum 4: an epoch-stale task used to resolve
        // undefined — a queued save reported success while its
        // record was silently dropped, even when the clearAll
        // that bumped the epoch then FAILED and the namespace
        // stayed live. Reject structured instead; the chain tail
        // below still swallows it so later tasks are unaffected.
        // HB-1014 addendum 5: the epoch alone left a window —
        // a save issued AFTER the bump but while the sweep was
        // still deleting captured the new epoch, chained onto
        // an already-resolved tail, and landed mid-sweep: the
        // sweep then deleted a record its save had reported
        // stored, or a brand-new key survived the logout
        // entirely. The gate therefore also refuses while any
        // sweep is running (clearDepth), and clearAll bumps
        // the epoch once more when its sweep ends, so a task
        // issued during the sweep but gated only afterwards
        // is epoch-stale too. A save issued during a clear
        // fails structured, never resolves-then-vanishes.
        const result = previous.then(() => epoch === sharedChains.epoch && sharedChains.clearDepth === 0
            ? task(rescueOrigin)
            : fail('cleared', 'the auth state was cleared before this queued write could land'));
        // HB-1043 addendum 24: the tail settles only when
        // the task's backend writes have REALLY settled —
        // a task whose write lost its timeout race used to
        // settle the tail at the timeout verdict while the
        // write was still in flight, so the next save (or
        // clearAll's sweep) resolved first and the late
        // landing overwrote, deleted, or resurrected
        // records behind it. The caller still receives
        // the timeout verdict at the bound through
        // `result`; only the chain waits. The depth
        // release rides the tail for the same reason: a
        // parked write still occupies its queue slot.
        const tail = result.then(() => storeMethods.drainWrites(false), () => storeMethods.drainWrites(false));
        collectionTails.set(innerPrefix, tail);
        // HB-1015 addendum 59 (fix1873): the tail can now
        // reject with a drain verdict — the depth release
        // rides both settlements, never an orphan.
        const releaseDepth = () => {
            sharedChains.depths.set(innerPrefix, Math.max(0, (sharedChains.depths.get(innerPrefix) ?? 1) - 1));
        };
        void tail.then(releaseDepth, releaseDepth);
        return result;
    };
    // fix1279 + fix1280 (HB-725 addenda 12 + 13): a
    // backend at its entry ceiling refuses a new key
    // before the collection trim can free a slot, so
    // every collection save retries write-after-trim —
    // but only on a ceiling verdict. The sender-key
    // loop this generalizes retried every KernelError
    // 64 times, hammering a sick backend 65 writes
    // deep; a non-ceiling failure now propagates at
    // once. The ceiling verdicts are the file store's
    // file-too-large and the in-memory ceiling's
    // corrupt-record carrying its entry count.
    const isBackendCeilingVerdict = (error) => {
        try {
            if (!isKernelError(error)) {
                return false;
            }
            if (error.code === 'auth-state/file-too-large') {
                return true;
            }
            return error.code === 'auth-state/corrupt-record' && typeof error.context?.['entries'] === 'number';
        }
        catch {
            return false;
        }
    };
    const setWithCeilingTrimRetry = async (innerKey, value, trim) => {
        let written = false;
        for (let attempt = 0; attempt < 64 && !written; attempt += 1) {
            try {
                await set(innerKey, value);
                written = true;
            }
            catch (error) {
                if (!isBackendCeilingVerdict(error)) {
                    throw error;
                }
                // One trim batch may not free enough room
                // under a backend ceiling far above the
                // collection cap; keep trimming (each
                // batch shrinks the collection) until
                // the write lands.
                await trim();
            }
        }
        if (!written) {
            await set(innerKey, value);
        }
    };
    const credsStore = {
        async load() {
            const text = await get('creds');
            return text === undefined ? undefined : decodeCredentials(text);
        },
        async save(creds) {
            // HB-1014 addendum 1: the bare slots join a serialization
            // chain like the collections, so clearAll's epoch + tail
            // wait covers them — an in-flight creds save issued
            // before a clear used to land after it and resurrect the
            // logged-out credentials.
            const encoded = encodeCredentials(creds);
            await serializeCollection('creds', async () => {
                await set('creds', encoded);
            });
        },
        async clear() {
            assertOpen();
            // HB-1043 addendum 49: the clear takes
            // clearAll's epoch discipline — the two
            // deletes used to ride their own chains with
            // no generation bump, so a creds save issued
            // after the creds delete landed (while the
            // window delete was still in flight) chained
            // onto a settled tail and survived the clear
            // it was issued inside. Bumping the epoch and
            // raising the sweep depth in one synchronous
            // step refuses every queued or mid-sweep save
            // structured; the tails are waited out so an
            // in-flight save lands BEFORE the deletes,
            // never after them.
            sharedChains.epoch += 1;
            sharedChains.clearDepth += 1;
            try {
                await Promise.all([collectionTails.get('creds') ?? Promise.resolve(), collectionTails.get('pairing-window') ?? Promise.resolve()]);
                assertOpen();
                // fix1282 (HB-732 addendum 6): both deletes
                // are attempted and failures reported after,
                // clearAll's discipline — a window delete
                // failing behind a landed creds delete used
                // to leave the old identity's spent pairing
                // budget stored for the next identity, and a
                // creds delete failing first hid the window
                // state entirely.
                let firstFailure;
                let failureCount = 0;
                const noteFailure = (err) => {
                    failureCount += 1;
                    if (firstFailure === undefined)
                        firstFailure = err;
                };
                try {
                    await storeMethods.delete(key('creds'));
                }
                catch (err) {
                    noteFailure(err);
                }
                // HB-732 addendum 5: the pairing budget is per
                // creds identity — clearing the credentials
                // clears the window with them, or the next
                // identity paired on this store inherits a
                // spent budget and starts in `failed`.
                // clearAll already removed both; clear()
                // now matches.
                try {
                    await storeMethods.delete(key('pairing-window'));
                }
                catch (err) {
                    noteFailure(err);
                }
                // HB-1043 addendum 49: a delete that lost
                // its timeout race must not land after
                // the clear reopens the chains and delete
                // a post-clear save (clearAll's drain).
                await storeMethods.drainWrites();
                if (failureCount > 0) {
                    throw firstFailure;
                }
            }
            finally {
                // HB-1015 addendum 59 (fix1873): the drain
                // verdict was already delivered above (or
                // the original error is in flight) — this
                // last drain must not skip the resets.
                await storeMethods.drainWrites().catch(() => undefined);
                sharedChains.clearDepth -= 1;
                sharedChains.epoch += 1;
            }
        },
        async loadPairingWindow() {
            const text = await get('pairing-window');
            if (text === undefined) {
                return undefined;
            }
            const record = parseJsonRecord(text, 'pairing window');
            // HB-1015 addendum 35: the closed key set binds
            // this decode too — an unknown key rode along
            // silently and vanished on the next save.
            assertStoredRecordKeys(record, PAIRING_WINDOW_SAVE_KEYS, 'pairing window');
            const attempts = record['attempts'];
            const windowStartedAt = record['windowStartedAt'];
            // HB-974 addenda 7 + 19: the stored window takes the
            // same domains the save boundary enforces — an
            // attempts count past the written cap and a
            // fractional or astronomical window start are
            // corrupt records, not a spent budget.
            // HB-732 addendum 4: a window start with no
            // attempts is a shape no writer produces (the
            // cleared state is {0, 0}). HB-907 addendum 5:
            // attempts beside a zero start are a window
            // that began at the epoch (a clock reading
            // exactly 0 stamps it) and load as one.
            if (typeof attempts !== 'number' ||
                !Number.isSafeInteger(attempts) ||
                attempts < 0 ||
                attempts > creds_js_1.MAX_PAIRING_ATTEMPTS ||
                typeof windowStartedAt !== 'number' ||
                !Number.isSafeInteger(windowStartedAt) ||
                windowStartedAt < 0 ||
                windowStartedAt > MAX_EPOCH_MS ||
                (attempts === 0 && windowStartedAt > 0) ||
                // HB-907 addendum 3: the load domain mirrors
                // the save domain — a far-future start is a
                // corrupt record here, not a spent budget the
                // machine then clamps silently per restart.
                (0, creds_js_1.isFarFuturePairingWindowStart)(windowStartedAt)) {
                fail('corrupt-record', 'a stored pairing window needs an attempts count within the written cap and an epoch-millisecond windowStartedAt that is not far in the future');
            }
            return { attempts: attempts, windowStartedAt: windowStartedAt };
        },
        async savePairingWindow(window) {
            // HB-1004 add. 9/22: snapshot attempts/windowStartedAt
            // once at the head, validate the locals, and store those
            // locals. Reading the caller's object again after the
            // monotonic-guard await (or through a changing getter)
            // stored a window that was never validated — a refunded
            // attempt budget, or a record loadPairingWindow refuses.
            // HB-1004 addendum 153: the snapshot reads are
            // guarded like the memory store's — a throwing
            // attempts getter escaped raw instead of the
            // invalid-pairing-window verdict.
            // HB-1004 addendum 317: the shape probe is guarded
            // like every sibling site — a raw Array.isArray on
            // a revoked Proxy threw a raw TypeError past the
            // structured verdict this gate exists to produce.
            if (window && typeof window === 'object' && probeIsArray(window) === false) {
                assertSaveRecordKeys(window, PAIRING_WINDOW_SAVE_KEYS, 'a pairing attempt window', 'invalid-pairing-window');
            }
            let attempts;
            let windowStartedAt;
            try {
                attempts = window && typeof window === 'object' && probeIsArray(window) === false ? window.attempts : undefined;
                windowStartedAt =
                    window && typeof window === 'object' && probeIsArray(window) === false ? window.windowStartedAt : undefined;
            }
            catch {
                fail('invalid-pairing-window', 'a pairing attempt window could not be read (an accessor threw)');
            }
            if (typeof attempts !== 'number' ||
                !Number.isSafeInteger(attempts) ||
                attempts < 0 ||
                attempts > creds_js_1.MAX_PAIRING_ATTEMPTS ||
                typeof windowStartedAt !== 'number' ||
                !Number.isSafeInteger(windowStartedAt) ||
                windowStartedAt < 0 ||
                windowStartedAt > MAX_EPOCH_MS ||
                // HB-732 addendum 4: a window start without
                // attempts exempts itself from the monotonic
                // guard below, overwrites a live spent
                // window, and refunds the pairing budget —
                // that mirror shape stays refused. HB-907
                // addendum 5: attempts beside a zero start
                // are an epoch-start window (a clock reading
                // exactly 0 stamps it); the guard below
                // judges the epoch start as the oldest real
                // start, so the refund stays guarded. The
                // cleared state is {0, 0}.
                (attempts === 0 && windowStartedAt > 0) ||
                // HB-907 addendum 1: refuse a far-future start at the
                // boundary — accepted, it poisoned the monotonic guard
                // below and every later real save was dropped as stale.
                (0, creds_js_1.isFarFuturePairingWindowStart)(windowStartedAt)) {
                fail('invalid-pairing-window', 'a pairing attempt window needs an attempts count within the written cap and an epoch-millisecond windowStartedAt that is not far in the future');
            }
            const snapshot = { attempts: attempts, windowStartedAt: windowStartedAt };
            // HB-732 addendum 1: the guard read and the write it
            // protects must be atomic against other pairing-window
            // writes. Unserialized, two fire-and-forget saves both
            // read the same stored window, both passed the monotonic
            // guard, and the stale attempts=1 write landing last
            // refunded the budget attempts=2 had already spent. The
            // save (and the clear below) join one serialization chain
            // for this slot, like the signal collections.
            await serializeCollection('pairing-window', async () => {
                // Monotonic guard (HB-732), the same discipline the pre-key
                // high-water mark below already follows: the client persists
                // the window fire-and-forget, so two writes issued in order
                // can LAND out of order on an async backend, and the stale
                // one would silently refund pairing attempts (or cancel a
                // reset) after a restart. A write is stale when its window
                // started earlier than the stored one, or — same window —
                // its attempt count is lower. The cleared state
                // (windowStartedAt 0, written by reset/validation) is never
                // stale: it carries no window to be older than.
                // HB-907 addendum 5: only the cleared state
                // {0, 0} is never stale — an epoch-start
                // window is the oldest real start.
                if (!(snapshot.attempts === 0 && snapshot.windowStartedAt === 0)) {
                    const currentText = await get('pairing-window');
                    if (currentText !== undefined) {
                        let current;
                        try {
                            const record = parseJsonRecord(currentText, 'pairing window');
                            const currentAttempts = record['attempts'];
                            const startedAt = record['windowStartedAt'];
                            // HB-907 addendum 1: a stored far-future start is
                            // corrupt, not newer (the HB-860 pattern) — leaving
                            // `current` absent lets the real/clamped save land
                            // and overwrite it instead of being dropped as stale
                            // on every restart forever.
                            if (typeof currentAttempts === 'number' &&
                                Number.isSafeInteger(currentAttempts) &&
                                currentAttempts >= 0 &&
                                currentAttempts <= creds_js_1.MAX_PAIRING_ATTEMPTS &&
                                typeof startedAt === 'number' &&
                                Number.isSafeInteger(startedAt) &&
                                startedAt >= 0 &&
                                startedAt <= MAX_EPOCH_MS &&
                                // HB-732 addendum 4: a start-without-
                                // attempts stored shape is corrupt
                                // like a far-future one — leaving
                                // `current` absent lets the coherent
                                // save land and overwrite it. An
                                // epoch-start window ({attempts > 0,
                                // 0}) is coherent (HB-907 addendum 5).
                                !(currentAttempts === 0 && startedAt > 0) &&
                                !(0, creds_js_1.isFarFuturePairingWindowStart)(startedAt)) {
                                current = { attempts: currentAttempts, windowStartedAt: startedAt };
                            }
                        }
                        catch {
                            // A corrupt stored window is loadPairingWindow's
                            // error to report; a save must not be blocked by
                            // it — overwriting is the recovery.
                            current = undefined;
                        }
                        if (current !== undefined &&
                            !(current.attempts === 0 && current.windowStartedAt === 0) &&
                            (snapshot.windowStartedAt < current.windowStartedAt || (snapshot.windowStartedAt === current.windowStartedAt && snapshot.attempts < current.attempts))) {
                            return;
                        }
                    }
                }
                await set('pairing-window', JSON.stringify(snapshot));
            });
        },
        async clearPairingWindow() {
            // HB-732 addendum 1: the clear joins the same chain, so
            // it cannot be overtaken by a save issued before it.
            await serializeCollection('pairing-window', async () => {
                await del('pairing-window');
            });
        }
    };
    // HB-1015 addendum 20: the signed-pre-key load mirrors the
    // save-side signature assert — when an identity is stored,
    // a signed pre-key whose signature does not verify against
    // it is corrupt at load, exactly as saveSignedPreKey
    // refuses to write one. With no identity stored there is
    // nothing to verify against, mirroring the save side.
    // The mirror is temporal, like the save side: the save
    // assert verifies against the identity stored AT SAVE
    // TIME, and a later identity replacement (a reseed) does
    // not retroactively corrupt the records minted under the
    // replaced identity — the provider loads those superseded
    // records precisely to verify them against the old
    // identity and re-mint them (HB-861). saveSignedPreKey
    // therefore stamps each record with a fingerprint of the
    // identity it verified against; a load whose stamp names
    // a different identity than the stored one returns the
    // superseded record for the provider to judge, while a
    // record stamped for the stored identity — or carrying
    // no stamp, like a foreign-seeded record — must verify
    // against the stored identity or be refused.
    const identityFingerprint = (publicKey) => (0, node_crypto_1.createHash)('sha256').update(publicKey).digest('hex');
    const assertStoredSignedPreKey = async (text, record) => {
        const identityText = await get('identity');
        if (identityText !== undefined) {
            const identityPublicKey = decodePair(identityText, 'identity').publicKey;
            const stamped = parseJsonRecord(text, 'signed pre-key')['identityFingerprint'];
            // HB-1015 addendum 27: the stamp this store writes
            // is a sha256 hex digest (64 lowercase hex chars).
            // Any other present stamp shape ('x', a number) is
            // not a superseded record — it is a malformed one:
            // classifying it as superseded skipped signature
            // verification entirely and loaded a garbage-signed
            // record clean. Only a well-formed foreign digest
            // takes the superseded path.
            if (stamped !== undefined && (typeof stamped !== 'string' || !/^[0-9a-f]{64}$/.test(stamped))) {
                fail('corrupt-record', 'a stored signed pre-key record carries a malformed identity fingerprint');
            }
            if (typeof stamped === 'string' && stamped !== identityFingerprint(identityPublicKey)) {
                return record;
            }
            (0, signal_store_js_1.assertSignedPreKeySignatureConsistent)(record.keyPair.publicKey, record.signature, identityPublicKey, (reason) => fail('corrupt-record', `a stored signed pre-key record is inconsistent: ${reason}`));
        }
        return record;
    };
    const signalStore = {
        async loadIdentity() {
            const text = await get('identity');
            return text === undefined ? undefined : decodePair(text, 'identity');
        },
        async saveIdentity(identity) {
            // HB-1004 add. 39: read each key once; guarding one read
            // and encoding a later read stored a pair whose halves
            // never coexisted in the caller's object.
            // HB-1004 addendum 153: the reads are guarded — a
            // throwing publicKey getter escaped raw instead
            // of the invalid-record verdict.
            let publicKey;
            let privateKey;
            try {
                publicKey = identity && typeof identity === 'object' && !Array.isArray(identity) ? identity.publicKey : undefined;
                privateKey =
                    identity && typeof identity === 'object' && !Array.isArray(identity) ? identity.privateKey : undefined;
            }
            catch {
                fail('invalid-record', 'an identity key pair could not be read (an accessor threw)');
            }
            if (identity && typeof identity === 'object' && probeIsArray(identity) === false) {
                assertSaveRecordKeys(identity, IDENTITY_SAVE_KEYS, 'an identity key pair', 'invalid-record');
            }
            // HB-1004 addendum 214: guarded instanceof probes
            // (see isByteArrayValue).
            if (!isByteArrayValue(publicKey) || !isByteArrayValue(privateKey)) {
                fail('invalid-record', 'an identity key pair needs byte-array public and private keys');
            }
            const encoded = encodePair({ publicKey: publicKey, privateKey: privateKey });
            await serializeCollection('identity', async () => {
                await set('identity', encoded);
            });
        },
        async loadRegistrationId() {
            const text = await get('registration-id');
            if (text === undefined) {
                return undefined;
            }
            const value = Number(text);
            // HB-1015 addendum 6: the load mirrors the save
            // domain (≤ 0x3fff) — a seeded 99999 loaded cleanly
            // and only failed far downstream.
            if (!Number.isSafeInteger(value) || value < 0 || value > 0x3fff || String(value) !== text) {
                fail('corrupt-record', 'a stored registration id is not an integer in the registration domain');
            }
            return value;
        },
        async saveRegistrationId(registrationId) {
            // HB-609 addendum 76: the save domain is [1, 0x3fff];
            // the load above still answers a legacy stored 0 so
            // the provider bootstrap can heal it by re-mint.
            const encoded = String(reqId(registrationId, 'registration id', 1, 0x3fff));
            await serializeCollection('registration-id', async () => {
                await set('registration-id', encoded);
            });
        },
        async loadPreKey(keyId) {
            // HB-1015 addendum 23: the disposed verdict binds
            // the sentinel too — after dispose this answered
            // undefined exactly like a live store, hiding the
            // teardown on the engine's most frequent path.
            assertOpen();
            // HB-1015 addendum 19: id 0 is the read-side
            // sentinel for "no one-time pre-key" — the engine
            // asks for it expecting undefined, so an SPK-only
            // pkmsg decrypts instead of failing invalid-record.
            // A stored record AT pre-key:0 stays unreachable
            // (the sentinel never reads it), exactly as the
            // addenda 15/16 save-domain mirror requires.
            if (keyId === 0)
                return undefined;
            // HB-1015 addenda 15/16: the load boundary mirrors
            // the save domain [1, 0x7fffffff] — a stored record
            // at pre-key:0 (or past 2^31) loaded verbatim and
            // was published in bundles the save side refuses.
            const id = reqId(keyId, 'pre-key id', 1, 0x7fffffff);
            const text = await get(`pre-key:${id}`);
            return text === undefined ? undefined : decodePreKey(text, id, false);
        },
        async savePreKey(record) {
            // HB-1004 add. 2/22: snapshot keyId/keyPair once and
            // encode synchronously at the head. Encoding inside the
            // serialized task read the caller's record after a queue
            // wait, so a mutation (or changing getter) stored a body
            // whose keyId did not match its store key.
            // HB-975 addendum 32: an array is not a pre-key record.
            // HB-1004 addendum 214: the probe is guarded — a
            // revoked Proxy record threw a raw TypeError here.
            if (!record || typeof record !== 'object' || probeIsArray(record) !== false) {
                fail('invalid-record', 'a pre-key record must be an object');
            }
            assertSaveRecordKeys(record, PRE_KEY_SAVE_KEYS, 'a pre-key record', 'invalid-record');
            // HB-1004 addendum 153: the record reads are
            // guarded — a throwing keyId/keyPair getter
            // escaped raw instead of invalid-record/invalid-id.
            let rawKeyId;
            let keyPair;
            try {
                rawKeyId = record?.keyId;
                keyPair = record.keyPair;
            }
            catch {
                fail('invalid-record', 'a pre-key record could not be read (an accessor threw)');
            }
            if (isRecord(keyPair)) {
                assertSaveRecordKeys(keyPair, KEY_PAIR_SAVE_KEYS, 'a pre-key keyPair', 'invalid-record');
            }
            const keyId = reqId(rawKeyId, 'pre-key id', 1, 0x7fffffff);
            const encoded = encodePreKey({ keyId, keyPair }, false);
            const inner = `pre-key:${keyId}`;
            await serializeCollection('pre-key:', async (rescueOrigin) => {
                await setWithCeilingTrimRetry(inner, encoded, () => enforceCap('pre-key:', MAX_ADAPTER_PRE_KEYS, true, 'preKey', key(inner), encoded, rescueOrigin));
                await enforceCap('pre-key:', MAX_ADAPTER_PRE_KEYS, true, 'preKey', key(inner), encoded, rescueOrigin);
            });
        },
        async removePreKey(keyId) {
            // HB-1015 addendum 23: disposed binds the sentinel
            // (see loadPreKey).
            assertOpen();
            // HB-1015 addendum 19: removing the 0 sentinel is
            // a no-op — no record lives under it.
            if (keyId === 0)
                return;
            // HB-913 add. 1: the removal joins the collection chain,
            // like the save — a bare del raced an in-flight save of
            // the same id and the save landing after it resurrected
            // the record the removal had already reported gone.
            const id = reqId(keyId, 'pre-key id', 1, 0x7fffffff);
            await serializeCollection('pre-key:', async () => {
                await del(`pre-key:${id}`);
            });
        },
        async preKeyIds() {
            const keys = await listInnerForEnumeration('pre-key:');
            const ids = [];
            for (const fullKey of keys) {
                const suffix = fullKey.slice(key('pre-key:').length);
                // HB-1015 addendum 5: only a canonical in-range
                // suffix is an id (see canonicalPreKeyIdSuffix).
                const id = canonicalPreKeyIdSuffix(suffix);
                if (id !== undefined) {
                    ids.push(id);
                }
            }
            return ids.sort((a, b) => a - b);
        },
        async loadSignedPreKey(keyId) {
            if (keyId !== undefined) {
                const id = reqId(keyId, 'signed pre-key id', 1, 0x7fffffff);
                const text = await get(`signed-pre-key:${id}`);
                return text === undefined ? undefined : assertStoredSignedPreKey(text, decodePreKey(text, id, true));
            }
            // Signed pre-key ids are minted monotonically, so the highest
            // stored id is the most recently saved one — the key/value
            // contract carries no insertion order to consult instead.
            const keys = await listInnerForEnumeration('signed-pre-key:');
            let newest;
            for (const fullKey of keys) {
                const suffix = fullKey.slice(key('signed-pre-key:').length);
                // HB-1015 addendum 5: same canonical suffix
                // discipline as preKeyIds — a foreign suffix
                // outside the minted range must not win "newest".
                const id = canonicalPreKeyIdSuffix(suffix);
                if (id !== undefined && (newest === undefined || id > newest)) {
                    newest = id;
                }
            }
            if (newest === undefined) {
                return undefined;
            }
            const text = await get(`signed-pre-key:${newest}`);
            return text === undefined ? undefined : assertStoredSignedPreKey(text, decodePreKey(text, newest, true));
        },
        async saveSignedPreKey(record) {
            // HB-1004 add. 2/22: snapshot + encode at the head, like
            // savePreKey above. HB-1004 addendum 214: guarded
            // shape probe (see probeIsArray).
            if (!record || typeof record !== 'object' || probeIsArray(record) !== false) {
                fail('invalid-record', 'a signed pre-key record must be an object');
            }
            assertSaveRecordKeys(record, SIGNED_PRE_KEY_SAVE_KEYS, 'a signed pre-key record', 'invalid-record');
            // HB-1004 addendum 153: the record reads are
            // guarded — a throwing keyId/keyPair/signature
            // getter escaped raw instead of invalid-record.
            let rawKeyId;
            let keyPair;
            let signature;
            try {
                rawKeyId = record?.keyId;
                keyPair = record.keyPair;
                signature = record.signature;
            }
            catch {
                fail('invalid-record', 'a signed pre-key record could not be read (an accessor threw)');
            }
            if (isRecord(keyPair)) {
                assertSaveRecordKeys(keyPair, KEY_PAIR_SAVE_KEYS, 'a signed pre-key keyPair', 'invalid-record');
            }
            const keyId = reqId(rawKeyId, 'signed pre-key id', 1, 0x7fffffff);
            const encoded = encodePreKey({ keyId, keyPair, signature }, true);
            const inner = `signed-pre-key:${keyId}`;
            await serializeCollection('signed-pre-key:', async (rescueOrigin) => {
                // HB-625 addendum 15: verify the signature of the
                // exact bytes being stored against the stored
                // identity (when one exists) before the set, so a
                // garbage signature cannot poison the slot.
                const identityText = await get('identity');
                let storedText = encoded;
                if (identityText !== undefined) {
                    const stored = parseJsonRecord(encoded, 'signed pre-key');
                    const identityPublicKey = decodePair(identityText, 'identity').publicKey;
                    (0, signal_store_js_1.assertSignedPreKeySignatureConsistent)(decodeB64Exact(stored['public'], 'signed-pre-key.public', 33, true), decodeB64Exact(stored['signature'], 'signed-pre-key.signature', 64), identityPublicKey, (reason) => fail('invalid-record', `a signed pre-key record is inconsistent: ${reason}`));
                    // HB-1015 addendum 20: stamp the record with
                    // the identity it verified against, so the
                    // load-side mirror can tell a superseded
                    // record (minted under a replaced identity)
                    // from a corrupt one (see
                    // assertStoredSignedPreKey).
                    stored['identityFingerprint'] = identityFingerprint(identityPublicKey);
                    storedText = JSON.stringify(stored);
                }
                await setWithCeilingTrimRetry(inner, storedText, () => enforceCap('signed-pre-key:', MAX_ADAPTER_SIGNED_PRE_KEYS, true, 'signedPreKey', key(inner), storedText, rescueOrigin));
                await enforceCap('signed-pre-key:', MAX_ADAPTER_SIGNED_PRE_KEYS, true, 'signedPreKey', key(inner), storedText, rescueOrigin);
            });
        },
        // HB-864: enumerate the stored signed pre-key ids (same
        // suffix discipline as preKeyIds) so a reseed re-mints only
        // the ids that actually exist instead of probing the whole
        // id space up to the current one.
        async signedPreKeyIds() {
            const keys = await listInnerForEnumeration('signed-pre-key:');
            const ids = [];
            for (const fullKey of keys) {
                const suffix = fullKey.slice(key('signed-pre-key:').length);
                // HB-1015 addendum 5: only a canonical in-range
                // suffix is an id (see canonicalPreKeyIdSuffix).
                const id = canonicalPreKeyIdSuffix(suffix);
                if (id !== undefined) {
                    ids.push(id);
                }
            }
            return ids.sort((a, b) => a - b);
        },
        async loadSession(address) {
            const validAddress = reqAdapterEntryId(address, 'a session address', 'session:');
            const text = await get(`session:${validAddress}`);
            // HB-1015 addendum 6: mirror the save domain — a
            // whitespace-only or over-cap stored session could
            // never have been written by saveSession; it loaded
            // verbatim and failed later as a misleading
            // corrupt-session at encrypt time.
            if (text !== undefined && (text.length > MAX_VALUE_LENGTH || text.trim().length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(text))) {
                fail('corrupt-record', 'a stored session record is empty or outside the value cap');
            }
            // HB-1015 addendum 20: the load also mirrors the
            // save-side deep-shape assert — a stored session
            // whose entries fail assertSerializedSessionConsistent
            // could never have been written by saveSession, and
            // returning it verbatim deferred the diagnosis to a
            // misleading corrupt-session at encrypt time.
            if (text !== undefined) {
                let parsedSession;
                try {
                    parsedSession = JSON.parse(text);
                }
                catch {
                    fail('corrupt-record', 'a stored session record is not a serialized session object');
                }
                // HB-1015 addendum 25: a duplicate JSON key in
                // the stored session text is corruption (see
                // storedJsonHasDuplicateKeys) — the serialized
                // form the engine writes never carries one.
                if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(text)) {
                    fail('corrupt-record', 'a stored session record carries a duplicate JSON key');
                }
                // HB-1015 addendum 29: the session envelope's
                // key set is closed — the serialized form
                // carries {_sessions, version} and nothing
                // else (the map's interior is the engine's
                // shape and stays exempt). A foreign envelope
                // key is a record no writer here produced.
                if (parsedSession !== null &&
                    typeof parsedSession === 'object' &&
                    !Array.isArray(parsedSession) &&
                    Object.keys(parsedSession).some((envelopeKey) => envelopeKey !== '_sessions' && envelopeKey !== 'version')) {
                    fail('corrupt-record', 'a stored session record carries an unknown envelope key');
                }
                const sessions = parsedSession !== null && typeof parsedSession === 'object' && !Array.isArray(parsedSession)
                    ? parsedSession['_sessions']
                    : undefined;
                if (sessions === null ||
                    typeof sessions !== 'object' ||
                    Array.isArray(sessions) ||
                    Object.keys(sessions).length === 0 ||
                    !Object.values(sessions).every((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))) {
                    fail('corrupt-record', 'a stored session record must hold a non-empty _sessions map of session records');
                }
                (0, signal_store_js_1.assertSerializedSessionConsistent)(parsedSession, (reason) => fail('corrupt-record', reason));
                // HB-1046 addendum 8: refresh the session's
                // write-order recency on every load hit, like
                // every sibling capped collection. Sessions
                // were exempted on the premise that saves ride
                // every operation, but failed/duplicate
                // decrypts and provider snapshot reads load a
                // session without saving it — a load-hot,
                // save-cold peer aged at its last save (or the
                // baseline) and was the first eviction victim
                // past the cap.
                const fullKey = key(`session:${validAddress}`);
                stampWriteOrder('session:', fullKey, MAX_ADAPTER_SESSIONS);
                baselineByCollection.get('session:')?.delete(fullKey);
            }
            return text;
        },
        async saveSession(address, serialized) {
            // HB-625 addenda 5/6: an EMPTY or whitespace-only
            // serialized string passes a bare typeof check and is
            // then stored verbatim over a working session, where it
            // only fails later as a misleading corrupt-session error
            // at encrypt time — reject it at the save boundary like
            // the non-string case.
            // HB-625 addendum 9: a whitespace-only address keys the
            // session under a name no real peer lookup can match.
            // Length caps bind before trim/regex scan caller strings
            // whole (HB-982 addendum 16 class).
            // HB-625 addendum 18: an over-cap part is refused
            // here, naming the effective cap, not deep in the
            // backend as a generic invalid-key.
            if (typeof address === 'string' && address.length > entryCapFor('session:')) {
                fail('invalid-id', `a session address must fit the effective ${entryCapFor('session:')}-character entry cap for this namespace`, { cap: entryCapFor('session:') });
            }
            if (typeof address !== 'string' ||
                address.length > entryCapFor('session:') ||
                address.trim().length === 0 ||
                KEY_FORBIDDEN_CHARS.test(address) ||
                typeof serialized !== 'string' ||
                serialized.length > MAX_VALUE_LENGTH ||
                serialized.trim().length === 0 ||
                (0, safe_render_js_1.hasLoneSurrogate)(serialized)) {
                fail('invalid-record', 'a session save needs a non-empty address and a non-empty serialized string');
            }
            // HB-625 addendum 17: the same serialized-shape guard
            // as the in-memory store — a non-JSON or wrong-shaped
            // string used to overwrite a healthy session here
            // too and surface only as a later corrupt-session.
            let parsedSession;
            try {
                parsedSession = JSON.parse(serialized);
            }
            catch {
                fail('invalid-record', 'a session record must be a serialized session object');
            }
            // HB-1015 addendum 25: the save boundary refuses a
            // duplicate JSON key the load side would refuse as
            // corruption — accepting it here would store a
            // record this same store then reports corrupt on
            // every load.
            if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(serialized)) {
                fail('invalid-record', 'a session record carries a duplicate JSON key');
            }
            // HB-1015 addendum 29: the save boundary refuses
            // a foreign envelope key the load side would
            // refuse as corruption (see loadSession).
            if (parsedSession !== null &&
                typeof parsedSession === 'object' &&
                !Array.isArray(parsedSession) &&
                Object.keys(parsedSession).some((envelopeKey) => envelopeKey !== '_sessions' && envelopeKey !== 'version')) {
                fail('invalid-record', 'a session record carries an unknown envelope key');
            }
            const sessions = parsedSession !== null && typeof parsedSession === 'object' && !Array.isArray(parsedSession)
                ? parsedSession['_sessions']
                : undefined;
            if (sessions === null ||
                typeof sessions !== 'object' ||
                Array.isArray(sessions) ||
                Object.keys(sessions).length === 0 ||
                !Object.values(sessions).every((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))) {
                fail('invalid-record', 'a session record must hold a non-empty _sessions map of session records');
            }
            // HB-625 addendum 19: the same deep-shape guard as
            // the in-memory store — a record the provider's
            // load guard refuses must not overwrite a healthy
            // session here either.
            (0, signal_store_js_1.assertSerializedSessionConsistent)(parsedSession, (reason) => fail('invalid-record', reason));
            await serializeCollection('session:', async (rescueOrigin) => {
                await setWithCeilingTrimRetry(`session:${address}`, serialized, () => enforceCap('session:', MAX_ADAPTER_SESSIONS, false, 'session', key(`session:${address}`), serialized, rescueOrigin));
                await enforceCap('session:', MAX_ADAPTER_SESSIONS, false, 'session', key(`session:${address}`), serialized, rescueOrigin);
            });
        },
        async removeSession(address) {
            const validAddress = reqAdapterEntryId(address, 'a session address', 'session:');
            // HB-913: the removal joins the collection chain, like
            // the save — a bare del raced an in-flight save and the
            // save landing after it resurrected the removed session.
            await serializeCollection('session:', async () => {
                await del(`session:${validAddress}`);
            });
        },
        async loadPeerIdentity(identifier) {
            const validIdentifier = reqAdapterEntryId(identifier, 'a peer identifier', 'peer-identity:');
            const text = await get(`peer-identity:${validIdentifier}`);
            // HB-1015 addendum 4: a stored pin that is not a 33-byte
            // prefixed public key could never have been written by
            // savePeerIdentity — corrupt, not a trust record.
            if (text === undefined) {
                return undefined;
            }
            const pinKey = decodeB64Exact(text, 'peer identity', 33, true);
            // HB-1046 addendum 1: refresh the pin's write-order
            // recency on every load hit, mirroring the memory
            // store's delete+set. The adapter judged victims by
            // write order alone, so a pin written once at first
            // contact and only read afterwards aged at the
            // baseline and was the first victim past the cap —
            // voiding identity-change protection for the most
            // active peers on every production backend. The
            // stamp is per-instance state pruned to the live
            // key set on every trim, like the write stamps.
            const fullKey = key(`peer-identity:${validIdentifier}`);
            stampWriteOrder('peer-identity:', fullKey, MAX_ADAPTER_PEER_IDENTITIES);
            baselineByCollection.get('peer-identity:')?.delete(fullKey);
            return pinKey;
        },
        async savePeerIdentity(identifier, identityKey) {
            // The zero-length check is HB-717: an empty key encodes to an
            // empty string the load path rejects as corrupt, so the pin
            // would poison every later trust check for that peer.
            // HB-625 addendum 9: whitespace-only identifiers too.
            // HB-625 addendum 18: name the effective cap (see saveSession).
            if (typeof identifier === 'string' && identifier.length > entryCapFor('peer-identity:')) {
                fail('invalid-id', `a peer identifier must fit the effective ${entryCapFor('peer-identity:')}-character entry cap for this namespace`, { cap: entryCapFor('peer-identity:') });
            }
            if (typeof identifier !== 'string' || identifier.length > entryCapFor('peer-identity:') || identifier.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(identifier)) {
                fail('invalid-record', 'a peer identity save needs a non-empty identifier and a 33-byte prefixed public key');
            }
            // HB-1004 addendum 184: measure the key through
            // reqKeyBytes, whose intrinsic-length failure is
            // wrapped into this surface's invalid-record. The
            // inline intrinsicByteLength call leaked the signal
            // layer's signal/invalid-record for a Proxy-wrapped
            // view, while saveIdentity answered auth-state codes
            // for the same input.
            const validKey = reqKeyBytes(identityKey, 'peer identity key', 33, true);
            // HB-1004 add. 2: encode at the head; the caller's byte
            // array could be mutated while this save queued behind
            // a slow one, storing a pin that was never validated.
            const encoded = encodeB64(validKey);
            await serializeCollection('peer-identity:', async (rescueOrigin) => {
                await setWithCeilingTrimRetry(`peer-identity:${identifier}`, encoded, () => enforceCap('peer-identity:', MAX_ADAPTER_PEER_IDENTITIES, false, 'peerIdentity', key(`peer-identity:${identifier}`), encoded, rescueOrigin));
                await enforceCap('peer-identity:', MAX_ADAPTER_PEER_IDENTITIES, false, 'peerIdentity', key(`peer-identity:${identifier}`), encoded, rescueOrigin);
            });
        },
        async removePeerIdentity(identifier) {
            const validIdentifier = reqAdapterEntryId(identifier, 'a peer identifier', 'peer-identity:');
            // HB-913: the removal joins the collection chain, like
            // the save — a bare del raced an in-flight pin save and
            // the save landing after it resurrected the removed pin.
            await serializeCollection('peer-identity:', async () => {
                await del(`peer-identity:${validIdentifier}`);
            });
        },
        // HB-890: enumerate the stored session addresses and pinned
        // peer identifiers so a reseed to a different identity can
        // drop the state the old identity bound (the removals above
        // do the deleting; these only list).
        async sessionAddresses() {
            const keys = await listInnerForEnumeration('session:');
            // HB-1015 addendum 17: only a suffix the entry-id
            // guard accepts is an address — a foreign bare
            // 'session:' key surfaced "" verbatim, and the
            // reseed sweep consuming this enumeration wedged
            // on removeSession('') refusing it.
            const addresses = [];
            for (const fullKey of keys) {
                try {
                    addresses.push(reqAdapterEntryId(fullKey.slice(key('session:').length), 'a session address', 'session:'));
                }
                catch {
                    // A foreign suffix outside the entry-id
                    // domain names no session this store holds.
                }
            }
            return addresses;
        },
        async peerIdentityIds() {
            const keys = await listInnerForEnumeration('peer-identity:');
            // HB-1015 addendum 17: same suffix discipline as
            // sessionAddresses — a foreign bare
            // 'peer-identity:' key surfaced "" as an id.
            const identifiers = [];
            for (const fullKey of keys) {
                try {
                    identifiers.push(reqAdapterEntryId(fullKey.slice(key('peer-identity:').length), 'a peer identifier', 'peer-identity:'));
                }
                catch {
                    // A foreign suffix outside the entry-id
                    // domain names no pin this store holds.
                }
            }
            return identifiers;
        },
        async loadPreKeyHighWater() {
            const text = await get('pre-key-high-water');
            if (text === undefined) {
                return undefined;
            }
            const value = Number(text);
            // HB-1015 addendum 6: mirror the save domain
            // (≤ 0x7fffffff) at load.
            if (!Number.isSafeInteger(value) || value < 0 || value > 0x7fffffff || String(value) !== text) {
                fail('corrupt-record', 'a stored pre-key high-water mark is not an integer in the pre-key id domain');
            }
            return value;
        },
        async savePreKeyHighWater(mark) {
            const value = reqId(mark, 'pre-key high-water mark', 0, 0x7fffffff);
            // HB-1014 addendum 1: the read-modify-write joins its
            // chain, so clearAll covers it and two concurrent saves
            // cannot interleave the monotonic guard.
            await serializeCollection('pre-key-high-water', async () => {
                const currentText = await get('pre-key-high-water');
                // HB-860: a stored mark that fails the load validation
                // (the same three checks loadPreKeyHighWater applies)
                // used to be read as NaN — or as an unreachable 1e21 —
                // so `value > current` was always false and the save
                // "succeeded" without writing: a corrupt mark locked
                // itself in permanently, and every later load failed.
                // Treat an unparseable stored mark as absent instead
                // (the pairing-window save overwrites a corrupt window
                // the same way), so the new mark is written and a later
                // load reads it back.
                const parsed = currentText === undefined ? undefined : Number(currentText);
                const current = parsed === undefined || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0x7fffffff || String(parsed) !== currentText
                    ? undefined
                    : parsed;
                // Monotonic, matching the in-memory store: a stale writer
                // never moves the mark backwards.
                if (current === undefined || value > current) {
                    await set('pre-key-high-water', String(value));
                }
            });
        },
        // HB-975 addendum 60: enumerate the stored sender-key
        // state keys so a migration can prove its target empty
        // before the first write. Same suffix discipline as
        // sessionAddresses: only a suffix the entry-id guard
        // accepts names a state this store holds.
        async senderKeyStateKeys() {
            const keys = await listInnerForEnumeration('sender-key:');
            const stateKeys = [];
            for (const fullKey of keys) {
                try {
                    stateKeys.push(reqAdapterEntryId(fullKey.slice(key('sender-key:').length), 'a sender-key state key', 'sender-key:'));
                }
                catch {
                    // A foreign suffix outside the entry-id
                    // domain names no state this store holds.
                }
            }
            return stateKeys;
        },
        // HB-795 addendum 93: the stored message-secret slot.
        // The record key is `message-secret:<chatId>:<messageId>`
        // — neither id may carry the ':' separator, so the
        // composite id splits back unambiguously for the
        // chat-clear purge. The value is the canonical base64
        // of the 32-byte secret, decoded under the same
        // canonical discipline as every other slot.
        // HB-795 addendum 107: a save may carry the secret's
        // expiry — it rides as a `<expiresAtMs>.` prefix on
        // the value ('.' is outside the base64 alphabet, so
        // pre-expiry records stay readable verbatim), and
        // the load enforces it like the memory store.
        async saveMessageSecret(chatId, messageId, secret, expiresAtMs) {
            const [validChatId, validMessageId] = reqMessageSecretIds(chatId, messageId);
            // HB-795 addendum 107 + HB-974 addendum 82: the
            // expiry takes the full epoch-ms domain at this
            // boundary too, ceiling included.
            if (expiresAtMs !== undefined && (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0 || expiresAtMs > MAX_EPOCH_MS)) {
                fail('invalid-record', 'message secret expiresAtMs must be a positive epoch-millisecond integer within the epoch-ms domain when present');
            }
            const validSecret = reqKeyBytes(secret, 'message secret', 32);
            // HB-795 addendum 127 (fix1784, adapter facet): a
            // zero or erased-flash fill is refused at this
            // save boundary too, mirroring the memory store
            // and the provider — storing it overwrote a
            // healthy secret with material every load then
            // refused as corrupt. The verdict runs before
            // the already-expired branch below, like the
            // memory store, so a fill carrying a past
            // expiry is refused rather than dropping the
            // live record as dead-on-arrival.
            if ((0, signal_store_js_1.isZeroOrErasedFillBytes)(validSecret)) {
                fail('invalid-record', 'message secret must not be a zero or erased-flash fill');
            }
            const encodedSecret = encodeB64(validSecret);
            const encoded = expiresAtMs === undefined ? encodedSecret : `${expiresAtMs}.${encodedSecret}`;
            const inner = `message-secret:${validChatId}:${validMessageId}`;
            // HB-795 addendum 131 (fix1800): an already-expired
            // secret is dead on arrival. Storing it resolved as
            // saved while enforceCap evicted a live secret to
            // make room, and the next load answered undefined
            // and deleted the corpse — one live record lost
            // per dead save at the cap. Like BoundedMap's
            // already-expired entries (HB-974 addendum 56) it
            // takes no slot: the save resolves, any record
            // under this id is dropped (the overwrite-to-dead
            // outcome a load would have answered anyway), and
            // no live secret is evicted for it.
            if (expiresAtMs !== undefined && Date.now() >= expiresAtMs) {
                await serializeCollection('message-secret:', async () => {
                    await del(inner);
                });
                return;
            }
            await serializeCollection('message-secret:', async (rescueOrigin) => {
                await setWithCeilingTrimRetry(inner, encoded, () => enforceCap('message-secret:', MAX_ADAPTER_MESSAGE_SECRETS, false, 'messageSecret', key(inner), encoded, rescueOrigin));
                await enforceCap('message-secret:', MAX_ADAPTER_MESSAGE_SECRETS, false, 'messageSecret', key(inner), encoded, rescueOrigin);
            });
        },
        async loadMessageSecret(chatId, messageId) {
            const [validChatId, validMessageId] = reqMessageSecretIds(chatId, messageId);
            const inner = `message-secret:${validChatId}:${validMessageId}`;
            const text = await get(inner);
            if (text === undefined) {
                return undefined;
            }
            // HB-795 addendum 107: split the optional expiry
            // prefix and enforce it — an expired secret is
            // dropped and answered undefined, never handed
            // back past the surface it protects. A malformed
            // prefix is corruption, like any other slot.
            const judgeSecretText = (value) => {
                let encodedSecret = value;
                const separator = value.indexOf('.');
                if (separator !== -1) {
                    const stampText = value.slice(0, separator);
                    encodedSecret = value.slice(separator + 1);
                    const expiresAtMs = /^(0|[1-9][0-9]*)$/.test(stampText) ? Number(stampText) : Number.NaN;
                    if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0 || expiresAtMs > MAX_EPOCH_MS) {
                        fail('corrupt-record', 'a stored message secret carries an expiry outside the epoch-ms domain');
                    }
                    if (Date.now() >= expiresAtMs) {
                        return { expired: true };
                    }
                }
                const bytes = decodeB64(encodedSecret, 'message secret');
                if (bytes.length !== 32) {
                    fail('corrupt-record', 'a stored message secret is not 32 bytes');
                }
                return { expired: false, bytes: new Uint8Array(bytes) };
            };
            // HB-1046 addendum 10 (fix1783, adapter facet):
            // refresh write-order recency on a non-expired
            // hit, mirroring the memory store's delete+set
            // and every sibling capped collection here — a
            // secret read for repeated edits/revokes aged at
            // its save (or the flooded-backend baseline) and
            // was the first cap victim ahead of colder,
            // newer secrets. An expired hit never stamps:
            // its record is dropped below.
            const refreshRecency = () => {
                const fullKey = key(inner);
                stampWriteOrder('message-secret:', fullKey, MAX_ADAPTER_MESSAGE_SECRETS);
                baselineByCollection.get('message-secret:')?.delete(fullKey);
            };
            const verdict = judgeSecretText(text);
            if (!verdict.expired) {
                refreshRecency();
                return verdict.bytes;
            }
            // HB-795 addendum 119: the expiry verdict above
            // was read OUTSIDE the collection chain, so a
            // fresh save for this id landing between that
            // read and the queued delete was deleted by the
            // stale record's verdict — the save resolved
            // stored, the next load answered undefined, and
            // the edit/revoke evidence was silently lost.
            // The delete task re-reads the current record
            // inside the chain (the pairing-window /
            // high-water discipline) and drops it only
            // while it is still expired; a fresh record is
            // kept and its bytes are the answer.
            return serializeCollection('message-secret:', async () => {
                const current = await get(inner);
                if (current === undefined) {
                    return undefined;
                }
                const currentVerdict = judgeSecretText(current);
                if (!currentVerdict.expired) {
                    refreshRecency();
                    return currentVerdict.bytes;
                }
                await del(inner);
                return undefined;
            });
        },
        async removeMessageSecret(chatId, messageId) {
            const [validChatId, validMessageId] = reqMessageSecretIds(chatId, messageId);
            await serializeCollection('message-secret:', async () => {
                await del(`message-secret:${validChatId}:${validMessageId}`);
            });
        },
        // HB-795 addendum 93: ids-only enumeration per key
        // type over the same suffix discipline as the
        // dedicated enumerations above. 'sender-key' answers
        // current slots only; the `peer-previous:` fallback
        // prefix is its own type.
        async listIds(type) {
            // HB-1015 addendum 44: the dispose latch is
            // judged before the type verdict — an
            // unrecognised type used to fall through the
            // switch and answer undefined silently, even
            // on a disposed adapter whose valid types
            // refuse closed. An unknown type is a
            // structured refusal, never an empty answer.
            assertOpen();
            const enumerateSuffixes = async (innerPrefix, what) => {
                const keys = await listInnerForEnumeration(innerPrefix);
                const suffixes = [];
                for (const fullKey of keys) {
                    try {
                        suffixes.push(reqAdapterEntryId(fullKey.slice(key(innerPrefix).length), what, innerPrefix));
                    }
                    catch {
                        // A foreign suffix outside the entry-id
                        // domain names no record this store holds.
                    }
                }
                return suffixes;
            };
            switch (type) {
                case 'pre-key': {
                    const keys = await listInnerForEnumeration('pre-key:');
                    const ids = [];
                    for (const fullKey of keys) {
                        const id = canonicalPreKeyIdSuffix(fullKey.slice(key('pre-key:').length));
                        if (id !== undefined)
                            ids.push(String(id));
                    }
                    return ids;
                }
                case 'signed-pre-key': {
                    const keys = await listInnerForEnumeration('signed-pre-key:');
                    const ids = [];
                    for (const fullKey of keys) {
                        const id = canonicalPreKeyIdSuffix(fullKey.slice(key('signed-pre-key:').length));
                        if (id !== undefined)
                            ids.push(String(id));
                    }
                    return ids;
                }
                case 'session':
                    return enumerateSuffixes('session:', 'a session address');
                case 'peer-identity':
                    return enumerateSuffixes('peer-identity:', 'a peer identifier');
                case 'sender-key':
                    return (await enumerateSuffixes('sender-key:', 'a sender-key state key')).filter((stateKey) => !stateKey.startsWith('peer-previous:'));
                case 'sender-key-previous':
                    return (await enumerateSuffixes('sender-key:', 'a sender-key state key')).filter((stateKey) => stateKey.startsWith('peer-previous:'));
                case 'message-secret':
                    return enumerateSuffixes('message-secret:', 'a message-secret id');
                default:
                    return fail('invalid-key-type', 'a signal store key type must be one of pre-key, signed-pre-key, session, peer-identity, sender-key, sender-key-previous, message-secret');
            }
        },
        async loadSenderKeyState(stateKey) {
            const validStateKey = reqAdapterEntryId(stateKey, 'a sender-key state key', 'sender-key:');
            const text = await get(`sender-key:${validStateKey}`);
            if (text === undefined) {
                return undefined;
            }
            const state = decodeSenderKeyState(text);
            // HB-695 addendum 13: a load hit refreshes the
            // slot's write-age stamp, mirroring the
            // in-memory store's load recency — a hot slot
            // read on every group message was evicted ahead
            // of cold filler it had outlived by use.
            const fullKey = key(`sender-key:${validStateKey}`);
            stampWriteOrder('sender-key:', fullKey, MAX_ADAPTER_SENDER_KEY_STATES);
            // HB-695 addendum 18: drop the slot from the
            // flooded-backend baseline like every sibling
            // stamp site — without it, once the capped stamp
            // map evicted this stamp the slot aged at 0 again
            // and a hot slot was evicted ahead of cold ones.
            baselineByCollection.get('sender-key:')?.delete(fullKey);
            return state;
        },
        async saveSenderKeyState(stateKey, state) {
            // HB-625 addendum 9: whitespace-only state keys too.
            if (typeof stateKey !== 'string' || stateKey.length > entryCapFor('sender-key:') || stateKey.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(stateKey)) {
                fail('invalid-id', `a sender-key state key must be a non-empty string without whitespace or control characters, within the effective ${entryCapFor('sender-key:')}-character entry cap for this namespace`);
            }
            // HB-1004 add. 2: encode at the head, like savePreKey.
            const encoded = encodeSenderKeyState(state);
            await serializeCollection('sender-key:', async (rescueOrigin) => {
                // HB-982 addendum 159 interaction: a backend at its
                // entry ceiling refuses the new key before the trim
                // can shrink a foreign-flooded collection, so trim
                // first (the incoming key stays protected) and
                // retry the write — fix1280: on ceiling verdicts
                // only, through the shared helper.
                await setWithCeilingTrimRetry(`sender-key:${stateKey}`, encoded, () => enforceCap('sender-key:', MAX_ADAPTER_SENDER_KEY_STATES, false, 'senderKey', key(`sender-key:${stateKey}`), encoded, rescueOrigin));
                await enforceCap('sender-key:', MAX_ADAPTER_SENDER_KEY_STATES, false, 'senderKey', key(`sender-key:${stateKey}`), encoded, rescueOrigin);
            });
        },
        // HB-695 addendum 2 (adapter facet): the optional durable slot
        // for retired sender-key ids, persisted under the adapter's own
        // key discipline like every other slot — without it the
        // provider's retired-id protection on this backend was
        // in-memory only and a restart forgot every retired id. The
        // provider bounds the list per state key before saving; the
        // adapter validates and persists it verbatim.
        async loadRetiredSenderKeyIds(stateKey) {
            const validStateKey = reqAdapterEntryId(stateKey, 'a retired sender-key state key', 'retired-sender-key-ids:');
            const text = await get(`retired-sender-key-ids:${validStateKey}`);
            if (text === undefined) {
                return undefined;
            }
            let parsed;
            try {
                parsed = JSON.parse(text);
            }
            catch {
                fail('corrupt-record', 'a stored retired sender-key id list is not valid JSON');
            }
            // HB-1015 addendum 25: duplicate JSON keys refuse
            // like every other stored parse (see
            // storedJsonHasDuplicateKeys).
            if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(text)) {
                fail('corrupt-record', 'a stored retired sender-key id list carries a duplicate JSON key');
            }
            if (!Array.isArray(parsed)) {
                fail('corrupt-record', 'a stored retired sender-key id list must be a JSON array of ids');
            }
            // HB-1015 addendum 4: the save-side 64-entry cap and u32
            // id range bind the stored list too — a 1.000-entry list
            // was re-parsed whole on every load.
            // HB-982 addendum 38: the cap counts UNIQUE ids — a
            // stored list of 65 copies of one id is one retired
            // id, not a corrupt record.
            const loadedIds = [];
            const seenLoaded = new Set();
            // HB-982 addendum 75: the load walk takes the
            // save side's examined budget — the unique cap
            // alone let a stored list of millions of copies
            // of one id (inside the 8 MiB value cap) be
            // walked whole on every load.
            let examinedLoaded = 0;
            for (const rawId of parsed) {
                examinedLoaded += 1;
                if (examinedLoaded > 64 * 64) {
                    fail('corrupt-record', 'a stored retired sender-key id list examines more entries than the examined budget');
                }
                const id = reqStoredId(rawId, 'retired sender-key id', 0, 0xffffffff);
                if (seenLoaded.has(id)) {
                    continue;
                }
                if (loadedIds.length >= 64) {
                    fail('corrupt-record', 'a stored retired sender-key id list holds more than 64 entries');
                }
                seenLoaded.add(id);
                loadedIds.push(id);
            }
            // HB-1046 addendum 4: refresh the slot's write-order
            // recency on every load hit, mirroring
            // loadPeerIdentity. Retired ids are written only on
            // rotation and read on every hydration, so
            // write-order-only eviction dropped the most active
            // slots first — and a forgotten retirement
            // re-accepts a stale distribution as a rotation
            // after a restart.
            const fullKey = key(`retired-sender-key-ids:${validStateKey}`);
            stampWriteOrder('retired-sender-key-ids:', fullKey, MAX_ADAPTER_RETIRED_SENDER_KEY_STATES);
            baselineByCollection.get('retired-sender-key-ids:')?.delete(fullKey);
            return loadedIds;
        },
        async saveRetiredSenderKeyIds(stateKey, keyIds) {
            // HB-625 addendum 9: whitespace-only state keys too.
            if (typeof stateKey !== 'string' || stateKey.length > entryCapFor('retired-sender-key-ids:') || stateKey.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(stateKey)) {
                fail('invalid-id', `a retired sender-key state key must be a non-empty string without whitespace or control characters, within the effective ${entryCapFor('retired-sender-key-ids:')}-character entry cap for this namespace`);
            }
            // HB-1004 addendum 214: guarded shape probe (see probeIsArray).
            if (probeIsArray(keyIds) !== true) {
                fail('invalid-record', 'retired sender-key ids must be an array');
            }
            // fix2354 (HB-625 addendum 40): a lawful retired-id
            // array beside a definitive field is a refused
            // save, never ids to persist.
            if (hasDefinitiveSaveMaterialFields(keyIds)) {
                fail('invalid-record', 'retired sender-key ids carried a definitive refusal record');
            }
            // HB-625 addendum 8: the per-state retired-id cap the
            // in-memory store enforces (64) applies here too.
            // HB-982 addendum 38: dedupe during the walk and cap
            // the UNIQUE ids, mirroring the in-memory store — a
            // duplicate-laden save stored every copy verbatim.
            const ids = [];
            const seenIds = new Set();
            let examinedIds = 0;
            // HB-1004 addendum 153: the walk is guarded like
            // the memory store's (addendum 150) — a Proxy
            // iterator throwing mid-walk escaped raw instead
            // of the invalid-record verdict.
            try {
                for (const rawId of keyIds) {
                    examinedIds += 1;
                    if (examinedIds > 64 * 64) {
                        fail('invalid-record', 'retired sender-key ids hold at most 64 entries');
                    }
                    const id = reqId(rawId, 'retired sender-key id', 0, 0xffffffff);
                    if (seenIds.has(id)) {
                        continue;
                    }
                    if (ids.length >= 64) {
                        fail('invalid-record', 'retired sender-key ids hold at most 64 entries');
                    }
                    seenIds.add(id);
                    ids.push(id);
                }
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('invalid-record', 'retired sender-key ids could not be read (an accessor threw)');
            }
            // HB-788: this save used to be a bare set — the sixth
            // signal collection grew without bound (1,001 state keys
            // persisted, zero evictions) while the in-memory store
            // caps the same collection at 1,000, and two concurrent
            // saves could interleave their trims. Serialize + cap it
            // like every other collection; evictions are reported
            // under the existing 'senderKey' kind, the collection's
            // family in both stores' eviction vocabularies.
            const encodedIds = JSON.stringify(ids);
            await serializeCollection('retired-sender-key-ids:', async (rescueOrigin) => {
                await setWithCeilingTrimRetry(`retired-sender-key-ids:${stateKey}`, encodedIds, () => enforceCap('retired-sender-key-ids:', MAX_ADAPTER_RETIRED_SENDER_KEY_STATES, false, 'senderKey', key(`retired-sender-key-ids:${stateKey}`), encodedIds, rescueOrigin));
                await enforceCap('retired-sender-key-ids:', MAX_ADAPTER_RETIRED_SENDER_KEY_STATES, false, 'senderKey', key(`retired-sender-key-ids:${stateKey}`), encodedIds, rescueOrigin);
            });
        },
        // HB-1044 addendum 1 (adapter facet): the optional durable
        // slot for group sender-key holder snapshots, persisted
        // under the adapter's own key discipline like the retired
        // slot above — without it departure detection on this
        // backend was service-memory only and a restart forgot
        // every holder, so a member who left while the service
        // was down kept decrypting under the unrotated chain.
        async loadGroupSenderKeyHolders(groupId) {
            const validGroupId = reqGroupHoldersId(groupId);
            const text = await get(`group-sender-key-holders:${validGroupId}`);
            if (text === undefined) {
                return undefined;
            }
            const parsed = parseJsonRecord(text, 'a stored group sender-key holders record');
            assertStoredRecordKeys(parsed, HOLDERS_SAVE_KEYS, 'a stored group sender-key holders record');
            const keyId = reqStoredId(parsed['keyId'], 'group sender-key holders keyId', 0, 0xffffffff);
            // HB-729 addendum 47: the holder domain is the
            // provider's canonical peer-id domain, mirrored
            // here like the length cap — a ghost spelling
            // stored on this backend is a record the
            // provider refuses on every load.
            const isCanonicalHolderId = (holder, accounts) => {
                const match = /^([A-Za-z0-9_-]{1,64})(?:\.(\d{1,3}))?$/.exec(holder);
                if (!match)
                    return false;
                const rawName = match[1];
                const name = /^[0-9]+$/.test(rawName) ? rawName.replace(/^0+(?=[0-9])/, '') : rawName;
                if (/^[0-9]+$/.test(name) && (name === '0' || name.length > 32))
                    return false;
                if (accounts)
                    return holder === name;
                const deviceId = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
                if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 255)
                    return false;
                return holder === `${name}.${deviceId}`;
            };
            const loadList = (raw, what, accounts = false) => {
                if (!Array.isArray(raw)) {
                    fail('corrupt-record', `${what} must be a JSON array of holder ids`);
                }
                const loaded = [];
                const seenLoaded = new Set();
                let examinedLoaded = 0;
                for (const rawHolder of raw) {
                    examinedLoaded += 1;
                    if (examinedLoaded > 1024 * 64) {
                        fail('corrupt-record', `${what} examines more entries than the examined budget`);
                    }
                    const holder = reqStoredString(rawHolder, 'group sender-key holder');
                    if (holder.length > 256 || holder.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(holder) || !isCanonicalHolderId(holder, accounts)) {
                        fail('corrupt-record', 'a stored group sender-key holder is not a valid holder id');
                    }
                    if (seenLoaded.has(holder)) {
                        continue;
                    }
                    if (loaded.length >= 1024) {
                        fail('corrupt-record', `${what} holds more than 1024 entries`);
                    }
                    seenLoaded.add(holder);
                    loaded.push(holder);
                }
                return loaded;
            };
            const holders = loadList(parsed['holders'], 'a stored group sender-key holders list');
            const previousRaw = parsed['previousHolders'];
            const accountsRaw = parsed['holderAccounts'];
            const snapshot = {
                keyId,
                holders,
                ...(previousRaw !== undefined
                    ? { previousHolders: loadList(previousRaw, 'a stored group sender-key previous holders list') }
                    : {}),
                ...(accountsRaw !== undefined
                    ? { holderAccounts: loadList(accountsRaw, 'a stored group sender-key holder accounts list', true) }
                    : {})
            };
            // HB-1044 addendum 15: a stored baseline missing a
            // holder account blinds departure detection for
            // that account — corrupt here, refused at save.
            if (snapshot.holderAccounts !== undefined) {
                const baseline = new Set(snapshot.holderAccounts);
                for (const holder of snapshot.holders) {
                    if (!baseline.has(holder.replace(/\.\d+$/, ''))) {
                        fail('corrupt-record', 'a stored group sender-key holder accounts baseline does not cover every holder account');
                    }
                }
            }
            // HB-1046 addendum 3: refresh the snapshot's
            // write-order recency on every load hit, mirroring
            // loadPeerIdentity. Holders are written once and
            // read on every send, so write-order-only eviction
            // dropped the most active groups first and their
            // departure-detection baseline with them.
            const fullKey = key(`group-sender-key-holders:${validGroupId}`);
            stampWriteOrder('group-sender-key-holders:', fullKey, MAX_ADAPTER_GROUP_HOLDER_STATES);
            baselineByCollection.get('group-sender-key-holders:')?.delete(fullKey);
            return snapshot;
        },
        async saveGroupSenderKeyHolders(groupId, holders) {
            const validGroupId = reqGroupHoldersId(groupId);
            // HB-1004 addendum 214: guarded shape probe (see probeIsArray).
            if (holders === null || typeof holders !== 'object' || probeIsArray(holders) !== false) {
                fail('invalid-record', 'group sender-key holders must be an object');
            }
            assertSaveRecordKeys(holders, HOLDERS_SAVE_KEYS, 'group sender-key holders', 'invalid-record');
            let keyIdRaw;
            let holdersRaw;
            let previousRaw;
            let accountsRaw;
            try {
                keyIdRaw = holders.keyId;
                holdersRaw = holders.holders;
                previousRaw = holders.previousHolders;
                accountsRaw = holders.holderAccounts;
            }
            catch {
                fail('invalid-record', 'group sender-key holders could not be read (an accessor threw)');
            }
            const keyId = reqId(keyIdRaw, 'group sender-key holders keyId', 0, 0xffffffff);
            // HB-729 addendum 47: the holder domain is the
            // provider's canonical peer-id domain, mirrored
            // here like the length cap — a ghost spelling
            // stored on this backend is a record the
            // provider refuses on every load.
            const isCanonicalHolderId = (holder, accounts) => {
                const match = /^([A-Za-z0-9_-]{1,64})(?:\.(\d{1,3}))?$/.exec(holder);
                if (!match)
                    return false;
                const rawName = match[1];
                const name = /^[0-9]+$/.test(rawName) ? rawName.replace(/^0+(?=[0-9])/, '') : rawName;
                if (/^[0-9]+$/.test(name) && (name === '0' || name.length > 32))
                    return false;
                if (accounts)
                    return holder === name;
                const deviceId = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
                if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 255)
                    return false;
                return holder === `${name}.${deviceId}`;
            };
            const validateList = (raw, what, accounts = false) => {
                if (probeIsArray(raw) !== true) {
                    fail('invalid-record', `${what} must be an array`);
                }
                // fix2353 (HB-625 addendum 39): a lawful holders
                // array beside a definitive field is a refused
                // save, never a snapshot to persist.
                if (hasDefinitiveSaveMaterialFields(raw)) {
                    fail('invalid-record', `${what} carried a definitive refusal record`, { what });
                }
                const copied = [];
                const seen = new Set();
                let examined = 0;
                try {
                    for (const rawHolder of raw) {
                        examined += 1;
                        if (examined > 1024 * 64) {
                            fail('invalid-record', `${what} hold at most 1024 entries`);
                        }
                        if (typeof rawHolder !== 'string') {
                            fail('invalid-record', 'a group sender-key holder must be a non-empty string of at most 256 characters');
                        }
                        const holder = rawHolder;
                        if (holder.length > 256 || holder.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(holder) || !isCanonicalHolderId(holder, accounts)) {
                            fail('invalid-record', 'a group sender-key holder must be a canonical peer id');
                        }
                        if (seen.has(holder)) {
                            continue;
                        }
                        if (copied.length >= 1024) {
                            fail('invalid-record', `${what} hold at most 1024 entries`);
                        }
                        seen.add(holder);
                        copied.push(holder);
                    }
                }
                catch (error) {
                    if (isKernelError(error)) {
                        throw error;
                    }
                    fail('invalid-record', `${what} could not be read (an accessor threw)`);
                }
                return copied;
            };
            const validatedHolders = validateList(holdersRaw, 'group sender-key holders');
            const validatedAccounts = accountsRaw !== undefined ? validateList(accountsRaw, 'group sender-key holder accounts', true) : undefined;
            // HB-1044 addendum 15: the departure baseline must
            // cover every holder account (see the load side).
            if (validatedAccounts !== undefined) {
                const baseline = new Set(validatedAccounts);
                for (const holder of validatedHolders) {
                    if (!baseline.has(holder.replace(/\.\d+$/, ''))) {
                        fail('invalid-record', 'group sender-key holder accounts do not cover every holder account');
                    }
                }
            }
            const encoded = JSON.stringify({
                keyId,
                holders: validatedHolders,
                ...(previousRaw !== undefined
                    ? { previousHolders: validateList(previousRaw, 'group sender-key previous holders') }
                    : {}),
                ...(validatedAccounts !== undefined ? { holderAccounts: validatedAccounts } : {})
            });
            await serializeCollection('group-sender-key-holders:', async (rescueOrigin) => {
                await setWithCeilingTrimRetry(`group-sender-key-holders:${validGroupId}`, encoded, () => enforceCap('group-sender-key-holders:', MAX_ADAPTER_GROUP_HOLDER_STATES, false, 'senderKey', key(`group-sender-key-holders:${validGroupId}`), encoded, rescueOrigin));
                await enforceCap('group-sender-key-holders:', MAX_ADAPTER_GROUP_HOLDER_STATES, false, 'senderKey', key(`group-sender-key-holders:${validGroupId}`), encoded, rescueOrigin);
            });
        },
        // HB-627 addendum 9 (adapter facet): the durable slot for
        // 1:1 session prune tombstones — without it the provider's
        // pruned-message classification on this backend was
        // in-memory only and a restart forgot every eviction.
        async loadSessionPruneTombstones(address) {
            const validAddress = reqAdapterEntryId(address, 'a session prune tombstone address', 'session-prune-tombstones:');
            const text = await get(`session-prune-tombstones:${validAddress}`);
            if (text === undefined) {
                return undefined;
            }
            let parsed;
            try {
                parsed = JSON.parse(text);
            }
            catch {
                fail('corrupt-record', 'a stored session prune tombstone list is not valid JSON');
            }
            // HB-1015 addendum 25: duplicate JSON keys refuse
            // like every other stored parse (see
            // storedJsonHasDuplicateKeys).
            if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(text)) {
                fail('corrupt-record', 'a stored session prune tombstone list carries a duplicate JSON key');
            }
            if (!Array.isArray(parsed)) {
                fail('corrupt-record', 'a stored session prune tombstone list must be a JSON array');
            }
            const loaded = [];
            const loadedIndexByChainId = new Map();
            let examinedLoaded = 0;
            for (const rawEntry of parsed) {
                examinedLoaded += 1;
                if (examinedLoaded > MAX_PRUNE_TOMBSTONES_PER_ADDRESS * 64) {
                    fail('corrupt-record', 'a stored session prune tombstone list examines more entries than the examined budget');
                }
                if (!isRecord(rawEntry)) {
                    fail('corrupt-record', 'a stored session prune tombstone is malformed');
                }
                const entry = rawEntry;
                assertStoredRecordKeys(entry, TOMBSTONE_SAVE_KEYS, 'a stored session prune tombstone');
                const chainId = reqStoredString(entry['chainId'], 'session prune tombstone chain id');
                if (chainId.length > 256 || KEY_FORBIDDEN_CHARS.test(chainId) || typeof entry['wholeChain'] !== 'boolean') {
                    fail('corrupt-record', 'a stored session prune tombstone is malformed');
                }
                assertCanonicalTombstoneChainId(chainId, 'corrupt-record');
                const evictedThrough = reqStoredId(entry['evictedThrough'], 'session prune tombstone counter', 0, 0xffffffff);
                const evictedRanges = entry['evictedRanges'] === undefined
                    ? undefined
                    : decodeEvictedRanges(entry['evictedRanges'], 'session prune tombstone evicted ranges', 0xffffffff);
                if (evictedRanges !== undefined && evictedRanges.some((range) => range.through > evictedThrough)) {
                    fail('corrupt-record', 'a stored session prune tombstone evicted range runs past its eviction watermark');
                }
                // HB-627 addendum 26: a partial prune's ranges
                // must reach its watermark (see
                // tombstoneEvictionCoherent).
                if (!(0, signal_store_js_1.tombstoneEvictionCoherent)(evictedRanges, evictedThrough, entry['wholeChain'])) {
                    fail('corrupt-record', 'a stored session prune tombstone evicted ranges do not reach its eviction watermark');
                }
                // HB-627 addendum 15: a duplicate chainId merges
                // (max watermark, OR whole-chain) exactly like
                // the memory store — first-wins dedupe discarded
                // the wider verdict a foreign or older writer
                // stored second, and a pruned message between
                // the two watermarks classified as replayed.
                const loadedIndex = loadedIndexByChainId.get(chainId);
                if (loadedIndex !== undefined) {
                    const existingLoaded = loaded[loadedIndex];
                    const mergedRanges = existingLoaded.evictedRanges === undefined && evictedRanges === undefined
                        ? undefined
                        : (0, signal_store_js_1.mergeEvictedRanges)([
                            ...(existingLoaded.evictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(existingLoaded.evictedThrough)),
                            ...(evictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(evictedThrough))
                        ]);
                    loaded[loadedIndex] = {
                        chainId,
                        evictedThrough: Math.max(existingLoaded.evictedThrough, evictedThrough),
                        wholeChain: existingLoaded.wholeChain || entry['wholeChain'],
                        ...(mergedRanges !== undefined ? { evictedRanges: mergedRanges } : {})
                    };
                    continue;
                }
                if (loaded.length >= MAX_PRUNE_TOMBSTONES_PER_ADDRESS) {
                    fail('corrupt-record', `a stored session prune tombstone list holds more than ${MAX_PRUNE_TOMBSTONES_PER_ADDRESS} entries`);
                }
                loadedIndexByChainId.set(chainId, loaded.length);
                loaded.push({
                    chainId,
                    evictedThrough,
                    wholeChain: entry['wholeChain'],
                    ...(evictedRanges !== undefined ? { evictedRanges } : {})
                });
            }
            // Read on every decrypt pre-check, written only on
            // eviction: refresh recency on a hit (HB-1046).
            const fullKey = key(`session-prune-tombstones:${validAddress}`);
            stampWriteOrder('session-prune-tombstones:', fullKey, MAX_ADAPTER_TOMBSTONE_STATES);
            baselineByCollection.get('session-prune-tombstones:')?.delete(fullKey);
            return loaded;
        },
        async saveSessionPruneTombstones(address, tombstones) {
            if (typeof address !== 'string' || address.length > entryCapFor('session-prune-tombstones:') || address.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(address)) {
                fail('invalid-id', `a session prune tombstone address must be a non-empty string without whitespace or control characters, within the effective ${entryCapFor('session-prune-tombstones:')}-character entry cap for this namespace`);
            }
            // HB-1004 addendum 214: guarded shape probe (see probeIsArray).
            if (probeIsArray(tombstones) !== true) {
                fail('invalid-record', 'session prune tombstones must be an array');
            }
            // fix2354 (HB-625 addendum 40): a lawful tombstone
            // array beside a definitive field is a refused
            // save, never tombstones to persist.
            if (hasDefinitiveSaveMaterialFields(tombstones)) {
                fail('invalid-record', 'session prune tombstones carried a definitive refusal record');
            }
            const entries = [];
            const indexByChainId = new Map();
            let examinedIds = 0;
            try {
                for (const rawEntry of tombstones) {
                    examinedIds += 1;
                    if (examinedIds > MAX_PRUNE_TOMBSTONES_PER_ADDRESS * 64) {
                        fail('invalid-record', `session prune tombstones hold at most ${MAX_PRUNE_TOMBSTONES_PER_ADDRESS} entries`);
                    }
                    if (!isRecord(rawEntry)) {
                        fail('invalid-record', 'a session prune tombstone must be an object');
                    }
                    const entry = rawEntry;
                    assertSaveRecordKeys(entry, TOMBSTONE_SAVE_KEYS, 'a session prune tombstone', 'invalid-record');
                    let chainId;
                    let evictedThrough;
                    let wholeChain;
                    let evictedRangesRaw;
                    try {
                        chainId = entry['chainId'];
                        evictedThrough = entry['evictedThrough'];
                        wholeChain = entry['wholeChain'];
                        evictedRangesRaw = entry['evictedRanges'];
                    }
                    catch {
                        fail('invalid-record', 'a session prune tombstone could not be read (an accessor threw)');
                    }
                    if (typeof chainId !== 'string' ||
                        chainId.length === 0 ||
                        chainId.length > 256 ||
                        KEY_FORBIDDEN_CHARS.test(chainId) ||
                        typeof wholeChain !== 'boolean') {
                        fail('invalid-record', 'a session prune tombstone is malformed');
                    }
                    assertCanonicalTombstoneChainId(chainId, 'invalid-record');
                    const validCounter = reqId(evictedThrough, 'session prune tombstone counter', 0, 0xffffffff);
                    const validRanges = evictedRangesRaw === undefined
                        ? undefined
                        : validateEvictedRanges(evictedRangesRaw, 'session prune tombstone evicted ranges', 0xffffffff);
                    if (validRanges !== undefined && validRanges.some((range) => range.through > validCounter)) {
                        fail('invalid-record', 'a session prune tombstone evicted range runs past its eviction watermark');
                    }
                    // HB-627 addendum 26: a partial prune's
                    // ranges must reach its watermark (see
                    // tombstoneEvictionCoherent).
                    if (!(0, signal_store_js_1.tombstoneEvictionCoherent)(validRanges, validCounter, wholeChain)) {
                        fail('invalid-record', 'a session prune tombstone evicted ranges do not reach its eviction watermark');
                    }
                    // HB-627 addendum 15: merge duplicates like
                    // the memory store (max watermark, OR
                    // whole-chain) — first-wins stored the
                    // narrower verdict and the wider one was
                    // lost for every later reader.
                    const existingIndex = indexByChainId.get(chainId);
                    if (existingIndex !== undefined) {
                        const existingEntry = entries[existingIndex];
                        const mergedRanges = existingEntry.evictedRanges === undefined && validRanges === undefined
                            ? undefined
                            : (0, signal_store_js_1.mergeEvictedRanges)([
                                ...(existingEntry.evictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(existingEntry.evictedThrough)),
                                ...(validRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(validCounter))
                            ]);
                        entries[existingIndex] = {
                            chainId: chainId,
                            evictedThrough: Math.max(existingEntry.evictedThrough, validCounter),
                            wholeChain: existingEntry.wholeChain || wholeChain,
                            ...(mergedRanges !== undefined ? { evictedRanges: mergedRanges } : {})
                        };
                        continue;
                    }
                    if (entries.length >= MAX_PRUNE_TOMBSTONES_PER_ADDRESS) {
                        fail('invalid-record', `session prune tombstones hold at most ${MAX_PRUNE_TOMBSTONES_PER_ADDRESS} entries`);
                    }
                    indexByChainId.set(chainId, entries.length);
                    entries.push({
                        chainId: chainId,
                        evictedThrough: validCounter,
                        wholeChain: wholeChain,
                        ...(validRanges !== undefined ? { evictedRanges: validRanges } : {})
                    });
                }
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('invalid-record', 'session prune tombstones could not be read (an accessor threw)');
            }
            const encoded = JSON.stringify(entries);
            await serializeCollection('session-prune-tombstones:', async (rescueOrigin) => {
                await setWithCeilingTrimRetry(`session-prune-tombstones:${address}`, encoded, () => enforceCap('session-prune-tombstones:', MAX_ADAPTER_TOMBSTONE_STATES, false, 'session', key(`session-prune-tombstones:${address}`), encoded, rescueOrigin));
                await enforceCap('session-prune-tombstones:', MAX_ADAPTER_TOMBSTONE_STATES, false, 'session', key(`session-prune-tombstones:${address}`), encoded, rescueOrigin);
            });
        }
    };
    // HB-975 addendum 93 (fix1700): expose the shared
    // backend identity on both sub-stores so the
    // migration latch serializes sibling wrappers over
    // this backend and namespace, not only identical
    // wrapper objects.
    Object.defineProperty(credsStore, MIGRATION_BACKEND_IDENTITY_SYMBOL, { value: sharedChains });
    Object.defineProperty(signalStore, MIGRATION_BACKEND_IDENTITY_SYMBOL, { value: sharedChains });
    return {
        credsStore,
        signalStore,
        store,
        namespace,
        evictionCounts() {
            return {
                preKey: evictionCountsByKind.get('preKey') ?? 0,
                signedPreKey: evictionCountsByKind.get('signedPreKey') ?? 0,
                session: evictionCountsByKind.get('session') ?? 0,
                peerIdentity: evictionCountsByKind.get('peerIdentity') ?? 0,
                senderKey: evictionCountsByKind.get('senderKey') ?? 0,
                messageSecret: evictionCountsByKind.get('messageSecret') ?? 0
            };
        },
        async clearAll() {
            assertOpen();
            // HB-1014: join the serialization chains instead of
            // racing them. Bumping the generation first makes every
            // still-queued collection task skip itself (see
            // serializeCollection); waiting the tails out then lets
            // the one in-flight task per collection land BEFORE the
            // delete sweep below, so nothing issued before this
            // clear can resurrect a record after it resolves — the
            // same discipline HB-913 gave single-record removals.
            sharedChains.epoch += 1;
            // HB-1014 addendum 5: raise the sweep depth in the
            // same synchronous step as the epoch bump, so no
            // save can be issued into the gap between them.
            // serializeCollection refuses every task gated
            // while a sweep runs, and the finally below bumps
            // the epoch once more so a task issued during the
            // sweep but gated only after it is stale too.
            sharedChains.clearDepth += 1;
            try {
                await Promise.all([...collectionTails.values()]);
                // HB-1043 addendum 57 (fix1765): drain the
                // write tracker BEFORE the sweep, not only
                // after it. A predecessor instance disposed
                // with a write still parked in the backend
                // released the drain latch, so its tail
                // settled early; this instance inherited
                // the tracker (the tombstone above) and
                // re-armed the latch at construction, so
                // this drain waits the parked write out
                // and the sweep below deletes what it
                // landed instead of the landing
                // resurrecting the record behind a
                // resolved clear.
                await storeMethods.drainWrites();
                // HB-1014 addendum 2: a dispose landing while this
                // clear waited must stop the sweep — assertOpen was
                // only at the head, so the delete loop ran to
                // completion on a closed auth state.
                assertOpen();
                // HB-1015 addendum 3: per-key isolation. One foreign
                // entry in this namespace (over the key cap, NUL-bearing,
                // non-string) used to throw out of the first delete and
                // leave the credentials undeleted — a logout that
                // silently kept the session. Every deletable key is
                // attempted; failures are collected and reported only
                // after the sweep, so the residue is named, never hidden,
                // and never blocks the rest.
                const seen = new Set();
                let firstFailure;
                let failureCount = 0;
                const noteFailure = (err) => {
                    failureCount += 1;
                    if (firstFailure === undefined)
                        firstFailure = err;
                };
                // HB-1014 addendum 6: the bare slots go first,
                // before the enumeration sweep. The sweep stops
                // at the enumeration cap, and a namespace flooded
                // with foreign keys enumerated ahead of creds
                // left the credentials themselves — the one
                // record a logout exists to delete — surviving
                // the clear purely by list position. Deleting
                // the five bare slots up front (creds, identity,
                // registration id, pre-key high-water, pairing
                // window) means the cap can only ever strand
                // collection records, never the credentials.
                for (const bareSlot of ['creds', 'identity', 'registration-id', 'pre-key-high-water', 'pairing-window']) {
                    assertOpen();
                    const bareKey = `${prefix}${bareSlot}`;
                    seen.add(bareKey);
                    try {
                        await storeMethods.delete(bareKey);
                    }
                    catch (err) {
                        noteFailure(err);
                    }
                }
                const listed = await storeMethods.list(prefix);
                assertOpen();
                // HB-1004 addendum 214: guarded shape probe (see probeIsArray).
                if (probeIsArray(listed) !== true) {
                    fail('corrupt-record', 'a backend key list must be an array of key strings');
                }
                // fix2191 (HB-1015 addendum 120): a definitive
                // field on the sweep's list array refuses it
                // like a non-array answer — the bare slots
                // above are already deleted, and no collection
                // key is swept from a refused listing.
                if (isDefinitiveRefusalRecord(listed)) {
                    fail('corrupt-record', 'a backend key list carried a definitive refusal record');
                }
                let enumerated = 0;
                let walked = 0;
                // HB-1004 addendum 146: a throwing element getter
                // mid-sweep is collected as a failure and reported
                // after the sweep — never a raw escape that hides
                // which keys were already deleted.
                // HB-1004 addendum 153: the iterator acquisition
                // is collected the same way — it threw raw before
                // the sweep could report anything.
                let listedIterator;
                let listedNext;
                try {
                    // fix2415 (HB-1015 addendum 138): the sweep's
                    // list carriers judge like the snapshot walks'
                    // (see acquireJudgedIterator) — a definitive
                    // iterator method, iterator or next collects
                    // the corrupt-record failure and sweeps no
                    // collection key.
                    const judged = acquireJudgedIterator(listed, 'a backend key list');
                    listedIterator = judged.iterator;
                    listedNext = judged.next;
                }
                catch (error) {
                    noteFailure(isKernelError(error)
                        ? error
                        : new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list could not be read (an accessor threw)'));
                }
                let walkFinished = false;
                try {
                    for (;;) {
                        if (listedIterator === undefined) {
                            break;
                        }
                        let step = { done: true, value: undefined };
                        let entry;
                        try {
                            step = listedNext();
                            if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                                noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list could not be read (an accessor threw)'));
                                break;
                            }
                            // fix2415: a definitive step collects the
                            // corrupt-record failure and stops the
                            // sweep, like a malformed step above.
                            if (hasDefinitiveBackendFields(step)) {
                                noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list iterator step carried a definitive refusal record'));
                                break;
                            }
                            // HB-676 addendum 107: a present non-boolean
                            // done is a malformed listing, not a
                            // finished one (see snapshotBackendKeys).
                            const stepDone = step.done;
                            if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                                noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list could not be read (an accessor threw)'));
                                break;
                            }
                            if (stepDone === true) {
                                walkFinished = true;
                                break;
                            }
                            entry = step.value;
                        }
                        catch {
                            noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list could not be read (an accessor threw)'));
                            break;
                        }
                        // fix1281 (HB-1015 addendum 40): only
                        // this namespace's keys spend the
                        // enumeration cap — a listing that
                        // returns foreign keys ahead of ours
                        // (a backend ignoring the prefix
                        // filter) used to exhaust the cap on
                        // foreign entries and strand our
                        // collection records past a logout.
                        // Foreign entries step over under
                        // the separate walk bound, the trim
                        // walk's discipline; past either
                        // bound the residue is reported as a
                        // failure after the deletable keys
                        // already seen were attempted.
                        walked += 1;
                        if (walked > MAX_TRIM_WALK) {
                            noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list enumerates more keys than the enumeration cap'));
                            break;
                        }
                        assertOpen();
                        if (typeof entry !== 'string') {
                            noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list holds a non-string key'));
                            continue;
                        }
                        if (!entry.startsWith(prefix))
                            continue;
                        // Our own keys spend the cap, duplicates
                        // included (HB-982 addendum 26 pins the
                        // capped sweep on a duplicated listing);
                        // only foreign entries step over free.
                        enumerated += 1;
                        if (enumerated > MAX_BACKEND_KEY_ENUMERATION) {
                            noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list enumerates more keys than the enumeration cap'));
                            break;
                        }
                        if (seen.has(entry))
                            continue;
                        seen.add(entry);
                        if (entry.length > MAX_KEY_LENGTH || KEY_FORBIDDEN_CHARS.test(entry)) {
                            noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list holds a key outside the store key cap', {
                                length: entry.length
                            }));
                            continue;
                        }
                        try {
                            await storeMethods.delete(entry);
                        }
                        catch (err) {
                            noteFailure(err);
                        }
                    }
                }
                finally {
                    if (!walkFinished) {
                        closeIterator(listedIterator);
                    }
                }
                // HB-1043 addendum 24: the sweep's own deletes
                // are timeout-bounded like every write — one
                // that lost its race could land after this
                // clear resolved and delete a post-clear save.
                // Wait every issued write out before the
                // verdict (and before the finally's epoch
                // bump reopens the chains).
                await storeMethods.drainWrites();
                if (failureCount > 0) {
                    throw firstFailure;
                }
            }
            finally {
                // HB-1043 addendum 24: a sweep that threw
                // mid-way (a failed listing, a dispose) still
                // issued deletes whose landings must not
                // outlive the epoch bump below reopening the
                // chains. A no-op after the success path's
                // drain. HB-1015 addendum 59 (fix1873): its
                // verdict was already delivered above (or
                // the original error is in flight) — it
                // must not skip the resets below.
                await storeMethods.drainWrites().catch(() => undefined);
                // HB-725 addendum 6: the eviction state is
                // namespace state — a clear that kept the
                // pre-clear baseline aged a sibling's fresh
                // post-clear write of a baseline-named key
                // as a pre-existing leftover and evicted it
                // first. Baselines restart empty (every
                // key now present arrived after the clear),
                // write order and notice suppression reset.
                // Addenda 10 + 11: this reset reaches only
                // this instance's fixed baselines; sibling
                // instances and collections never trimmed
                // restart through the epoch keying in
                // enforceCap, which the epoch bump below
                // drives.
                for (const innerPrefix of baselineByCollection.keys()) {
                    baselineByCollection.set(innerPrefix, new Set());
                }
                writeOrderByCollection.clear();
                evictionNoticeSuppressed = false;
                lastNotifiedEvictedValues = new Map();
                sharedChains.clearDepth -= 1;
                sharedChains.epoch += 1;
            }
        },
        dispose() {
            const wasClosed = closed;
            closed = true;
            // HB-1043 addendum 24: release the write drains
            // so queued tasks meet their closed verdict
            // instead of parking behind a backend write
            // that never settles — only once the last
            // sibling instance over this backend and
            // namespace is gone, so a live sibling's
            // chains keep their late-landing discipline.
            if (!wasClosed) {
                sharedChains.instances = Math.max(0, sharedChains.instances - 1);
                if (sharedChains.instances === 0) {
                    storeMethods.releaseWrites();
                    // HB-1043 addendum 56 (fix1704): the
                    // last instance releases the registry
                    // entry — a disposed instance cannot
                    // write again, and a later instance
                    // over this namespace builds fresh
                    // chains. Without the release every
                    // namespace ever built stayed attached
                    // to the backend forever.
                    // HB-1043 addendum 57 (fix1765): the
                    // release waits for idleness — a write
                    // still parked in the backend keeps
                    // the entry as a tombstone the next
                    // instance inherits, so its clearAll
                    // cannot resolve ahead of the landing.
                    releaseSharedChains(store, namespace, sharedChains);
                }
            }
            // HB-756: only a backend this factory created (ownsStore)
            // is disposed here. Disposing a host-supplied backend that
            // sibling namespaces share killed every sibling with
            // `auth-state/closed` when ONE namespace logged out.
            if (ownsStore) {
                storeMethods.dispose?.();
            }
        }
    };
};
/**
 * Build an auth state over a host-supplied backend. The backend
 * stays the host's property: `dispose()` on the returned auth state
 * closes the auth state only, never the backend (HB-756).
 */
const makeAuthStateFromStore = (store, options = {}) => buildAuthState(store, options, false);
exports.makeAuthStateFromStore = makeAuthStateFromStore;
// ---- single-file backend ---------------------------------------------------------
const FILE_FORMAT_VERSION = 1;
// HB-982 addendum 12: the single-file load is bounded like every
// other collection. A foreign or corrupt file with 100.000 entries
// was parsed whole and held in the cache without limit; the entry
// ceiling sits well above one namespace's summed collection caps
// (pre-keys + peer identities + sessions + sender states), and the
// text ceiling binds before JSON.parse materialises the document.
const MAX_FILE_ENTRIES = 50_000;
const MAX_FILE_TEXT_LENGTH = 128 * 1024 * 1024;
// HB-755 addendum 1: a write lock older than this is treated as the
// residue of a crashed holder and stolen. A single write holds the
// lock for milliseconds (one temp write + fsync + rename), so 30 s
// is far beyond any live hold; without stealing, one crashed writer
// would wedge every later writer on the file forever.
const FILE_LOCK_STALE_MS = 30_000;
const FILE_LOCK_RETRY_MS = 10;
// HB-755 add. 3: a lock whose mtime sits in the future beyond this
// tolerance is treated like a stale lock and stolen — the mtime can
// only come from a clock that disagrees with this machine (cross-
// machine filesystem, skewed clock), and a lock that can never age
// into the stale window would otherwise wedge every writer forever.
// The tolerance is far beyond filesystem timestamp granularity and
// ordinary NTP skew, so a live holder's lock (held for
// milliseconds) is never stolen on this path.
const FILE_LOCK_FUTURE_TOLERANCE_MS = 5_000;
// HB-755 add. 3: overall deadline for acquiring the file lock (see
// SingleFileKeyValueStoreOptions.fileLockTimeoutMs). The worst
// legitimate wait is a stale lock ageing into the steal window
// (30 s, or ~35 s for a lock stamped a few seconds in the future),
// so 60 s leaves margin while still bounding a wedged writer.
const FILE_LOCK_TIMEOUT_MS = 60_000;
/** HB-974 addendum 13: written ceiling on the file-lock deadline (one hour). */
const MAX_FILE_LOCK_TIMEOUT_MS = 3_600_000;
// HB-755 addendum 9 (fix1703): the absolute age past
// which a lock is stolen even when its token names a
// live pid. A legitimate hold is bounded by roughly
// twice the holder's own lock deadline (load plus
// persist, each deadline-bounded) plus fsync, so twice
// the maximum deadline plus slack is past every live
// hold; past it the pid is a reused pid, pid 1, or an
// orphan a failed close left behind, and trusting it
// wedged every writer forever.
const FILE_LOCK_ABSOLUTE_STEAL_MS = 2 * MAX_FILE_LOCK_TIMEOUT_MS + 300_000;
// HB-2026-1112-14 add. 3: a temp file older than this whose writer
// process is dead is residue of a crashed write and is swept at cold
// load. A live write holds its temp for milliseconds, so 60 s is far
// beyond any live hold — and the pid check alone would already spare
// a live writer, so the age gate is a second, independent guard
// (add. 2's indiscriminate sweep deleted a live writer's temp and
// broke its rename).
const TEMP_STALE_MS = 60_000;
// HB-982 addendum 224 (fix2041): one stale-temp sweep examines
// at most this many directory entries — the migration
// enumeration ceiling — streamed through opendir instead of a
// whole-directory readdir. Entries past the cap (and any stale
// temp among them) wait for the next cold load's sweep; the
// sweep is best-effort housekeeping, never a load gate.
const MAX_TEMP_SWEEP_ENTRIES = 25_000;
/** True when the process still exists — EPERM means it exists but this process may not signal it. */
const isPidAlive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === 'EPERM';
    }
};
/**
 * HB-982 addendum 198: one bounded token-file read —
 * open non-blocking, prove a regular file from the
 * handle, pull at most cap+1 bytes. A bare readFile on
 * a FIFO planted at the lock path blocked forever
 * (the acquire deadline sits after the pid read and
 * was never reached), and a giant regular lock file
 * was pulled whole on every retry pass. An unreadable,
 * non-regular or over-cap token answers undefined,
 * exactly like a token that cannot be read.
 */
const MAX_LOCK_TOKEN_BYTES = 256;
const readBoundedTokenFile = async (path) => {
    let handle;
    try {
        handle = await (0, promises_1.open)(path, node_fs_1.constants.O_RDONLY | node_fs_1.constants.O_NONBLOCK);
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_LOCK_TOKEN_BYTES) {
            return undefined;
        }
        const buffer = Buffer.alloc(MAX_LOCK_TOKEN_BYTES + 1);
        let offset = 0;
        while (offset <= MAX_LOCK_TOKEN_BYTES) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (bytesRead === 0) {
                break;
            }
            offset += bytesRead;
        }
        if (offset > MAX_LOCK_TOKEN_BYTES) {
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
};
/**
 * HB-755 addendum 7: the pid named by a lock file's
 * ownership token (`<pid>:<instance>:<random>`), or
 * undefined when the token cannot be read or does not
 * carry a plausible pid. An unreadable token proves no
 * live holder; a readable one is judged by isPidAlive.
 * HB-755 addendum 9 (fix1703): the token also carries
 * the holder's start time (`<pid>:<instance>:<startMs>:
 * <random>`); the steal judgement reads both, so a
 * lock older than the absolute bound is stolen even
 * when its pid is alive. A token in the older
 * three-segment form carries no start time and is
 * judged by its mtime alone.
 */
const readLockHolder = async (lockPath) => {
    const token = await readBoundedTokenFile(lockPath);
    if (token === undefined) {
        return {};
    }
    const match = /^(\d{1,10}):/.exec(token);
    if (match === null) {
        return {};
    }
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return {};
    }
    const segments = token.split(':');
    const startSegment = segments.length >= 4 ? segments[2] : undefined;
    const startedAtMs = startSegment !== undefined && /^\d{1,16}$/.test(startSegment) && Number.isSafeInteger(Number(startSegment))
        ? Number(startSegment)
        : undefined;
    return startedAtMs === undefined ? { pid } : { pid, startedAtMs };
};
/**
 * HB-755 addendum 9 (fix1703): whether a lock's age —
 * from its token start time when it carries one, else
 * its mtime — is past the absolute steal bound, so no
 * live holder can be behind it whatever pid it names.
 */
const lockAbsoluteAgeExceeded = (holder, mtimeMs) => (holder.startedAtMs !== undefined ? Date.now() - holder.startedAtMs : Date.now() - mtimeMs) > FILE_LOCK_ABSOLUTE_STEAL_MS;
const sameStamp = (a, b) => a !== undefined && b !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
/** Whether two taken stamps describe different file states: a file present on one side and absent on the other, or two present files whose identity fields differ. */
const stampsDiffer = (a, b) => (a === null) !== (b === null) || (a !== null && b !== null && !sameStamp(a, b));
class SingleFileKeyValueStore {
    path;
    cache;
    loading;
    fileStamp;
    stampKnown = false;
    tail = Promise.resolve();
    /** HB-1059 addendum 5: queued + running writes on the tail chain (see enqueueWrite). */
    writeDepth = 0;
    writeCounter = 0;
    // HB-787: the temp-file name carries this per-instance random
    // component because the write counter alone is per-instance too —
    // two instances on one path in one process counted in lockstep
    // and so shared every temp name, and the loser's rename failed
    // with a raw ENOENT after the winner renamed the shared temp
    // away (its record never landed). Distinct temp names keep the
    // atomic tmp+rename design collision-free across instances.
    instanceId = (0, node_crypto_1.randomBytes)(6).toString('hex');
    closed = false;
    /** HB-631 addendum 23: wakes a lock-retry sleep at dispose so the wait refuses closed at once instead of parking on its timer past teardown. */
    lockRetryWake;
    /** HB-631 addendum 25: wakes a load-retry sleep at dispose, the loadMap twin of lockRetryWake. */
    loadRetryWake;
    /** HB-755 add. 3: overall deadline for acquiring the file lock (see FILE_LOCK_TIMEOUT_MS). */
    fileLockTimeoutMs;
    constructor(path, options) {
        // fix2059 (HB-982 addendum 237): the path is capped at
        // construction — a megabyte path was stored whole and
        // echoed whole in every error context naming it.
        if (typeof path !== 'string' || path.length === 0 || path.length > 4096) {
            throw new errors_js_1.ConfigError('invalid-auth-path', 'useSingleFileAuthState needs a non-empty file path within the length cap');
        }
        this.path = path;
        // HB-1004 addendum 214: the probe is guarded — a
        // revoked Proxy options value threw a raw TypeError
        // here instead of the invalid-options verdict.
        if (options !== undefined && (typeof options !== 'object' || options === null || probeIsArray(options) !== false)) {
            throw new errors_js_1.ConfigError('invalid-options', 'single-file auth-state options must be an object when supplied', {
                received: options === null ? 'null' : typeof options
            });
        }
        // HB-729 addendum 19: an unknown option key is a
        // typo that silently dropped the deadline it named
        // (a `fileLockTimeoutMS: -5` constructed cleanly).
        if (options !== undefined) {
            let optionKeys;
            try {
                optionKeys = Object.keys(options);
            }
            catch {
                throw new errors_js_1.ConfigError('invalid-options', 'single-file auth-state options could not be read');
            }
            for (const optionKey of optionKeys) {
                if (optionKey !== 'fileLockTimeoutMs') {
                    throw new errors_js_1.ConfigError('invalid-options', `single-file auth-state options carry an unknown key "${echoRejectedValue(optionKey)}"`, {
                        key: echoRejectedValue(optionKey)
                    });
                }
            }
        }
        // HB-1004 addendum 125: a throwing timeout getter is the
        // invalid-file-lock-timeout verdict, never raw.
        let timeoutMs;
        try {
            timeoutMs = options?.fileLockTimeoutMs;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-file-lock-timeout', 'fileLockTimeoutMs could not be read');
        }
        // HB-975 addendum 27: only an absent timeout defaults — an
        // explicit null (or other non-positive value) is a config
        // mistake, not a request for the default deadline.
        // HB-974 addendum 13: the lock deadline is a written
        // domain, not a clamp — a fractional timeout used to
        // be rounded silently and an astronomical one clamped
        // to the timer ceiling, so the deadline the host
        // configured was never the deadline in force.
        if (timeoutMs !== undefined &&
            (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_FILE_LOCK_TIMEOUT_MS)) {
            throw new errors_js_1.ConfigError('invalid-file-lock-timeout', `fileLockTimeoutMs must be an integer in 1..${MAX_FILE_LOCK_TIMEOUT_MS} when supplied`, {
                received: timeoutMs === null ? 'null' : typeof timeoutMs
            });
        }
        this.fileLockTimeoutMs = timeoutMs === undefined ? FILE_LOCK_TIMEOUT_MS : timeoutMs;
    }
    assertOpen() {
        if (this.closed) {
            fail('closed', 'this single-file auth store has been disposed');
        }
    }
    /**
     * HB-1036 addendum 2 (fix1702): tighten the auth
     * file to 0600 through a no-follow handle bound to
     * the inode at the path — a per-path chmod landed
     * on whatever a swap had put there in between.
     * Best-effort like every mode tightening here: a
     * vanished file, a link, or a platform without
     * POSIX modes leaves the mode as it is.
     */
    async tightenAuthFileMode() {
        let handle;
        try {
            handle = await (0, promises_1.open)(this.path, node_fs_1.constants.O_RDONLY | node_fs_1.constants.O_NONBLOCK | (node_fs_1.constants.O_NOFOLLOW ?? 0));
            const info = await handle.stat();
            if (info.isFile() && (info.mode & 0o777) !== 0o600) {
                await handle.chmod(0o600);
            }
        }
        catch {
            // Permission modes are not supported on every platform.
        }
        finally {
            await handle?.close().catch(() => undefined);
        }
    }
    /**
     * Stat the backing file: a FileStamp when it exists, null when it
     * does not, undefined when stat itself failed — in which case the
     * caller keeps trusting the cache rather than failing the
     * operation on a stat error the read/write paths would not hit.
     */
    async statStamp() {
        try {
            // HB-1036 addendum 2 (fix1702): lstat, not
            // stat — the stamp names the node at the
            // path itself, so a symlink swapped in
            // changes the stamp and forces the reload
            // whose O_NOFOLLOW read refuses it, instead
            // of stamping the link target as if it were
            // the auth file. For a regular file the two
            // stamps are identical.
            const info = await (0, promises_1.lstat)(this.path);
            return { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
        }
        catch (error) {
            return error.code === 'ENOENT' ? null : undefined;
        }
    }
    /**
     * HB-982 addendum 199: the auth file read is bounded
     * like every sibling file read — open non-blocking,
     * prove a regular file from the handle, pull at most
     * the text cap + 1 byte through it. A bare readFile
     * blocked forever on a FIFO at the auth path (stat
     * size 0 passed the pre-check, the load deadline
     * sits between reads and was never reached, and
     * dispose could not free the blocked read), and a
     * file grown past the cap after the stat pre-check
     * was pulled whole before the post-read byte check
     * could refuse it. The stamp is taken from the same
     * handle, so it describes the inode actually read.
     * Filesystem errors (ENOENT above all) propagate
     * with their errno for the caller's miss handling; a
     * directory keeps the transient backend-failed
     * verdict its EISDIR always took, other non-regular
     * nodes and an over-cap pull are corrupt-file.
     */
    async readAuthFileBounded() {
        // HB-1036 addendum 2 (fix1702): the read never
        // follows a symlink at the auth path — a planted
        // link loaded the victim file as this store's own
        // creds. O_NOFOLLOW refuses the link itself with
        // ELOOP, judged corrupt-file like every other
        // non-regular node at this path. Platforms without
        // the flag pass 0 and keep the handle's regular-
        // file proof below.
        let handle;
        try {
            handle = await (0, promises_1.open)(this.path, node_fs_1.constants.O_RDONLY | node_fs_1.constants.O_NONBLOCK | (node_fs_1.constants.O_NOFOLLOW ?? 0));
        }
        catch (error) {
            if (error.code === 'ELOOP') {
                fail('corrupt-file', 'the single-file auth store is a symbolic link', { path: this.path });
            }
            throw error;
        }
        try {
            const info = await handle.stat();
            if (!info.isFile()) {
                if (info.isDirectory()) {
                    fail('backend-failed', `the single-file auth store could not be read: the path is a directory`, { path: this.path });
                }
                fail('corrupt-file', 'the single-file auth store is not a regular file', { path: this.path });
            }
            if (info.size > MAX_FILE_TEXT_LENGTH) {
                fail('corrupt-file', 'the single-file auth store exceeds the file size cap', {
                    path: this.path,
                    length: info.size
                });
            }
            const chunks = [];
            let total = 0;
            for (;;) {
                const chunk = Buffer.alloc(64 * 1024);
                const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
                if (bytesRead === 0) {
                    break;
                }
                total += bytesRead;
                if (total > MAX_FILE_TEXT_LENGTH) {
                    fail('corrupt-file', 'the single-file auth store exceeds the file size cap', {
                        path: this.path,
                        length: total
                    });
                }
                chunks.push(chunk.subarray(0, bytesRead));
            }
            // HB-1018 addendum 126 (fix1705): the decode is
            // fatal — a lossy decode turned an invalid byte
            // inside a JSON string into U+FFFD, loaded the
            // mangled record, and the next save persisted
            // it. ignoreBOM keeps a BOM as U+FEFF so the
            // JSON verdict below stays corrupt-file, as it
            // was under the lossy decode.
            const text = (() => {
                try {
                    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
                }
                catch {
                    return fail('corrupt-file', 'the single-file auth store is not valid UTF-8', { path: this.path });
                }
            })();
            // HB-1036 addendum 2 (fix1702): the 0600
            // tightening runs through this handle, bound
            // to the inode actually read — the per-path
            // chmod after the parse landed on whatever a
            // swap had put at the path in between. The
            // stamp is re-taken after the tightening so it
            // describes the tightened file (HB-646
            // addendum 2's ordering, kept).
            let stamp = { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
            if ((info.mode & 0o777) !== 0o600) {
                try {
                    await handle.chmod(0o600);
                    const tightened = await handle.stat();
                    stamp = { ino: tightened.ino, size: tightened.size, mtimeMs: tightened.mtimeMs, ctimeMs: tightened.ctimeMs };
                }
                catch {
                    // Best-effort, like the write path: a
                    // file that cannot be chmodded still
                    // loads; the next write tightens it.
                }
            }
            return { text, stamp };
        }
        finally {
            await handle.close().catch(() => undefined);
        }
    }
    /** Record the backing file's current stamp; an unstat-able file disables freshness checks instead of failing loads. */
    async refreshStamp() {
        const stamp = await this.statStamp();
        if (stamp === undefined) {
            this.fileStamp = undefined;
            this.stampKnown = false;
            return;
        }
        this.fileStamp = stamp;
        this.stampKnown = true;
    }
    /**
     * HB-2026-1112-14 add. 3: sweep temp files orphaned by crashed
     * writes. A temp is removed when its writer pid is dead
     * AND its mtime is older than TEMP_STALE_MS — the AND rule can
     * never delete a live writer's temp (add. 2's indiscriminate
     * sweep broke a live writer's rename). HB-755 addendum 10
     * (fix1742): past the absolute age bound a temp is swept
     * whatever pid it names — a crashed writer's pid reused by
     * a live process otherwise kept a full copy of key
     * material on disk forever, the same pid-reuse reasoning
     * as the lock's absolute steal bound. Best-effort and never
     * throwing: a missing directory or a failed stat/unlink must not
     * fail the load that triggered the sweep.
     */
    async sweepStaleTemps() {
        const dir = (0, node_path_1.dirname)(this.path);
        const prefix = `${(0, node_path_1.basename)(this.path)}.tmp-`;
        let directory;
        try {
            directory = await (0, promises_1.opendir)(dir);
        }
        catch {
            return;
        }
        const now = Date.now();
        let examined = 0;
        try {
            for await (const entry of directory) {
                examined += 1;
                if (examined > MAX_TEMP_SWEEP_ENTRIES) {
                    break;
                }
                const name = entry.name;
                if (!name.startsWith(prefix)) {
                    continue;
                }
                const pidText = name.slice(prefix.length).split('-', 1)[0] ?? '';
                if (!/^\d+$/.test(pidText)) {
                    continue;
                }
                const pid = Number(pidText);
                if (!Number.isSafeInteger(pid) || pid <= 0) {
                    continue;
                }
                let mtimeMs;
                try {
                    mtimeMs = (await (0, promises_1.stat)((0, node_path_1.join)(dir, name))).mtimeMs;
                }
                catch {
                    continue;
                }
                const ageMs = now - mtimeMs;
                if (ageMs <= TEMP_STALE_MS) {
                    continue;
                }
                // fix1742: the absolute bound sweeps regardless of
                // pid liveness; inside it a live pid still spares
                // the temp.
                if (ageMs <= FILE_LOCK_ABSOLUTE_STEAL_MS && isPidAlive(pid)) {
                    continue;
                }
                await (0, promises_1.unlink)((0, node_path_1.join)(dir, name)).catch(() => undefined);
            }
        }
        catch {
            // Best-effort: an enumeration failure mid-walk
            // must not fail the load that triggered the sweep.
        }
        finally {
            await directory.close().catch(() => undefined);
        }
    }
    async loadMap() {
        this.assertOpen();
        if (this.cache) {
            // Cross-instance coherence (HB-755): the cache is only as
            // fresh as the file it was loaded from. Two stores on one
            // path each cached the file at load time and rewrote the
            // WHOLE file from their stale snapshot, silently dropping
            // the other instance's records. Re-stat before trusting
            // the cache; a changed stamp (or a file that appeared /
            // vanished) invalidates it and the file is re-read.
            // HB-755 addendum 6: the re-stat runs even when the
            // stamp is unknown. One transient stat failure used
            // to blind the instance permanently — stampKnown
            // stayed false, the cache was trusted without a stat
            // forever, and the next write renamed the stale
            // snapshot over a sibling's records. An unknown stamp
            // with a recovered stat cannot prove the cache
            // current, so it invalidates and re-reads (which
            // re-establishes the stamp); only a stat that still
            // fails keeps the historical trust-the-cache fallback.
            const now = await this.statStamp();
            // HB-631 addendum 30: a dispose landing during
            // the stat must refuse here — the cache-hit path
            // used to hand the map back after teardown.
            this.assertOpen();
            if (now !== undefined) {
                const changed = !this.stampKnown ||
                    (now === null) !== (this.fileStamp === null) ||
                    (now !== null && this.fileStamp !== null && !sameStamp(now, this.fileStamp));
                if (changed) {
                    this.cache = undefined;
                    this.loading = undefined;
                    this.fileStamp = undefined;
                    this.stampKnown = false;
                }
            }
            if (this.cache) {
                return this.cache;
            }
        }
        if (this.loading) {
            return this.loading;
        }
        const pending = (async () => {
            // HB-2026-1112-14 add. 3: clear out temp files orphaned
            // by crashed writes before reading — the sweep only
            // removes a temp whose writer pid is dead AND whose
            // mtime is older than TEMP_STALE_MS, so it can never
            // touch a live writer's temp.
            await this.sweepStaleTemps();
            // HB-631 addendum 30: dispose during the sweep
            // refuses before the read starts.
            this.assertOpen();
            // HB-755 addendum 2: the stamp recorded for the cache
            // must describe the bytes actually read. The old shape
            // read the file first and stat-ed it afterwards
            // (refreshStamp), so a sibling instance's rename landing
            // between the read and the stat — including during
            // JSON.parse — stamped the PRE-rename bytes with the
            // POST-rename stamp. Every later freshness check then
            // trusted the stale cache, and the addendum-1 write
            // guard, which compares that same stamp against the
            // current stat (both post-rename, so it passed), let a
            // following write clobber the sibling's keys for good.
            // So the load stats BEFORE and AFTER the read+parse and
            // re-reads while the two stamps differ: the loop only
            // repeats while another writer is actively renaming,
            // the same retry discipline persistWrite uses. A failed
            // stat on either side keeps the historical fallback
            // (refreshStamp after the read; an unstat-able file
            // disables freshness checks rather than failing loads).
            // HB-956: the retry is BOUNDED, like acquireFileLock's —
            // under a sibling writer that renames continuously, an
            // unbounded loop re-reads and re-parses the whole file
            // forever, burning CPU and inflating every get/list.
            // Each retry backs off briefly, and once the same
            // deadline the lock wait uses passes, the load fails
            // with a structured load-timeout instead of spinning.
            // fix1330 (HB-755 addendum 8): elapsed bounds run on the monotonic clock — a wall-clock jump forward used to fail a healthy lock wait instantly, a jump backward stretched it past fileLockTimeoutMs.
            const loadStartedAt = performance.now();
            const retryLoad = async () => {
                // HB-631 addendum 25: a load retrying under a
                // continuously renaming sibling ignored
                // dispose() — it re-read until the deadline
                // and settled load-timeout a second or more
                // after teardown, while a get issued after
                // dispose refused closed at once. The retry
                // judges disposal first, and its backoff
                // sleep wakes at dispose like the lock wait.
                this.assertOpen();
                if (performance.now() - loadStartedAt >= this.fileLockTimeoutMs) {
                    fail('load-timeout', `timed out after ${this.fileLockTimeoutMs}ms loading the auth-state file at ${this.path}: other writers kept replacing it during every read`, { path: this.path, timeoutMs: this.fileLockTimeoutMs });
                }
                await new Promise((resolve) => {
                    const timer = setTimeout(() => {
                        this.loadRetryWake = undefined;
                        resolve();
                    }, FILE_LOCK_RETRY_MS);
                    this.loadRetryWake = () => {
                        clearTimeout(timer);
                        this.loadRetryWake = undefined;
                        resolve();
                    };
                });
                this.assertOpen();
            };
            for (;;) {
                const before = await this.statStamp();
                // HB-1008 addendum 1: refuse an over-cap file from
                // its stat size BEFORE reading it — the text cap
                // used to be checked only after readFile had
                // already pulled the whole (129 MiB) file into
                // memory. The cap bounds load memory, so the
                // byte size is the honest pre-read measure; the
                // post-read text check below still applies.
                if (before !== undefined && before !== null && before.size > MAX_FILE_TEXT_LENGTH) {
                    fail('corrupt-file', 'the single-file auth store exceeds the file size cap', {
                        path: this.path,
                        length: before.size
                    });
                }
                let text = '';
                let readStamp;
                try {
                    // HB-982 addendum 199: bounded handle
                    // read (see readAuthFileBounded) — the
                    // stamp it returns describes the inode
                    // actually read and takes the before
                    // side of the freshness comparison
                    // below.
                    const read = await this.readAuthFileBounded();
                    text = read.text;
                    readStamp = read.stamp;
                }
                catch (error) {
                    if (isKernelError(error)) {
                        throw error;
                    }
                    if (error.code === 'ENOENT') {
                        const afterMiss = await this.statStamp();
                        if (afterMiss === undefined) {
                            // HB-631 addendum 30: judge disposal
                            // after the awaits settle, before
                            // the cache fills or answers.
                            this.assertOpen();
                            this.cache = new Map();
                            await this.refreshStamp();
                            this.assertOpen();
                            return this.cache;
                        }
                        if (afterMiss !== null || (before !== undefined && before !== null)) {
                            // The file existed at one observation and
                            // was gone at the read (or reappeared after
                            // vanishing): the observations disagree, so
                            // read again under a stable one instead of
                            // stamping an empty cache over real content.
                            await retryLoad();
                            continue;
                        }
                        // Absent at both observations: the empty
                        // cache is current and is stamped as such.
                        // HB-631 addendum 30: disposal judged
                        // after the read/stat settles.
                        this.assertOpen();
                        this.cache = new Map();
                        this.fileStamp = null;
                        this.stampKnown = true;
                        return this.cache;
                    }
                    // HB-676 addendum 113: a direct-use read
                    // failure (EISDIR, EACCES) escaped as a raw fs
                    // Error with no auth-state/* code — through
                    // the adapter callBackend wrapped it, but the
                    // store's own contract is the structured
                    // verdict on every surface.
                    fail('backend-failed', `the single-file auth store could not be read: ${(0, errors_js_1.safeErrorMessage)(error)}`, { path: this.path });
                }
                // HB-1008 addendum 2: the cap is measured in
                // bytes on both sides (see the write side) —
                // the post-read check counts the same unit the
                // stat pre-check and the writer enforce.
                const textByteLength = Buffer.byteLength(text, 'utf8');
                if (textByteLength > MAX_FILE_TEXT_LENGTH) {
                    fail('corrupt-file', 'the single-file auth store exceeds the file size cap', {
                        path: this.path,
                        length: textByteLength
                    });
                }
                let parsed;
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    fail('corrupt-file', 'the single-file auth store is not valid JSON', { path: this.path });
                }
                // HB-1015 addendum 25: a duplicate JSON key in
                // the file (a repeated entry name above all)
                // resolved last-wins and dropped the first
                // entry silently — this store's writer emits
                // each key once, so a duplicate is a corrupt
                // file, never a loadable one.
                if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(text)) {
                    fail('corrupt-file', 'the single-file auth store carries a duplicate JSON key', { path: this.path });
                }
                if (!isRecord(parsed) || parsed['version'] !== FILE_FORMAT_VERSION || !isRecord(parsed['entries'])) {
                    fail('corrupt-file', 'the single-file auth store has an unexpected shape or version', { path: this.path });
                }
                const root = parsed;
                // HB-1015 addendum 29: the file root's key set
                // is closed — the writer emits {version,
                // entries} and nothing else, so a foreign root
                // key is a file no writer here produced.
                for (const rootKey of Object.keys(root)) {
                    if (rootKey !== 'version' && rootKey !== 'entries') {
                        fail('corrupt-file', 'the single-file auth store carries an unknown root key', { path: this.path });
                    }
                }
                const entries = new Map();
                for (const [entryKey, entryValue] of Object.entries(root['entries'])) {
                    if (entries.size >= MAX_FILE_ENTRIES) {
                        fail('corrupt-file', 'the single-file auth store exceeds the entry cap', { path: this.path });
                    }
                    if (typeof entryValue !== 'string') {
                        // fix2058 (HB-982 addendum 236): report the
                        // key's length, like the caps branch below —
                        // a foreign file's megabyte key echoed whole
                        // in the context before any cap judged it.
                        fail('corrupt-file', 'the single-file auth store carries a non-string entry', { path: this.path, keyLength: entryKey.length });
                    }
                    // HB-1008: enforce the same key/value caps the
                    // set path enforces. Accepting an oversized key
                    // or value from disk loaded a record this store
                    // could never write itself — list() returned a
                    // key get()/delete() then refused, wedging
                    // clearAll() before it reached the creds.
                    // HB-1018 addendum 81: a lone-surrogate
                    // VALUE is refused on load like the set
                    // path refuses it (addendum 57) — the
                    // key side already refused it through
                    // KEY_FORBIDDEN_CHARS, the value side
                    // loaded it verbatim from a foreign file.
                    if (entryKey.length === 0 ||
                        entryKey.length > MAX_KEY_LENGTH ||
                        KEY_FORBIDDEN_CHARS.test(entryKey) ||
                        entryValue.length > MAX_VALUE_LENGTH ||
                        (0, safe_render_js_1.hasLoneSurrogate)(entryValue)) {
                        fail('corrupt-file', 'the single-file auth store carries an entry outside the key/value caps', {
                            path: this.path,
                            keyLength: entryKey.length,
                            valueLength: entryValue.length
                        });
                    }
                    entries.set(entryKey, entryValue);
                }
                // HB-646 addendum 2: a pre-existing creds
                // file at 0644 (host-created, restored,
                // umask-born) stayed world-readable through
                // every read-only session when the 0600
                // tightening lived only on the write path.
                // The tightening now runs inside
                // readAuthFileBounded through the read
                // handle (HB-1036 addendum 2, fix1702), so
                // the stamp it returns already describes
                // the tightened inode.
                const after = await this.statStamp();
                // HB-982 addendum 199: the before side is
                // the read handle's own stamp when the
                // bounded read produced one — it names
                // the inode the bytes came from, where
                // the path stat above could name a file
                // swapped in between stat and open.
                const beforeStamp = readStamp ?? before;
                if (beforeStamp !== undefined && after !== undefined && stampsDiffer(beforeStamp, after)) {
                    await retryLoad();
                    continue;
                }
                // HB-631 addendum 30: a dispose landing during
                // the read/parse/stat settles refuses here —
                // the load used to fill the cache and hand
                // creds values back after teardown.
                this.assertOpen();
                this.cache = entries;
                if (after !== undefined) {
                    this.fileStamp = after;
                    this.stampKnown = true;
                }
                else {
                    await this.refreshStamp();
                    this.assertOpen();
                }
                return entries;
            }
        })();
        this.loading = pending;
        // A rejected load must not wedge the store for its whole
        // lifetime (HB-730): the first read can fail for a transient,
        // non-content reason (the path is momentarily a directory,
        // EMFILE, EIO) and every later operation used to re-await the
        // SAME rejected promise without ever re-reading the file.
        // Clear the cached promise on rejection so the next operation
        // retries the read; the caller of THIS attempt still receives
        // the rejection through `pending`, and a file that STAYS
        // corrupt still fails every attempt with corrupt-file. This
        // branch only resets the cache and always resolves, so it is
        // not an orphan promise.
        pending.catch(() => {
            if (this.loading === pending) {
                this.loading = undefined;
            }
        });
        return pending;
    }
    /**
     * Serialized persist-then-commit (HB-626). Each queued write
     * snapshots the last COMMITTED map, applies its mutation to the
     * snapshot, persists that snapshot, and only then swaps it in as
     * the live cache. Mutating the live cache before the persist (the
     * old shape) left `get()` returning values that were never on
     * disk after a failed write; now a failed persist rejects the
     * caller and the cache keeps exactly the state the disk holds.
     * Building the snapshot inside the queued run (not at call time)
     * keeps concurrent writers from snapshotting the same base and
     * losing each other's changes.
     */
    /**
     * Cross-instance write lock (HB-755 addendum 1): the per-instance
     * `tail` chain serializes one instance's writes, but the
     * load-snapshot → write-temp → rename sequence must also be
     * atomic against OTHER instances on the same path — a stamp
     * re-check just before the rename cannot close the race, because
     * two writers in one process proceed in lockstep and can both sit
     * between the check and the rename, the later rename clobbering
     * the earlier one. So the whole persist runs under an advisory
     * lock file claimed atomically with O_EXCL create; the lock is
     * the file's existence, released by unlink in a finally on every
     * exit path. A lock older than FILE_LOCK_STALE_MS is stolen (see
     * the constant). The retry timer is owned by this awaited
     * operation and always fires before it settles.
     * HB-755 add. 3: the loop used to have no deadline — a lock
     * whose mtime sits in the future was never stolen (its age stays
     * negative forever), so a writer waited forever. A future mtime
     * beyond FILE_LOCK_FUTURE_TOLERANCE_MS is now stolen like a stale
     * one, and the wait is bounded by fileLockTimeoutMs: when the
     * deadline passes the write rejects with `auth-state/lock-timeout`
     * instead of hanging.
     */
    async acquireFileLock() {
        const lockPath = `${this.path}.lock`;
        const startedAt = performance.now();
        for (;;) {
            // HB-631 addendum 23: a dispose during the wait
            // refuses here on the next pass (dispose also
            // wakes the retry sleep below) — the wait used
            // to park until the lock freed or the deadline
            // passed, its retry timer alive past teardown.
            this.assertOpen();
            try {
                const handle = await (0, promises_1.open)(lockPath, 'wx', 0o600);
                // HB-755 addendum 5: the lock carries an ownership
                // token (plus its inode identity below). Existence
                // alone used to be the lock, so a holder whose lock
                // had been stolen unlinked the STEALER's live lock
                // on release and reopened the clobber window the
                // lock exists to close.
                // HB-755 addendum 9 (fix1703): the token
                // carries the holder's start time so the
                // steal judgement can bound a live pid's
                // trust by the lock's absolute age.
                const token = `${process.pid}:${this.instanceId}:${Date.now()}:${(0, node_crypto_1.randomBytes)(8).toString('hex')}`;
                let held;
                try {
                    await handle.writeFile(token);
                    held = await handle.stat();
                }
                catch (error) {
                    await handle.close().catch(() => undefined);
                    await (0, promises_1.unlink)(lockPath).catch(() => undefined);
                    throw error;
                }
                // HB-755 addendum 9 (fix1703): a close
                // failure after the token landed used to
                // orphan the lock under this process's
                // own live pid, wedging every later
                // writer; the failure path unlinks the
                // lock like the write failure above.
                try {
                    await handle.close();
                }
                catch (error) {
                    await (0, promises_1.unlink)(lockPath).catch(() => undefined);
                    throw error;
                }
                const releasePath = `${lockPath}.release-${this.instanceId}-${(0, node_crypto_1.randomBytes)(6).toString('hex')}`;
                return async () => {
                    // Release only what is still ours: if the lock
                    // file was replaced (stolen, then re-created by
                    // its new holder), its inode differs and it is
                    // left untouched.
                    const current = await (0, promises_1.stat)(lockPath).catch(() => undefined);
                    if (current === undefined || current.dev !== held.dev || current.ino !== held.ino) {
                        return;
                    }
                    // Move our lock aside atomically and verify the
                    // moved file before unlinking it: a swap between
                    // the stat above and the rename would otherwise
                    // unlink a foreign lock. A moved foreign lock is
                    // restored by hard link (which refuses to
                    // overwrite a third holder's lock) instead.
                    try {
                        await (0, promises_1.rename)(lockPath, releasePath);
                    }
                    catch {
                        return;
                    }
                    const moved = await (0, promises_1.stat)(releasePath).catch(() => undefined);
                    // HB-982 addendum 198: the release-token
                    // verification reads under the same bound
                    // as the holder read — a swapped-in FIFO
                    // or giant file at the release path must
                    // not hang or flood the release.
                    const movedToken = await readBoundedTokenFile(releasePath);
                    if (moved !== undefined && moved.dev === held.dev && moved.ino === held.ino && movedToken === token) {
                        await (0, promises_1.unlink)(releasePath).catch(() => undefined);
                        return;
                    }
                    await (0, promises_1.link)(releasePath, lockPath).catch(() => undefined);
                    await (0, promises_1.unlink)(releasePath).catch(() => undefined);
                };
            }
            catch (error) {
                if (error.code !== 'EEXIST') {
                    throw error;
                }
            }
            const info = await (0, promises_1.stat)(lockPath).catch(() => undefined);
            // HB-755 add. 3: steal a lock that is stale by age, or
            // stamped in the future beyond clock tolerance — either
            // way no live holder can be behind it.
            // HB-755 addendum 5: the steal renames the stale lock to
            // a unique name instead of unlinking the path — two
            // stealers unlinking by path could each delete the
            // other's freshly created lock. Only the stealer whose
            // rename wins proceeds; the renamed file is verified to
            // still be the stale lock that was judged (a fresh lock
            // created after the judged one was released is restored,
            // never stolen).
            // HB-755 addendum 7: age alone does not prove the
            // holder dead — a legitimate hold (load-parse +
            // stringify + write + fsync over a file up to the
            // 128 MiB cap, under a lock deadline of up to an
            // hour) can pass the 30 s stale window while its
            // holder still writes. The lock token carries the
            // holder's pid: a readable token naming a LIVE
            // pid is never stolen on age — the waiter holds
            // until its own acquire deadline. Age-stealing
            // applies only to a dead pid or an unreadable
            // token (no live holder can be proven behind
            // either). Addendum 9 bounds that trust: past
            // the absolute age bound the lock is stolen
            // even under a live pid.
            const holder = info === undefined ? {} : await readLockHolder(lockPath);
            const holderLive = holder.pid !== undefined && isPidAlive(holder.pid);
            // HB-755 addendum 9 (fix1703): past the
            // absolute age bound the lock is stolen
            // even when its pid is alive — the pid is
            // reused, pid 1, or an orphan, and no
            // legitimate hold runs that long.
            const absoluteStale = info !== undefined && lockAbsoluteAgeExceeded(holder, info.mtimeMs);
            if (info !== undefined &&
                (absoluteStale ||
                    (!holderLive &&
                        (Date.now() - info.mtimeMs > FILE_LOCK_STALE_MS || info.mtimeMs - Date.now() > FILE_LOCK_FUTURE_TOLERANCE_MS)))) {
                const stealPath = `${lockPath}.steal-${this.instanceId}-${(0, node_crypto_1.randomBytes)(6).toString('hex')}`;
                try {
                    await (0, promises_1.rename)(lockPath, stealPath);
                }
                catch {
                    continue;
                }
                const stolen = await (0, promises_1.stat)(stealPath).catch(() => undefined);
                // HB-755 addendum 7: re-judge the moved lock's
                // holder before unlinking — a lock swapped in
                // after the judgement (its holder live) is
                // restored, never stolen.
                const stolenHolder = stolen === undefined ? {} : await readLockHolder(stealPath);
                if (stolen !== undefined &&
                    stolen.dev === info.dev &&
                    stolen.ino === info.ino &&
                    (lockAbsoluteAgeExceeded(stolenHolder, stolen.mtimeMs) ||
                        !(stolenHolder.pid !== undefined && isPidAlive(stolenHolder.pid)))) {
                    await (0, promises_1.unlink)(stealPath).catch(() => undefined);
                }
                else {
                    await (0, promises_1.link)(stealPath, lockPath).catch(() => undefined);
                    await (0, promises_1.unlink)(stealPath).catch(() => undefined);
                }
                continue;
            }
            // HB-755 add. 3: a lock that is neither stealable nor
            // released (stat failing, or a holder refreshing its
            // mtime forever) used to wedge the writer without end —
            // refuse with a structured error once the deadline passes.
            if (performance.now() - startedAt >= this.fileLockTimeoutMs) {
                fail('lock-timeout', `timed out after ${this.fileLockTimeoutMs}ms waiting for the auth-state file lock at ${lockPath}`, { lockPath, timeoutMs: this.fileLockTimeoutMs });
            }
            await new Promise((resolve) => {
                const timer = setTimeout(() => {
                    this.lockRetryWake = undefined;
                    resolve();
                }, FILE_LOCK_RETRY_MS);
                this.lockRetryWake = () => {
                    clearTimeout(timer);
                    this.lockRetryWake = undefined;
                    resolve();
                };
            });
        }
    }
    enqueueWrite(mutate) {
        // HB-1059 addendum 5: the write chain is depth-capped
        // like the adapter's serialize queue (addendum 1).
        // Direct use of this store used to queue writes
        // silently behind a slow persist — one retained
        // closure and payload per write, growing with the
        // host's fire rate and no queue-full signal. Past the
        // cap the write refuses structured at issue time; the
        // depth counts queued + running writes and is released
        // exactly once, when the write settles.
        if (this.writeDepth >= MAX_SERIALIZE_QUEUE_DEPTH) {
            fail('queue-full', `the single-file auth store write queue is full (${MAX_SERIALIZE_QUEUE_DEPTH} writes pending)`, { path: this.path });
        }
        this.writeDepth += 1;
        const run = async () => {
            // HB-676 addendum 113: every fs failure on the
            // write path (mkdir under a regular file, a temp
            // open/write/rename failure) takes the structured
            // verdict — direct use of this store used to
            // surface raw fs Errors with no auth-state/* code.
            // The store's own structured verdicts (corrupt
            // file, caps) pass through unchanged.
            try {
                // HB-646 addendum 1: the directory holding key
                // material is created owner-only, like the file —
                // the default mode left it world-traversable under
                // a permissive umask.
                await (0, promises_1.mkdir)((0, node_path_1.dirname)(this.path), { recursive: true, mode: 0o700 });
                const release = await this.acquireFileLock();
                try {
                    // HB-631 addendum 13: a dispose that
                    // landed while this write waited for
                    // the lock refuses it here, before any
                    // temp is written (persistWrite checks
                    // again at the rename).
                    this.assertOpen();
                    await this.persistWrite(mutate);
                }
                finally {
                    await release();
                }
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                fail('backend-failed', `the single-file auth store could not be written: ${(0, errors_js_1.safeErrorMessage)(error)}`, { path: this.path });
            }
        };
        const task = this.tail.then(run);
        // The chain tail swallows a failed write so one failure does not
        // poison later saves; the caller still receives the rejection
        // through `task`, which it awaits — no orphan promise.
        this.tail = task.catch(() => undefined);
        // HB-1059 addendum 5: the depth slot is released when
        // the write settles, success or failure — the tail
        // settles exactly once per write, so the release
        // cannot double-count.
        void this.tail.then(() => {
            this.writeDepth = Math.max(0, this.writeDepth - 1);
        });
        return task;
    }
    async persistWrite(mutate) {
        this.writeCounter += 1;
        // HB-1036 addendum 1: the temp path is allocated per
        // write pass under a fresh random suffix and opened
        // 'wx' (see the allocation below) — it is a let, not
        // a per-write constant, because a reload pass must
        // never reopen a path an earlier pass (or a planted
        // symlink) already occupies.
        let tempPath;
        let next = new Map();
        let tempWritten = false;
        // HB-755 addendum 1: the HB-755 stamp check in loadMap()
        // and the use of the snapshot it returns were not atomic —
        // a sibling instance could rename its own write in between
        // (this instance stats, sees the old stamp, trusts its
        // stale cache; the sibling renames; this instance then
        // renames a whole-file snapshot that lacks the sibling's
        // keys, and BOTH writes resolve while keys are lost). So
        // the stamp the snapshot was loaded under is re-checked
        // immediately before the rename: if the file changed since
        // the snapshot, the write reloads (loadMap's own stamp
        // check now invalidates the stale cache) and re-applies
        // the mutation on the fresh state instead of clobbering
        // it. The loop only repeats when another writer actually
        // landed a rename during this write, so it terminates as
        // soon as this write wins a quiet window. An unknown stamp
        // (stat failed at load) skips the check, matching
        // loadMap's keep-trusting-the-cache fallback.
        // HB-2026-1112-14 add. 3: the temp file is a full copy of
        // the auth state, key material included. A failure after
        // the temp was written used to leave it orphaned on disk —
        // the only unlink lived on the no-op early return. The temp
        // name is unique per write pass (pid + instanceId +
        // writeCounter + random suffix, HB-1036 addendum 1), so a
        // best-effort unlink on every exit path can never touch
        // another writer's temp; after a successful rename the
        // path is already gone and the unlink is a swallowed
        // ENOENT.
        // HB-956: the reload loop below is bounded by the same
        // deadline discipline as loadMap's — a writer whose snapshot
        // keeps being invalidated by external renames must fail with
        // a structured error instead of re-applying forever.
        const writeStartedAt = performance.now();
        try {
            for (;;) {
                const current = await this.loadMap();
                const loadedStamp = this.stampKnown ? this.fileStamp : undefined;
                const candidate = new Map(current);
                if (!mutate(candidate)) {
                    if (tempWritten && tempPath !== undefined) {
                        // An earlier pass of this write persisted a temp
                        // file the reload made unnecessary (the mutation
                        // is already reflected on disk); remove it
                        // best-effort rather than littering the directory.
                        await (0, promises_1.unlink)(tempPath).catch(() => undefined);
                    }
                    // HB-646 addendum 1: the no-op path still
                    // tightens a pre-existing file's mode — a
                    // delete of an absent key used to return
                    // before the chmod below, leaving a 0644
                    // creds file world-readable indefinitely.
                    await this.tightenAuthFileMode();
                    return;
                }
                // HB-1008 addendum 1: the aggregate caps bind at
                // WRITE time too — they were enforced only on
                // load, so one lawful set past 50,000 entries (or
                // past the text cap) persisted a file no later
                // instance could ever load, locking every
                // namespace in it. Refuse the mutation before
                // the rename, leaving the on-disk file loadable.
                if (candidate.size > MAX_FILE_ENTRIES) {
                    fail('file-too-large', 'the single-file auth store entry cap would be exceeded by this write', {
                        path: this.path,
                        entries: candidate.size
                    });
                }
                next = candidate;
                const payload = JSON.stringify({ version: FILE_FORMAT_VERSION, entries: Object.fromEntries(next) });
                // HB-1008 addendum 2: the write cap counts BYTES,
                // the unit the load side enforces (stat size and
                // the post-read check). Counting UTF-16 code
                // units here let a lawful multibyte file persist
                // past the byte cap — a file this same store
                // then refused to load, locking every namespace
                // in it.
                const payloadByteLength = Buffer.byteLength(payload, 'utf8');
                if (payloadByteLength > MAX_FILE_TEXT_LENGTH) {
                    fail('file-too-large', 'the single-file auth store size cap would be exceeded by this write', {
                        path: this.path,
                        length: payloadByteLength
                    });
                }
                // The file holds private key material, so it is created
                // owner-only (HB-646 / SCAN-S2) instead of inheriting the
                // process umask, and the rename target is chmodded as well
                // so a file that pre-exists with looser permissions is
                // tightened on the first write. chmod is best-effort:
                // platforms without POSIX modes must not fail the save.
                //
                // Durability (HB-365 addendum, faset v3): tmp+rename is
                // atomic against a PROCESS crash but not against an OS
                // crash or power loss — without fsync the rename can land
                // while the payload never reached the disk, leaving a torn
                // or stale creds file. So the temp file's fd is synced
                // BEFORE the rename (a sync failure fails the write, and
                // persist-then-commit keeps the old cache), and the
                // containing directory is synced after it so the rename
                // itself is durable. The directory sync is best-effort:
                // platforms that cannot sync a directory handle must not
                // fail the save.
                //
                // HB-1036 addendum 1: the temp is opened 'wx'
                // (O_EXCL) under a fresh random suffix, never
                // 'w' at the predictable counter name — 'w'
                // followed a symlink pre-planted at the next
                // counter name, writing the whole creds JSON
                // (private key material included) into the
                // symlink's victim file and then renaming the
                // symlink itself into place as the auth file.
                // An existing path is never written through; a
                // collision retries under a fresh name, and a
                // reload pass first removes the temp its
                // earlier pass wrote so passes never litter.
                if (tempPath !== undefined) {
                    await (0, promises_1.unlink)(tempPath).catch(() => undefined);
                    tempPath = undefined;
                }
                let handle;
                for (let attempt = 0; attempt < 8 && handle === undefined; attempt += 1) {
                    const candidateTemp = `${this.path}.tmp-${process.pid}-${this.instanceId}-${this.writeCounter}-${(0, node_crypto_1.randomBytes)(6).toString('hex')}`;
                    try {
                        handle = await (0, promises_1.open)(candidateTemp, 'wx', 0o600);
                        tempPath = candidateTemp;
                    }
                    catch (error) {
                        if (error.code !== 'EEXIST') {
                            throw error;
                        }
                    }
                }
                if (handle === undefined || tempPath === undefined) {
                    return fail('write-failed', 'could not allocate a unique temp file for the single-file auth store', { path: this.path });
                }
                try {
                    await handle.writeFile(payload, 'utf8');
                    await handle.sync();
                }
                finally {
                    await handle.close();
                }
                tempWritten = true;
                // HB-755 addendum 6: an unknown loaded stamp no
                // longer skips the pre-rename check outright. If
                // stat has recovered by rename time, the snapshot
                // cannot be proven current, so the write reloads
                // and re-applies instead of renaming stale bytes
                // over a sibling's records; only a stat that
                // still fails keeps the historical fallback.
                const stampNow = await this.statStamp();
                const changed = stampNow !== undefined &&
                    (loadedStamp === undefined ||
                        (stampNow === null) !== (loadedStamp === null) ||
                        (stampNow !== null && loadedStamp !== null && !sameStamp(stampNow, loadedStamp)));
                if (changed) {
                    if (performance.now() - writeStartedAt >= this.fileLockTimeoutMs) {
                        fail('load-timeout', `timed out after ${this.fileLockTimeoutMs}ms writing the auth-state file at ${this.path}: other writers kept replacing it during every write`, { path: this.path, timeoutMs: this.fileLockTimeoutMs });
                    }
                    continue;
                }
                // HB-631 addendum 13: the closed check
                // lands immediately before the rename —
                // a write that passed loadMap before
                // dispose() used to rename and resolve
                // successfully after teardown, an effect
                // landing past the store's own dispose
                // contract. The finally below unlinks
                // the temp on this refusal like every
                // other exit path.
                this.assertOpen();
                await (0, promises_1.rename)(tempPath, this.path);
                break;
            }
        }
        finally {
            if (tempPath !== undefined) {
                await (0, promises_1.unlink)(tempPath).catch(() => undefined);
            }
        }
        await this.tightenAuthFileMode();
        try {
            const dirHandle = await (0, promises_1.open)((0, node_path_1.dirname)(this.path), 'r');
            try {
                await dirHandle.sync();
            }
            finally {
                await dirHandle.close();
            }
        }
        catch {
            // Directory handles / directory fsync are not supported
            // on every platform; the file fsync above already ran.
        }
        this.cache = next;
        await this.refreshStamp();
    }
    async get(key) {
        checkKey(key);
        const map = await this.loadMap();
        return map.get(key);
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        this.assertOpen();
        await this.enqueueWrite((next) => {
            next.set(key, value);
            return true;
        });
    }
    async delete(key) {
        checkKey(key);
        this.assertOpen();
        await this.enqueueWrite((next) => next.delete(key));
    }
    async list(prefix) {
        checkListPrefix(prefix);
        const map = await this.loadMap();
        return [...map.keys()].filter((entry) => entry.startsWith(prefix));
    }
    dispose() {
        this.closed = true;
        // HB-631 addendum 23: interrupt a lock wait parked
        // on its retry timer (see acquireFileLock).
        this.lockRetryWake?.();
        // HB-631 addendum 25: interrupt a load retry parked
        // on its backoff timer the same way.
        this.loadRetryWake?.();
    }
}
exports.SingleFileKeyValueStore = SingleFileKeyValueStore;
const useSingleFileAuthState = (path, options = {}) => {
    // HB-808: options.fileLockTimeoutMs is dereferenced below, before
    // buildAuthState's own guard can run.
    checkOptionsShape(options, ['fileLockTimeoutMs']);
    // HB-1004 add. 27: read fileLockTimeoutMs once; the ternary
    // read it twice, so a getter answering a short deadline then
    // NaN silently fell back to the 60 s default.
    // HB-1004 addendum 125: same guarded read at the factory.
    let fileLockTimeoutMs;
    try {
        fileLockTimeoutMs = options.fileLockTimeoutMs;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-file-lock-timeout', 'fileLockTimeoutMs could not be read');
    }
    return buildAuthState(new SingleFileKeyValueStore(path, fileLockTimeoutMs === undefined ? undefined : { fileLockTimeoutMs }), options, true, ['fileLockTimeoutMs']);
};
exports.useSingleFileAuthState = useSingleFileAuthState;
/**
 * Adapt a node:sqlite database to the SqlAuthClient the
 * SQL store consumes (upstream 7.2.4 parity minor: the
 * built-in driver needs no third-party package). The
 * database handle is host-supplied (`new DatabaseSync(path)`
 * from 'node:sqlite') so this module keeps no hard import
 * of an experimental built-in; prepared statements bind
 * the store's `?` placeholders positionally.
 */
const makeNodeSqliteClient = (database) => {
    // fix2244 (HB-1015 addendum 128): a lawful database
    // handle carrying a definitive refusal field beside
    // prepare is the backend declaring itself failed — it
    // must not serve creds/signal reads. Same verdict as
    // an error-only database.
    if (isDefinitiveRefusalRecord(database)) {
        throw new errors_js_1.ConfigError('invalid-sql-client', 'makeNodeSqliteClient database carried a definitive refusal record');
    }
    // HB-1004 addendum 351: read prepare exactly once under
    // guard and judge liveness — a throwing prepare getter
    // (or a revoked handle) escaped raw past the typeof gate,
    // and a revoked prepare constructed fine only to throw
    // raw at first use. The sibling constructors' discipline
    // (addenda 18/131/153) applies here too.
    let prepareMethod;
    try {
        prepareMethod = database && typeof database === 'object' && !Array.isArray(database) ? database.prepare : undefined;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-sql-client', 'makeNodeSqliteClient database methods could not be read');
    }
    // fix2300 (HB-1015 addendum 135): a lawful prepare
    // function carrying a definitive refusal field declared
    // itself failed — judged on the read function, same
    // verdict as a non-function prepare.
    if (typeof prepareMethod !== 'function' || !isLiveFunction(prepareMethod) || isDefinitiveRefusalRecord(prepareMethod)) {
        throw new errors_js_1.ConfigError('invalid-sql-client', 'makeNodeSqliteClient needs a node:sqlite DatabaseSync handle');
    }
    const pinnedPrepare = prepareMethod;
    const prepare = (sql) => {
        const statement = pinnedPrepare.call(database, sql);
        // fix2244 (HB-1015 addendum 128): a lawful statement
        // carrying a definitive refusal field beside run/all
        // declared this prepare failed — its rows are not
        // stored facts. Same verdict as an unusable statement.
        if (isDefinitiveRefusalRecord(statement)) {
            throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite handle returned a statement carrying a definitive refusal record');
        }
        let run;
        let all;
        try {
            run = statement && typeof statement === 'object' ? statement.run : undefined;
            all = statement && typeof statement === 'object' ? statement.all : undefined;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite handle returned an unusable statement');
        }
        // fix2300 (HB-1015 addendum 135): lawful run/all
        // functions carrying a definitive refusal field
        // declared themselves failed — judged on the read
        // functions before either is bound into the adapter.
        if (typeof run !== 'function' ||
            !isLiveFunction(run) ||
            isDefinitiveRefusalRecord(run) ||
            typeof all !== 'function' ||
            !isLiveFunction(all) ||
            isDefinitiveRefusalRecord(all)) {
            throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite handle returned an unusable statement');
        }
        return {
            run: (...params) => run.call(statement, ...params),
            all: (...params) => all.call(statement, ...params)
        };
    };
    return {
        // HB-1015 addendum 58 (fix1872): forward the
        // driver's run() answer as the execute ack — it
        // was discarded here, so SqlKeyValueStore's ack
        // judgement only ever saw void and a refused
        // write resolved as stored. A driver result
        // object ({ changes }) stays lawful downstream.
        execute: async (sql, params) => prepare(sql).run(...params),
        query: async (sql, params) => {
            const rows = prepare(sql).all(...params);
            // HB-1004 addendum 351: the rows shape probe and the
            // per-row reads are guarded — a revoked rows proxy
            // or a throwing row getter escaped raw.
            let isRows = false;
            try {
                isRows = Array.isArray(rows);
            }
            catch {
                isRows = false;
            }
            if (!isRows) {
                throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite query returned no row array');
            }
            // fix2244 (HB-1015 addendum 128): a definitive
            // field on the rows array itself is the same
            // refusal beside lawful rows — judged before the
            // count/mapping below reads any row from it.
            if (isDefinitiveRefusalRecord(rows)) {
                throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite query returned rows carrying a definitive refusal record');
            }
            // fix2086 (HB-982 addendum 244): the row count is
            // judged before any copy is built — the bare .map
            // materialised a second whole copy of however many
            // rows the host answered, ahead of the store's own
            // walk cap. The bound is the largest answer a
            // legitimate query here can carry (the list walk
            // cap plus its one sentinel row), so downstream
            // verdicts keep their exact boundary.
            let rowCount;
            try {
                rowCount = rows.length;
            }
            catch {
                throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite query returned an unreadable row array');
            }
            if (!Number.isSafeInteger(rowCount) || rowCount < 0 || rowCount > MAX_SQL_LIST_WALK + 1) {
                throw new errors_js_1.ConfigError('invalid-sql-client', `the node:sqlite query returned more than ${MAX_SQL_LIST_WALK + 1} rows`, {
                    limit: MAX_SQL_LIST_WALK + 1
                });
            }
            const mapped = [];
            for (let index = 0; index < rowCount; index += 1) {
                let row;
                try {
                    row = rows[index];
                }
                catch {
                    throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite query returned an unreadable row');
                }
                // fix2244 (HB-1015 addendum 128): a definitive
                // field on a row is judged here, before the
                // {k, v} mapping below strips it and the store's
                // own row judgement (fix2192) can no longer see
                // the refusal beside the lawful value.
                if (isDefinitiveRefusalRecord(row)) {
                    throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite query returned a row carrying a definitive refusal record');
                }
                let k;
                let v;
                try {
                    const record = row;
                    k = record?.k;
                    v = record?.v;
                }
                catch {
                    throw new errors_js_1.ConfigError('invalid-sql-client', 'the node:sqlite query returned an unreadable row');
                }
                // HB-1015 addendum 47 (fix1835): k/v ride
                // through as read. Coercing a non-string or
                // absent field to '' turned a sparse row
                // ({k: 'k1'} with no v, or v: 42) into a
                // stored empty string, bypassing the
                // corrupt-record verdict addendum 13 gives
                // the same row on the direct SQL client
                // path — SqlKeyValueStore judges the row.
                mapped.push({ k: k, v: v });
            }
            return mapped;
        }
    };
};
exports.makeNodeSqliteClient = makeNodeSqliteClient;
const TABLE_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const checkSqlClient = (client, factory, backendTimeoutMs) => {
    // fix2240 (HB-1015 addendum 125): a lawful client object
    // carrying a definitive refusal field beside execute/query
    // is the backend declaring itself failed — it must not
    // serve creds/signal reads. Same verdict as an error-only
    // client.
    if (isDefinitiveRefusalRecord(client)) {
        throw new errors_js_1.ConfigError('invalid-sql-client', `${factory} SqlAuthClient carried a definitive refusal record`);
    }
    // HB-1004 add. 18: read execute/query once, validate the
    // locals, and return bound snapshots — re-reading them per
    // operation let a changing getter throw a raw TypeError past
    // this constructor guard.
    // HB-1004 addendum 131: the method reads are guarded — a
    // throwing execute getter escaped raw past this guard.
    let execute;
    let query;
    try {
        execute = client && typeof client === 'object' && !Array.isArray(client) ? client.execute : undefined;
        query = client && typeof client === 'object' && !Array.isArray(client) ? client.query : undefined;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-sql-client', `${factory} SqlAuthClient methods could not be read`);
    }
    if (typeof execute !== 'function' || typeof query !== 'function') {
        throw new errors_js_1.ConfigError('invalid-sql-client', `${factory} needs a SqlAuthClient with execute/query methods`);
    }
    // fix2294 (HB-1015 addendum 131): a lawful execute/query
    // function carrying a definitive refusal field declared
    // that operation failed — it must not be bound into the
    // snapshot beside the judged client object (fix2240).
    // Same verdict as a non-function.
    if (isDefinitiveRefusalRecord(execute) || isDefinitiveRefusalRecord(query)) {
        throw new errors_js_1.ConfigError('invalid-sql-client', `${factory} SqlAuthClient method carried a definitive refusal record`);
    }
    // HB-676 addenda 58/65: adopt the client results so a
    // then() returning a rejected promise cannot orphan.
    // HB-1043 addendum 24: execute is the write funnel —
    // its raw settlements register so the store's drain
    // can wait out a write that lost its timeout race.
    const writeTracker = { pending: new Set() };
    return {
        // HB-676 addendum 91: wrap the client's own throws
        // like the adapter boundary (see callBackend).
        execute: (sql, params) => callBackend('execute', () => execute.call(client, sql, params), backendTimeoutMs, writeTracker),
        query: (sql, params) => callBackend('query', () => query.call(client, sql, params), backendTimeoutMs),
        drainWrites: () => drainBackendWrites(writeTracker)
    };
};
class SqlKeyValueStore {
    client;
    dialect;
    table;
    ready;
    /**
     * HB-1043 addendum 24: wait for every SQL write
     * issued so far to really settle. The auth-state
     * adapter drains this through its write funnel so a
     * write that lost its timeout race lands before the
     * next write on its chain, never behind it.
     */
    async drainBackendWrites() {
        await this.client.drainWrites();
    }
    constructor(client, dialect, table = 'auth_state', backendTimeoutMs = exports.DEFAULT_BACKEND_TIMEOUT_MS) {
        assertBackendTimeoutMs(backendTimeoutMs);
        const methods = checkSqlClient(client, 'SqlKeyValueStore', backendTimeoutMs);
        // HB-824: the shape test alone is not a type check —
        // RegExp.test coerces its argument, so null/true/['a'] all
        // "passed" as the identifiers "null"/"true"/"a" and were
        // interpolated into SQL. The dialect is validated with the
        // same strictness: an unknown one used to fall silently
        // into the sqlite placeholder/upsert branches.
        // HB-982 addendum 219 (fix1958): the rejected
        // table/dialect echoes are capped like every other
        // rejected value in this file.
        if (typeof table !== 'string' || !TABLE_SHAPE.test(table)) {
            throw new errors_js_1.ConfigError('invalid-table', 'auth-state table must be a plain SQL identifier of at most 64 characters', { table: echoRejectedValue(table) });
        }
        if (dialect !== 'sqlite' && dialect !== 'mysql' && dialect !== 'postgres') {
            throw new errors_js_1.ConfigError('invalid-dialect', 'auth-state dialect must be one of sqlite, mysql, postgres', { dialect: echoRejectedValue(dialect) });
        }
        this.client = methods;
        this.dialect = dialect;
        this.table = table;
    }
    placeholder(index) {
        return this.dialect === 'postgres' ? `$${index}` : '?';
    }
    // HB-625 addendum 23: the per-dialect key cap — MySQL's
    // utf8mb4 primary key holds at most 768 characters, so
    // a longer key refuses here with the cap named instead
    // of departing into a server-side failure.
    checkDialectKey(key) {
        checkKey(key);
        if (this.dialect === 'mysql' && key.length > MYSQL_MAX_KEY_LENGTH) {
            fail('invalid-key', `a MySQL store key must fit the ${MYSQL_MAX_KEY_LENGTH}-character primary-key cap`, {
                length: key.length,
                limit: MYSQL_MAX_KEY_LENGTH
            });
        }
    }
    // HB-1015 addendum 46 (fix1834): a false/null execute
    // ack is the client's definitive "not written" answer.
    // SQL was the one bundled backend discarding its write
    // ack (Mongo/Redis/Object judge theirs, addenda
    // 7/8/28), so a refused INSERT/DELETE resolved as
    // stored. A void ack or a driver result object stays
    // lawful. Addendum 84 (fix1977): every other
    // primitive/array ack takes the same verdict.
    async executeJudged(sql, params) {
        const ack = await this.client.execute(sql, params);
        if (!isLawfulAck(ack)) {
            fail('write-failed', 'a SQL auth-state write answered no acknowledgement');
        }
    }
    ensureTable() {
        if (!this.ready) {
            // HB-1015 addendum 24: the MySQL key column carries
            // a binary collation. The server default
            // (utf8mb4_0900_ai_ci / *_general_ci) compares the
            // primary key case-insensitively, so two namespaces
            // differing only in capitalization ('Prod' /
            // 'prod', both legal) shared one row: the later
            // save overwrote the earlier namespace's record
            // and its loads then adopted the neighbour's
            // credentials, while every other backend compares
            // keys case-sensitively. utf8mb4_bin makes the
            // key comparison byte-exact like the rest. A
            // table created before this fix keeps its old
            // collation — CREATE TABLE IF NOT EXISTS does not
            // alter it — so a host with an existing table
            // must ALTER it to the binary collation itself.
            // HB-625 addendum 23: the MySQL key column is
            // VARCHAR(768) — the utf8mb4 primary-key ceiling
            // (3072 bytes) — and keys past it refuse at this
            // boundary (checkDialectKey) instead of failing
            // inside the server or truncating silently. The
            // old VARCHAR(512) contradicted the 1024 key
            // contract every other backend honours. A table
            // created before this fix keeps its old width —
            // CREATE TABLE IF NOT EXISTS does not alter it —
            // so a host with an existing table must ALTER
            // the k column to VARCHAR(768) itself.
            const columns = this.dialect === 'mysql'
                ? '(k VARCHAR(768) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY, v LONGTEXT NOT NULL)'
                : '(k TEXT PRIMARY KEY, v TEXT NOT NULL)';
            // HB-1015 addendum 1: a host execute() returning a
            // non-promise (undefined) used to throw a raw TypeError
            // on pending.catch and leave this.ready undefined.
            const pending = this.executeJudged(`CREATE TABLE IF NOT EXISTS ${this.table} ${columns}`, []);
            this.ready = pending;
            // A rejected CREATE TABLE must not wedge the store for its
            // whole lifetime (HB-711): clear the cached promise on
            // rejection so the next operation retries the create. The
            // caller of THIS attempt still receives the rejection
            // through the returned promise; this branch only resets
            // the cache and always resolves, so it is not an orphan.
            pending.catch(() => {
                if (this.ready === pending) {
                    this.ready = undefined;
                }
            });
        }
        return this.ready;
    }
    async get(key) {
        this.checkDialectKey(key);
        await this.ensureTable();
        const rows = await this.client.query(`SELECT k AS k, v AS v FROM ${this.table} WHERE k = ${this.placeholder(1)}`, [key]);
        // HB-1015: the host client's rows are untrusted — a null
        // row or a non-string v used to leak verbatim (or throw a
        // raw TypeError) instead of the structured corrupt-record
        // refusal every other decode path gives.
        // HB-1004 addendum 214: the shape probe is guarded — a
        // revoked Proxy answer threw a raw TypeError here.
        if (probeIsArray(rows) !== true) {
            fail('corrupt-record', 'a SQL auth-state query must answer an array of rows');
        }
        // fix2192 (HB-1015 addendum 121): a definitive field
        // on the rows array refuses the answer whole — its
        // row is not a stored fact beside a declared failure.
        if (isDefinitiveRefusalRecord(rows)) {
            fail('corrupt-record', 'a SQL auth-state query answer carried a definitive refusal record');
        }
        // HB-1015 addendum 7: k is the primary key, so a second
        // row for one key is a corrupt answer — reading rows[0]
        // silently picked one of two records.
        // HB-1004 addendum 206: the row count is WALKED, never
        // read off the length claim — an array Proxy answering
        // length 1 with a two-row iterator passed the length
        // gate and its first row was returned as the single
        // answer. Pull at most two rows through the iterator;
        // a second row is the corrupt answer addendum 7 names.
        // HB-1004 addendum 146: row field reads are guarded — a
        // throwing k/v getter is the corrupt-record verdict.
        let row;
        let rowCount = 0;
        const { iterator: rowIterator, next: rowIteratorNext } = acquireJudgedIterator(rows, 'a SQL auth-state query answer');
        let walkFinished = false;
        try {
            for (;;) {
                let step = { done: true, value: undefined };
                try {
                    step = rowIteratorNext();
                    if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                        fail('corrupt-record', 'a SQL auth-state query answer could not be read (an accessor threw)');
                    }
                    judgeIteratorStep(step, 'a SQL auth-state query answer');
                    // HB-676 addendum 112: a present non-boolean done
                    // is a malformed answer, not a finished one —
                    // walking past it read a truncated row set as
                    // complete.
                    const stepDone = step.done;
                    if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                        fail('corrupt-record', 'a SQL auth-state query answer could not be read (an accessor threw)');
                    }
                    if (stepDone === true) {
                        walkFinished = true;
                        break;
                    }
                    rowCount += 1;
                    if (rowCount === 1) {
                        row = step.value;
                    }
                }
                catch (error) {
                    if (isKernelError(error)) {
                        throw error;
                    }
                    fail('corrupt-record', 'a SQL auth-state query answer could not be read (an accessor threw)');
                }
                if (rowCount > 1) {
                    break;
                }
            }
        }
        finally {
            if (!walkFinished) {
                closeIterator(rowIterator);
            }
        }
        if (rowCount > 1) {
            fail('corrupt-record', 'a SQL auth-state query answered more than one row for one key');
        }
        // HB-1015 addendum 33: absence is judged by the row
        // COUNT, never by the row value — an answer of
        // [undefined] (or a sparse [,]) walks one row whose
        // value is undefined, and reading that as "absent"
        // silently missed a stored record. One walked row
        // that is not a record takes the corrupt-record
        // verdict below.
        if (rowCount === 0) {
            return undefined;
        }
        // HB-1015 addendum 2: the row's own k must be the key that
        // was asked for — a host client answering another key's
        // row handed that record's value to this reader.
        let rowKey;
        let rowValue;
        try {
            rowKey = isRecord(row) ? row['k'] : undefined;
            rowValue = isRecord(row) ? row['v'] : undefined;
        }
        catch {
            fail('corrupt-record', 'a stored SQL row could not be read (an accessor threw)');
        }
        if (!isRecord(row) || rowKey !== key) {
            fail('corrupt-record', 'a stored SQL row does not carry the requested key');
        }
        // fix2156 (HB-1015 addendum 116): a lawful value beside
        // a definitive field on its own row is not a stored
        // fact — the backend declared this read failed.
        if (isDefinitiveRefusalRecord(row)) {
            fail('corrupt-record', 'a stored SQL row carried a definitive refusal record');
        }
        // HB-1015 addendum 13: a row that exists but carries
        // no value is a corrupt record, not an absent one —
        // checkBackendValue read undefined as absence and
        // the load silently missed a stored record.
        if (rowValue === undefined) {
            fail('corrupt-record', 'a stored SQL row carries no value');
        }
        return checkBackendValue(rowValue, 'a stored SQL value');
    }
    async set(key, value) {
        this.checkDialectKey(key);
        checkValue(value);
        await this.ensureTable();
        if (this.dialect === 'mysql') {
            await this.executeJudged(`INSERT INTO ${this.table} (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [key, value]);
        }
        else {
            await this.executeJudged(`INSERT INTO ${this.table} (k, v) VALUES (${this.placeholder(1)}, ${this.placeholder(2)}) ON CONFLICT(k) DO UPDATE SET v = EXCLUDED.v`, [key, value]);
        }
    }
    async delete(key) {
        this.checkDialectKey(key);
        await this.ensureTable();
        await this.executeJudged(`DELETE FROM ${this.table} WHERE k = ${this.placeholder(1)}`, [key]);
    }
    async list(prefix) {
        checkListPrefix(prefix);
        await this.ensureTable();
        // HB-982 addendum 36: select the KEY column only — list
        // runs after every collection save (enforceCap), and
        // selecting v materialised every stored value (megabytes
        // of key material) just to discard it.
        // HB-982 addendum 91: the prefix filter runs IN the
        // query — selecting the whole table and filtering
        // here meant a shared table's foreign rows were all
        // materialised and counted against the enumeration
        // cap, so 50,001 foreign rows wedged list() for a
        // namespace holding one key. LIKE wildcards in the
        // prefix are escaped so a prefix naming '%' or '_'
        // matches literally; the ESCAPE literal is spelled
        // per dialect (a MySQL string literal needs the
        // backslash doubled). LIKE case folding differs by
        // dialect and collation, so the exact startsWith
        // filter below stays authoritative — the query
        // narrows, the code decides.
        const likePattern = `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
        const escapeClause = this.dialect === 'mysql' ? "ESCAPE '\\\\'" : "ESCAPE '\\'";
        // HB-982 addendum 144: the walk bound binds in
        // the query, not after it — without a LIMIT the
        // driver materialised every LIKE-matching row
        // (1,2M on a flooded shared table) before the
        // walk cap below could refuse. The limit is the
        // walk bound plus one, so a result that reaches
        // it still trips the walked verdict below
        // instead of truncating silently; every dialect
        // here spells LIMIT the same way, and the bound
        // is a module constant, never caller input.
        const rows = await this.client.query(`SELECT k AS k FROM ${this.table} WHERE k LIKE ${this.placeholder(1)} ${escapeClause} LIMIT ${MAX_SQL_LIST_WALK + 1}`, [likePattern]);
        // HB-1015: validate each row's shape (see get) — a null
        // row used to throw a raw TypeError out of the map.
        // HB-1004 addendum 214: guarded shape probe (see probeIsArray).
        if (probeIsArray(rows) !== true) {
            fail('corrupt-record', 'a SQL auth-state query must answer an array of rows');
        }
        // fix2192 (HB-1015 addendum 121): see get() — a
        // definitive field on the rows array refuses the list.
        if (isDefinitiveRefusalRecord(rows)) {
            fail('corrupt-record', 'a SQL auth-state query answer carried a definitive refusal record');
        }
        const keys = [];
        // HB-982 addendum 210 (fix1799): duplicates dedupe
        // during the walk, before the enumeration cap —
        // the cap counts keys, not copies (the trim
        // listing and the enumeration snapshot already
        // judge this way). 50.001 copies of one key from
        // a join without DISTINCT or a legacy adapter
        // used to refuse the list whole while the trim
        // listing over the same answer counted one key.
        const seen = new Set();
        let enumerated = 0;
        let walked = 0;
        // HB-1004 addendum 153: the iterator acquisition
        // takes the corrupt-record verdict next() already had.
        const { iterator: rowIterator, next: rowIteratorNext } = acquireJudgedIterator(rows, 'a SQL auth-state key list');
        let walkFinished = false;
        try {
            for (;;) {
                let step = { done: true, value: undefined };
                let row;
                try {
                    step = rowIteratorNext();
                    if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                        fail('corrupt-record', 'a SQL auth-state key list could not be read (an accessor threw)');
                    }
                    judgeIteratorStep(step, 'a SQL auth-state key list');
                    // HB-676 addendum 107: a present non-boolean done
                    // is a malformed listing, not a finished one.
                    const stepDone = step.done;
                    if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                        fail('corrupt-record', 'a SQL auth-state key list could not be read (an accessor threw)');
                    }
                    if (stepDone === true) {
                        walkFinished = true;
                        break;
                    }
                    row = step.value;
                }
                catch (error) {
                    if (isKernelError(error)) {
                        throw error;
                    }
                    fail('corrupt-record', 'a SQL auth-state key list could not be read (an accessor threw)');
                }
                // HB-982 addendum 26: bound the row walk (see
                // snapshotBackendKeys). HB-982 addendum 91: the
                // walk bound counts every row stepped over (it
                // terminates a non-conforming endless answer),
                // while the enumeration cap below counts only
                // rows carrying the prefix — foreign rows a
                // client returns despite the query filter are
                // stepped over, never counted against the cap
                // that wedged list() on shared tables.
                walked += 1;
                if (walked > MAX_SQL_LIST_WALK) {
                    fail('corrupt-record', `a SQL auth-state key list walks more than ${MAX_SQL_LIST_WALK} rows`);
                }
                let rowKey;
                try {
                    rowKey = isRecord(row) ? row['k'] : undefined;
                }
                catch {
                    fail('corrupt-record', 'a SQL auth-state row could not be read (an accessor threw)');
                }
                // HB-982 addendum 126: a row whose k is not a
                // string cannot be one of this store's
                // records (every key it writes is a string) —
                // it is a foreign row sharing the table,
                // stepped over like the foreign string keys
                // below (the Mongo list's addendum-120 rule).
                // Judging it before the prefix filter wedged
                // every list() — and with it every collection
                // trim — for as long as the foreign row sat
                // in the table.
                if (typeof rowKey !== 'string') {
                    continue;
                }
                if (!rowKey.startsWith(prefix) || seen.has(rowKey)) {
                    continue;
                }
                // fix2192 (HB-1015 addendum 121): the selected
                // row judges like the rows array — a definitive
                // field on a row this list would return refuses
                // the list; foreign/duplicate rows step over
                // above, unjudged, like their keys.
                if (isDefinitiveRefusalRecord(row)) {
                    fail('corrupt-record', 'a SQL auth-state row carried a definitive refusal record');
                }
                seen.add(rowKey);
                enumerated += 1;
                if (enumerated > MAX_BACKEND_KEY_ENUMERATION) {
                    fail('corrupt-record', `a SQL auth-state key list enumerates more than ${MAX_BACKEND_KEY_ENUMERATION} keys`);
                }
                keys.push(rowKey);
            }
        }
        finally {
            if (!walkFinished) {
                closeIterator(rowIterator);
            }
        }
        // HB-1015 addendum 3: cap-check the keys that are ours
        // (see listInner) — a foreign over-cap row must not refuse
        // the list, an own one is a corrupt record. Only
        // prefix-carrying rows were collected above.
        return checkBackendKeys(keys, 'a SQL auth-state key list');
    }
    /**
     * HB-725 addendum 9: the trim listing. The list()
     * enumeration cap refused at 50.001 prefix keys, so
     * the adapter trim never ran on this backend past
     * that flood. This walk takes the trim bound
     * instead: it counts every accepted key, collects
     * at most the enumeration cap of them, and reports
     * truncation rather than refusing — the trim then
     * converges across saves.
     */
    async listForTrim(prefix, accept) {
        assertTrimAccept(accept, 'a SQL auth-state key list');
        checkListPrefix(prefix);
        await this.ensureTable();
        const likePattern = `${prefix.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
        const escapeClause = this.dialect === 'mysql' ? "ESCAPE '\\\\'" : "ESCAPE '\\'";
        const rows = await this.client.query(`SELECT k AS k FROM ${this.table} WHERE k LIKE ${this.placeholder(1)} ${escapeClause} LIMIT ${MAX_TRIM_WALK + 1}`, [likePattern]);
        if (probeIsArray(rows) !== true) {
            fail('corrupt-record', 'a SQL auth-state query must answer an array of rows');
        }
        // fix2192 (HB-1015 addendum 121): see get() — a
        // definitive field on the trim rows array refuses
        // the listing before any victim is counted from it.
        if (isDefinitiveRefusalRecord(rows)) {
            fail('corrupt-record', 'a SQL auth-state query answer carried a definitive refusal record');
        }
        const keys = [];
        const seen = new Set();
        let acceptedTotal = 0;
        let walked = 0;
        let truncated = false;
        const { iterator: rowIterator, next: rowIteratorNext } = acquireJudgedIterator(rows, 'a SQL auth-state key list');
        let walkFinished = false;
        try {
            for (;;) {
                let step = { done: true, value: undefined };
                let row;
                try {
                    step = rowIteratorNext();
                    if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                        fail('corrupt-record', 'a SQL auth-state key list could not be read (an accessor threw)');
                    }
                    judgeIteratorStep(step, 'a SQL auth-state key list');
                    const stepDone = step.done;
                    if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                        fail('corrupt-record', 'a SQL auth-state key list could not be read (an accessor threw)');
                    }
                    if (stepDone === true) {
                        walkFinished = true;
                        break;
                    }
                    row = step.value;
                }
                catch (error) {
                    if (isKernelError(error)) {
                        throw error;
                    }
                    fail('corrupt-record', 'a SQL auth-state key list could not be read (an accessor threw)');
                }
                walked += 1;
                if (walked > MAX_TRIM_WALK) {
                    truncated = true;
                    break;
                }
                let rowKey;
                try {
                    rowKey = isRecord(row) ? row['k'] : undefined;
                }
                catch {
                    fail('corrupt-record', 'a SQL auth-state row could not be read (an accessor threw)');
                }
                if (typeof rowKey !== 'string' || seen.has(rowKey)) {
                    continue;
                }
                seen.add(rowKey);
                if (!rowKey.startsWith(prefix) || !accept(rowKey)) {
                    continue;
                }
                // fix2192 (HB-1015 addendum 121): the selected
                // trim row judges like the rows array (see
                // list()); unselected rows step over unjudged.
                if (isDefinitiveRefusalRecord(row)) {
                    fail('corrupt-record', 'a SQL auth-state row carried a definitive refusal record');
                }
                acceptedTotal += 1;
                if (keys.length < MAX_BACKEND_KEY_ENUMERATION) {
                    keys.push(rowKey);
                }
                else {
                    truncated = true;
                }
            }
        }
        finally {
            if (!walkFinished) {
                closeIterator(rowIterator);
            }
        }
        return { keys, acceptedTotal, truncated };
    }
}
exports.SqlKeyValueStore = SqlKeyValueStore;
const makeSqlAuthState = (client, dialect, options) => {
    // HB-808: options.table is dereferenced here, before
    // buildAuthState's own guard can run.
    checkOptionsShape(options, ['table']);
    // HB-1004 addendum 125: a throwing table getter is a
    // structured config refusal, never a raw escape.
    let table;
    try {
        table = options.table;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-table', 'sql auth-state table could not be read');
    }
    // HB-975 addendum 27: only an absent table defaults — an
    // explicit null reaches the store constructor's refusal.
    return buildAuthState(new SqlKeyValueStore(client, dialect, table === undefined ? 'auth_state' : table, resolveBackendTimeoutMs(options)), options, true, ['table']);
};
const useSqliteAuthState = (client, options = {}) => makeSqlAuthState(client, 'sqlite', options);
exports.useSqliteAuthState = useSqliteAuthState;
const useMysqlAuthState = (client, options = {}) => makeSqlAuthState(client, 'mysql', options);
exports.useMysqlAuthState = useMysqlAuthState;
const usePostgresAuthState = (client, options = {}) => makeSqlAuthState(client, 'postgres', options);
exports.usePostgresAuthState = usePostgresAuthState;
class MongoKeyValueStore {
    findOne;
    updateOne;
    deleteOne;
    find;
    backendTimeoutMs;
    /** HB-1043 addendum 39: raw write settlements, drained like the SQL backend's (addendum 24). */
    writeTracker = { pending: new Set() };
    /**
     * HB-1043 addendum 39: wait for every write issued so
     * far to really settle. Without the drain slot a
     * write that lost its timeout race landed after the
     * delete behind it and resurrected the record — the
     * addendum 24 hazard on a backend the fix never
     * reached. The auth-state adapter drains this slot
     * through its write funnel.
     */
    async drainBackendWrites() {
        await drainBackendWrites(this.writeTracker);
    }
    constructor(collection, backendTimeoutMs = exports.DEFAULT_BACKEND_TIMEOUT_MS) {
        assertBackendTimeoutMs(backendTimeoutMs);
        // fix2241 (HB-1015 addendum 126): a lawful collection
        // object carrying a definitive refusal field beside its
        // methods is the backend declaring itself failed — it
        // must not serve creds/signal document reads. Same
        // verdict as an error-only collection.
        if (isDefinitiveRefusalRecord(collection)) {
            throw new errors_js_1.ConfigError('invalid-mongo-collection', 'useMongoAuthState MongoAuthCollection carried a definitive refusal record');
        }
        this.backendTimeoutMs = backendTimeoutMs;
        // HB-1004 add. 39: read each method once, validate the
        // locals, and keep bound snapshots — re-reading per
        // operation let a changing getter throw a raw TypeError
        // past this constructor guard.
        // HB-1004 addendum 131: the method reads are guarded — a
        // throwing findOne getter escaped raw past this guard.
        let findOne;
        let updateOne;
        let deleteOne;
        let find;
        try {
            findOne = collection && typeof collection === 'object' && !Array.isArray(collection) ? collection.findOne : undefined;
            updateOne = collection && typeof collection === 'object' && !Array.isArray(collection) ? collection.updateOne : undefined;
            deleteOne = collection && typeof collection === 'object' && !Array.isArray(collection) ? collection.deleteOne : undefined;
            find = collection && typeof collection === 'object' && !Array.isArray(collection) ? collection.find : undefined;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-mongo-collection', 'useMongoAuthState MongoAuthCollection methods could not be read');
        }
        // HB-1004 addendum 239: `find` is bound and invoked
        // synchronously below (not through callBackend), so
        // its verdict probes liveness beside typeof — a
        // revoked callable answered 'function', bound cleanly,
        // and threw a raw TypeError on the first list(). The
        // callBackend-wrapped methods keep the typeof verdict:
        // a revoked one takes the structured backend-failed
        // verdict at its first wrapped call.
        if (typeof findOne !== 'function' || typeof updateOne !== 'function' || typeof deleteOne !== 'function' || !isLiveFunction(find)) {
            throw new errors_js_1.ConfigError('invalid-mongo-collection', 'useMongoAuthState needs a MongoAuthCollection with findOne/updateOne/deleteOne/find methods');
        }
        // fix2295 (HB-1015 addendum 132): a lawful collection
        // function carrying a definitive refusal field
        // declared that operation failed — it must not be
        // bound into the snapshot beside the judged
        // collection object (fix2241). Same verdict as a
        // non-function.
        for (const method of [findOne, updateOne, deleteOne, find]) {
            if (isDefinitiveRefusalRecord(method)) {
                throw new errors_js_1.ConfigError('invalid-mongo-collection', 'useMongoAuthState MongoAuthCollection method carried a definitive refusal record');
            }
        }
        // HB-676 addenda 58/65: adopt the collection results
        // so a then() returning a rejected promise cannot orphan.
        // HB-676 addendum 91: callBackend also wraps a method's
        // own synchronous throw / plain rejection into
        // auth-state/backend-failed, so direct users of this
        // backend get the structured verdict too. `find` stays
        // raw — it answers a cursor synchronously — and its
        // call site in list() wraps the throw there.
        // HB-1004 addendum 390 (fix1957): `find` is invoked
        // through .call like every sibling backend method,
        // never .bind — a host find whose bind slot throws
        // escaped this constructor raw, the one unguarded
        // constructor path left on this backend.
        this.findOne = (filter) => callBackend('findOne', () => findOne.call(collection, filter), backendTimeoutMs);
        this.updateOne = (filter, update, options) => callBackend('updateOne', () => updateOne.call(collection, filter, update, options), backendTimeoutMs, this.writeTracker);
        this.deleteOne = (filter) => callBackend('deleteOne', () => deleteOne.call(collection, filter), backendTimeoutMs, this.writeTracker);
        this.find = (filter, options) => find.call(collection, filter, options);
    }
    async get(key) {
        checkKey(key);
        const doc = await this.findOne({ _id: key });
        if (doc === null || doc === undefined) {
            return undefined;
        }
        // fix2156 (HB-1015 addendum 116): a lawful value beside
        // a definitive field on its own document is not a
        // stored fact — the backend declared this read failed
        // (see the SQL row judgement).
        if (isDefinitiveRefusalRecord(doc)) {
            fail('corrupt-record', 'a stored document carried a definitive refusal record');
        }
        // HB-1015 addendum 2: the document's own _id must be the
        // key that was asked for (see the SQL backend).
        // HB-1004 addendum 146: document field reads are
        // guarded — a throwing _id/value getter is the
        // corrupt-record verdict.
        let docId;
        let docValue;
        try {
            docId = isRecord(doc) ? doc['_id'] : undefined;
            docValue = isRecord(doc) ? doc['value'] : undefined;
        }
        catch {
            fail('corrupt-record', 'a stored document could not be read (an accessor threw)');
        }
        if (!isRecord(doc) || docId !== key) {
            fail('corrupt-record', 'a stored document does not carry the requested key');
        }
        // HB-1015 addendum 13: a document that exists but
        // carries no value is corrupt, not absent (see the
        // SQL backend).
        if (docValue === undefined) {
            fail('corrupt-record', 'a stored document carries no value');
        }
        // HB-1015: a document whose value is not a string used to
        // leak verbatim typed as a stored string.
        return checkBackendValue(docValue, 'a stored document value');
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        const ack = await this.updateOne({ _id: key }, { $set: { value } }, { upsert: true });
        // HB-1015 addendum 7: a definitive no-write ack used to
        // be discarded — set() resolved while no record landed.
        // Only the definitive shapes refuse: an unacknowledged
        // write, a null ack, or an acknowledged write that
        // matched and upserted nothing. A void/undefined ack
        // (the interface's Promise<unknown>) stays accepted.
        if (ack === null) {
            fail('write-failed', 'a document auth-state write answered no acknowledgement');
        }
        // HB-1004 addendum 214: an acknowledgement that cannot
        // answer its own shape (a revoked Proxy) is unreadable,
        // not a void ack — accepting it would resolve a write
        // whose landing was never confirmed.
        if (typeof ack === 'object' && ack !== null && probeIsArray(ack) === undefined) {
            fail('write-failed', 'a document auth-state write acknowledgement could not be read (an accessor threw)');
        }
        // HB-1015 addendum 30: only a known landed shape is
        // accepted — a void ack, or a driver record whose
        // fields prove the write. Every other answer
        // (false, 0, an error string, an array, a record
        // with no driver fields) used to fall past the
        // isRecord gate and resolve as landed while nothing
        // was stored: a creds save resolved and the next
        // load read the account as unregistered.
        if (ack !== undefined && !isRecord(ack)) {
            fail('write-failed', 'a document auth-state write answered no usable acknowledgement');
        }
        // fix2154 (HB-1015 addendum 114): lawful counts beside
        // a definitive error field are still a refused write —
        // the ack judgement every other write site takes
        // (isLawfulAck, fix2085) was never read on this arm, so
        // a save resolved over a backend-declared failure.
        if (isRecord(ack) && !isLawfulAck(ack)) {
            fail('write-failed', 'a document auth-state write acknowledgement carried a definitive refusal record');
        }
        if (isRecord(ack)) {
            let acknowledged;
            let matched;
            let upserted;
            let modified;
            try {
                acknowledged = ack['acknowledged'];
                matched = ack['matchedCount'];
                upserted = ack['upsertedCount'];
                modified = ack['modifiedCount'];
            }
            catch {
                fail('write-failed', 'a document auth-state write acknowledgement could not be read (an accessor threw)');
            }
            // HB-676 addendum 107: the ack fields are typed in
            // the driver contract — acknowledged a boolean, the
            // counts safe integers. A present field of any
            // other shape (acknowledged: 0, matchedCount: '1')
            // is a malformed answer, not a landed write:
            // judging only `=== false` and `=== 0` resolved
            // both as landed.
            // HB-1015 addendum 32: the counts are also judged
            // against what one single-document upsert can
            // answer — each count is 0 or 1, a document
            // either matched or was upserted (never both),
            // and modified never exceeds matched. An
            // impossible count is a malformed answer, not a
            // landed write.
            const countInRange = (count) => count === undefined || (typeof count === 'number' && Number.isSafeInteger(count) && (count === 0 || count === 1));
            if ((acknowledged !== undefined && typeof acknowledged !== 'boolean') ||
                !countInRange(matched) ||
                !countInRange(upserted) ||
                !countInRange(modified) ||
                (matched === 1 && upserted === 1) ||
                (modified === 1 && matched !== 1)) {
                fail('write-failed', 'a document auth-state write acknowledgement could not be read (an accessor threw)');
            }
            // HB-1015 addendum 30: a record carrying no
            // driver count proves nothing landed — the
            // driver's own answer always carries the
            // counts.
            if (matched === undefined && upserted === undefined) {
                fail('write-failed', 'a document auth-state write answered no usable acknowledgement');
            }
            if (acknowledged === false || ((matched ?? 0) === 0 && (upserted ?? 0) === 0)) {
                fail('write-failed', 'a document auth-state write matched and upserted no document');
            }
        }
    }
    async delete(key) {
        checkKey(key);
        const ack = await this.deleteOne({ _id: key });
        // HB-1015 addendum 8: a definitive no-delete ack used
        // to be discarded — delete() resolved while the
        // record stayed stored. Only the definitive shapes
        // refuse, mirroring set(): a null ack, or an
        // unacknowledged delete. A deletedCount of 0 is the
        // legitimate absent-key answer, and a void/undefined
        // ack stays accepted.
        if (ack === null) {
            fail('write-failed', 'a document auth-state delete answered no acknowledgement');
        }
        // HB-1004 addendum 214: an unprobeable acknowledgement
        // is unreadable, not a void ack (see set()).
        if (typeof ack === 'object' && ack !== null && probeIsArray(ack) === undefined) {
            fail('write-failed', 'a document auth-state delete acknowledgement could not be read (an accessor threw)');
        }
        // HB-1015 addendum 30: only a known landed shape is
        // accepted (see set()) — a false/0/string/array ack
        // resolved while the record stayed stored.
        if (ack !== undefined && !isRecord(ack)) {
            fail('write-failed', 'a document auth-state delete answered no usable acknowledgement');
        }
        // fix2154 (HB-1015 addendum 114): see set() — a lawful
        // deletedCount beside a definitive error field is a
        // refused delete, not a landed one.
        if (isRecord(ack) && !isLawfulAck(ack)) {
            fail('write-failed', 'a document auth-state delete acknowledgement carried a definitive refusal record');
        }
        if (isRecord(ack)) {
            let acknowledged;
            let deleted;
            try {
                acknowledged = ack['acknowledged'];
                deleted = ack['deletedCount'];
            }
            catch {
                fail('write-failed', 'a document auth-state delete acknowledgement could not be read (an accessor threw)');
            }
            // HB-676 addendum 107: a present acknowledged of
            // any non-boolean shape ('no', 0) or a malformed
            // deletedCount is a malformed answer, not a
            // landed delete — judging only `=== false`
            // resolved both as landed.
            // HB-1015 addendum 32: one single-document delete
            // removes 0 or 1 documents — a larger count is
            // impossible, not landed. A record with no
            // driver fields proves nothing either.
            if ((acknowledged !== undefined && typeof acknowledged !== 'boolean') ||
                (deleted !== undefined && (typeof deleted !== 'number' || !Number.isSafeInteger(deleted) || (deleted !== 0 && deleted !== 1))) ||
                (acknowledged === undefined && deleted === undefined)) {
                fail('write-failed', 'a document auth-state delete acknowledgement could not be read (an accessor threw)');
            }
            if (acknowledged === false) {
                fail('write-failed', 'a document auth-state delete was not acknowledged');
            }
        }
    }
    async list(prefix) {
        checkListPrefix(prefix);
        // HB-1015 addendum 1: a null cursor (or one without
        // toArray) from the host collection used to throw a raw
        // TypeError instead of the structured corrupt-record.
        // HB-982 addendum 36: ask the driver for this prefix's
        // ids only — find({}) with no projection materialised
        // every document's value on every list (which runs
        // after every collection save). The prefix is
        // regex-escaped; the startsWith filter below still
        // binds whatever an adapter returns.
        const filter = prefix.length > 0 ? { _id: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } } : {};
        // HB-676 addendum 91: find answers synchronously, so
        // its own throw escaped raw past the cursor guard
        // below — wrap it into the structured verdict.
        let cursor;
        try {
            cursor = this.find(filter, { projection: { _id: 1 }, limit: MAX_MONGO_LIST_WALK + 1 });
        }
        catch (err) {
            if (isKernelError(err)) {
                throw err;
            }
            fail('backend-failed', `the auth-state backend find failed: ${(0, errors_js_1.safeErrorMessage)(err)}`, { operation: 'find' });
        }
        // HB-1004 addendum 62: pin the cursor methods
        // exactly once — validating one read and calling a
        // second let a flipping getter throw a raw
        // TypeError past this structured guard.
        // HB-982 addendum 144: a cursor that can step
        // (next, the real driver's shape) is iterated
        // document by document and closed at the walk
        // bound, so the bound binds before materialisation
        // instead of after a toArray of the whole match
        // (1,2M documents on a flooded shared collection).
        // A cursor without next keeps the toArray path,
        // bounded by the limit option above for drivers
        // that honour it.
        let next;
        let close;
        let toArray;
        try {
            next = isRecord(cursor) ? cursor['next'] : undefined;
            close = isRecord(cursor) ? cursor['close'] : undefined;
            toArray = isRecord(cursor) ? cursor['toArray'] : undefined;
        }
        catch {
            fail('corrupt-record', 'a document auth-state cursor could not be read (an accessor threw)');
        }
        const closeCursor = () => {
            if (typeof close !== 'function') {
                return;
            }
            try {
                (0, thenable_js_1.settleThenable)(close.call(cursor));
            }
            catch {
                // Closing is best-effort teardown; the
                // walk's own verdict already stands.
            }
        };
        // fix2192 (HB-1015 addendum 121): a definitive field on
        // the cursor itself refuses the enumeration — its
        // documents are not a listing beside a declared failure.
        // fix2299 (HB-1015 addendum 134): the pinned cursor
        // functions judge the same way — a lawful
        // toArray/next/close carrying a definitive field
        // declared itself failed and must not walk or close
        // the listing. Only functions judge: a non-function
        // next still selects the toArray walk below. A
        // definitive close is never invoked; a lawful close
        // still tears the cursor down.
        if (isDefinitiveRefusalRecord(cursor) ||
            [next, close, toArray].some((method) => typeof method === 'function' && isDefinitiveRefusalRecord(method))) {
            if (typeof close !== 'function' || !isDefinitiveRefusalRecord(close)) {
                closeCursor();
            }
            fail('corrupt-record', 'a document auth-state cursor carried a definitive refusal record');
        }
        const keys = [];
        // HB-982 addendum 210 (fix1799): duplicates dedupe
        // during the walk, before the enumeration cap —
        // see the SQL list. The walk bound below still
        // counts every document stepped over.
        const seen = new Set();
        let enumerated = 0;
        let walked = 0;
        // One document's judgement, shared by the cursor
        // iteration and the toArray walk: the walk bound
        // counts every document stepped over (it
        // terminates a non-conforming endless answer),
        // while the enumeration cap counts only documents
        // carrying the prefix — foreign documents a
        // legacy adapter returns despite the query filter
        // are stepped over, never counted against the cap
        // that wedged list() on shared collections
        // (HB-982 addendum 94). A document whose _id is
        // not a string cannot be one of this store's
        // records — it is a foreign document sharing the
        // collection, stepped over like the foreign
        // string ids (HB-982 addendum 120).
        const judgeDoc = (doc) => {
            walked += 1;
            if (walked > MAX_MONGO_LIST_WALK) {
                fail('corrupt-record', `a document auth-state key list walks more than ${MAX_MONGO_LIST_WALK} documents`);
            }
            let docId;
            try {
                docId = isRecord(doc) ? doc['_id'] : undefined;
            }
            catch {
                fail('corrupt-record', 'a document auth-state entry could not be read (an accessor threw)');
            }
            if (typeof docId !== 'string') {
                return;
            }
            if (!docId.startsWith(prefix) || seen.has(docId)) {
                return;
            }
            // fix2192 (HB-1015 addendum 121): the selected
            // document judges like the cursor — a definitive
            // field on a document this list would return
            // refuses the list; foreign/duplicate documents
            // step over above, unjudged, like their ids.
            if (isDefinitiveRefusalRecord(doc)) {
                fail('corrupt-record', 'a document auth-state entry carried a definitive refusal record');
            }
            seen.add(docId);
            enumerated += 1;
            if (enumerated > MAX_BACKEND_KEY_ENUMERATION) {
                fail('corrupt-record', `a document auth-state key list enumerates more than ${MAX_BACKEND_KEY_ENUMERATION} keys`);
            }
            keys.push(docId);
        };
        // HB-1043 addendum 52: one absolute deadline for the
        // whole cursor walk — each step spends only what
        // remains of it.
        const walkDeadlineMs = performance.now() + this.backendTimeoutMs;
        // HB-1004 addendum 389: the cursor's `next` slot
        // selects the walk strategy, so it is judged by
        // liveness — a revoked callable answering
        // 'function' used to take the cursor path, fail
        // the whole enumeration backend-failed on its
        // first call, and never reach the healthy
        // toArray fallback on the same cursor.
        if (isLiveFunction(next)) {
            try {
                for (;;) {
                    const doc = await callBackend('find', () => next.call(cursor), walkStepTimeoutMs(walkDeadlineMs, 'find', this.backendTimeoutMs));
                    if (doc === null) {
                        break;
                    }
                    judgeDoc(doc);
                }
            }
            finally {
                closeCursor();
            }
        }
        else {
            // HB-676 addendum 202 (fix1978): the toArray
            // branch closes its cursor on every exit —
            // success, a rejecting toArray, and a judge
            // refusal mid-walk — like the next branch.
            try {
                if (typeof toArray !== 'function') {
                    fail('corrupt-record', 'a document auth-state query must answer a cursor with toArray');
                }
                const docs = await callBackend('find', () => toArray.call(cursor), this.backendTimeoutMs);
                // HB-1015: a null document (or non-string _id) used to
                // throw a raw TypeError out of the map.
                // HB-1004 addendum 214: guarded shape probe (see probeIsArray).
                if (probeIsArray(docs) !== true) {
                    fail('corrupt-record', 'a document auth-state query must answer an array of documents');
                }
                // fix2192 (HB-1015 addendum 121): a definitive
                // field on the documents array refuses it whole
                // (see the cursor judgement above).
                if (isDefinitiveRefusalRecord(docs)) {
                    fail('corrupt-record', 'a document auth-state query answer carried a definitive refusal record');
                }
                // HB-1004 addendum 153: the iterator acquisition
                // takes the corrupt-record verdict next() already had.
                const { iterator: docIterator, next: docIteratorNext } = acquireJudgedIterator(docs, 'a document auth-state key list');
                let walkFinished = false;
                try {
                    for (;;) {
                        let step = { done: true, value: undefined };
                        let doc;
                        try {
                            step = docIteratorNext();
                            if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                                fail('corrupt-record', 'a document auth-state key list could not be read (an accessor threw)');
                            }
                            judgeIteratorStep(step, 'a document auth-state key list');
                            // HB-676 addendum 107: a present non-boolean done
                            // is a malformed listing, not a finished one.
                            const stepDone = step.done;
                            if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                                fail('corrupt-record', 'a document auth-state key list could not be read (an accessor threw)');
                            }
                            if (stepDone === true) {
                                walkFinished = true;
                                break;
                            }
                            doc = step.value;
                        }
                        catch (error) {
                            if (isKernelError(error)) {
                                throw error;
                            }
                            fail('corrupt-record', 'a document auth-state key list could not be read (an accessor threw)');
                        }
                        judgeDoc(doc);
                    }
                }
                finally {
                    if (!walkFinished) {
                        closeIterator(docIterator);
                    }
                }
            }
            finally {
                closeCursor();
            }
        }
        // HB-1015 addendum 3: cap-check the keys that are ours
        // (see the SQL backend).
        return checkBackendKeys(keys.filter((entry) => entry.startsWith(prefix)), 'a document auth-state key list');
    }
    /**
     * HB-725 addendum 9: the trim listing (see the SQL
     * backend) — the cursor walk under the trim bound,
     * counting accepted ids past the enumeration cap.
     */
    async listForTrim(prefix, accept) {
        assertTrimAccept(accept, 'a document auth-state key list');
        checkListPrefix(prefix);
        const filter = prefix.length > 0 ? { _id: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } } : {};
        let cursor;
        try {
            cursor = this.find(filter, { projection: { _id: 1 }, limit: MAX_TRIM_WALK + 1 });
        }
        catch (err) {
            if (isKernelError(err)) {
                throw err;
            }
            fail('backend-failed', `the auth-state backend find failed: ${(0, errors_js_1.safeErrorMessage)(err)}`, { operation: 'find' });
        }
        let next;
        let close;
        let toArray;
        try {
            next = isRecord(cursor) ? cursor['next'] : undefined;
            close = isRecord(cursor) ? cursor['close'] : undefined;
            toArray = isRecord(cursor) ? cursor['toArray'] : undefined;
        }
        catch {
            fail('corrupt-record', 'a document auth-state cursor could not be read (an accessor threw)');
        }
        const closeCursor = () => {
            if (typeof close !== 'function') {
                return;
            }
            try {
                (0, thenable_js_1.settleThenable)(close.call(cursor));
            }
            catch {
                // Closing is best-effort teardown.
            }
        };
        // fix2192 (HB-1015 addendum 121): see list() — a
        // definitive field on the trim cursor refuses the
        // listing before any victim is counted from it.
        // fix2299 (HB-1015 addendum 134): see list() — the
        // pinned cursor functions judge the same way, and a
        // definitive close is never invoked.
        if (isDefinitiveRefusalRecord(cursor) ||
            [next, close, toArray].some((method) => typeof method === 'function' && isDefinitiveRefusalRecord(method))) {
            if (typeof close !== 'function' || !isDefinitiveRefusalRecord(close)) {
                closeCursor();
            }
            fail('corrupt-record', 'a document auth-state cursor carried a definitive refusal record');
        }
        const keys = [];
        const seen = new Set();
        let acceptedTotal = 0;
        let walked = 0;
        let truncated = false;
        const judgeDoc = (doc) => {
            walked += 1;
            if (walked > MAX_TRIM_WALK) {
                truncated = true;
                return false;
            }
            let docId;
            try {
                docId = isRecord(doc) ? doc['_id'] : undefined;
            }
            catch {
                fail('corrupt-record', 'a document auth-state entry could not be read (an accessor threw)');
            }
            if (typeof docId !== 'string' || seen.has(docId)) {
                return true;
            }
            seen.add(docId);
            if (!docId.startsWith(prefix) || !accept(docId)) {
                return true;
            }
            // fix2192 (HB-1015 addendum 121): the selected trim
            // document judges like the cursor (see list());
            // unselected documents step over unjudged.
            if (isDefinitiveRefusalRecord(doc)) {
                fail('corrupt-record', 'a document auth-state entry carried a definitive refusal record');
            }
            acceptedTotal += 1;
            if (keys.length < MAX_BACKEND_KEY_ENUMERATION) {
                keys.push(docId);
            }
            else {
                truncated = true;
            }
            return true;
        };
        // HB-1043 addendum 52: one absolute deadline for the
        // whole cursor walk (see list()).
        const walkDeadlineMs = performance.now() + this.backendTimeoutMs;
        // HB-1004 addendum 389: liveness-judged strategy
        // slot, as in list() — a dead `next` takes the
        // toArray walk so the trim listing still runs.
        if (isLiveFunction(next)) {
            try {
                for (;;) {
                    const doc = await callBackend('find', () => next.call(cursor), walkStepTimeoutMs(walkDeadlineMs, 'find', this.backendTimeoutMs));
                    if (doc === null || !judgeDoc(doc)) {
                        break;
                    }
                }
            }
            finally {
                closeCursor();
            }
        }
        else {
            // HB-676 addendum 202 (fix1978): the toArray
            // branch closes its cursor on every exit —
            // success, a rejecting toArray, and a judge
            // refusal mid-walk — like the next branch.
            try {
                if (typeof toArray !== 'function') {
                    fail('corrupt-record', 'a document auth-state query must answer a cursor with toArray');
                }
                const docs = await callBackend('find', () => toArray.call(cursor), this.backendTimeoutMs);
                if (probeIsArray(docs) !== true) {
                    fail('corrupt-record', 'a document auth-state query must answer an array of documents');
                }
                // fix2192 (HB-1015 addendum 121): see list() — a
                // definitive field on the trim documents array
                // refuses the listing whole.
                if (isDefinitiveRefusalRecord(docs)) {
                    fail('corrupt-record', 'a document auth-state query answer carried a definitive refusal record');
                }
                const { iterator: docIterator, next: docIteratorNext } = acquireJudgedIterator(docs, 'a document auth-state key list');
                let walkFinished = false;
                try {
                    for (;;) {
                        let step = { done: true, value: undefined };
                        let doc;
                        try {
                            step = docIteratorNext();
                            if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                                fail('corrupt-record', 'a document auth-state key list could not be read (an accessor threw)');
                            }
                            judgeIteratorStep(step, 'a document auth-state key list');
                            const stepDone = step.done;
                            if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                                fail('corrupt-record', 'a document auth-state key list could not be read (an accessor threw)');
                            }
                            if (stepDone === true) {
                                walkFinished = true;
                                break;
                            }
                            doc = step.value;
                        }
                        catch (error) {
                            if (isKernelError(error)) {
                                throw error;
                            }
                            fail('corrupt-record', 'a document auth-state key list could not be read (an accessor threw)');
                        }
                        if (!judgeDoc(doc)) {
                            break;
                        }
                    }
                }
                finally {
                    if (!walkFinished) {
                        closeIterator(docIterator);
                    }
                }
            }
            finally {
                closeCursor();
            }
        }
        return { keys, acceptedTotal, truncated };
    }
}
exports.MongoKeyValueStore = MongoKeyValueStore;
const useMongoAuthState = (collection, options = {}) => {
    checkOptionsShape(options);
    return buildAuthState(new MongoKeyValueStore(collection, resolveBackendTimeoutMs(options)), options, true);
};
exports.useMongoAuthState = useMongoAuthState;
const REDIS_PREFIX_SHAPE = /^[^\s*?[\]\\\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]{1,64}$/;
/** HB-982 addendum 110: COUNT hint handed to each SCAN step of a redis list walk. */
const REDIS_SCAN_COUNT = 1000;
class RedisKeyValueStore {
    getCommand;
    setCommand;
    delCommand;
    keysCommand;
    scanCommand;
    // HB-1043 addendum 52: the raw scan + bound, so a SCAN
    // walk can spend one absolute deadline across its steps
    // instead of a fresh full bound per batch.
    scanRaw;
    backendTimeoutMs;
    keyPrefix;
    /** HB-1043 addendum 39: raw write settlements, drained like the SQL backend's (addendum 24). */
    writeTracker = { pending: new Set() };
    /**
     * HB-1043 addendum 39: wait for every write issued so
     * far to really settle (see MongoKeyValueStore).
     */
    async drainBackendWrites() {
        await drainBackendWrites(this.writeTracker);
    }
    constructor(client, keyPrefix = 'auth:', backendTimeoutMs = exports.DEFAULT_BACKEND_TIMEOUT_MS) {
        assertBackendTimeoutMs(backendTimeoutMs);
        // fix2242 (HB-1015 addendum 127): a lawful client
        // object carrying a definitive refusal field beside
        // its methods is the backend declaring itself failed
        // — it must not serve creds/signal reads or key
        // enumeration. Same verdict as an error-only client.
        if (isDefinitiveRefusalRecord(client)) {
            throw new errors_js_1.ConfigError('invalid-redis-client', 'useRedisAuthState RedisAuthClient carried a definitive refusal record');
        }
        // HB-1004 add. 39: read each method once, validate the
        // locals, and keep bound snapshots (see MongoKeyValueStore).
        // HB-1004 addendum 131: the method reads are guarded — a
        // throwing get getter escaped raw past this guard.
        let get;
        let set;
        let del;
        let keys;
        let scan;
        try {
            get = client && typeof client === 'object' && !Array.isArray(client) ? client.get : undefined;
            set = client && typeof client === 'object' && !Array.isArray(client) ? client.set : undefined;
            del = client && typeof client === 'object' && !Array.isArray(client) ? client.del : undefined;
            keys = client && typeof client === 'object' && !Array.isArray(client) ? client.keys : undefined;
            scan = client && typeof client === 'object' && !Array.isArray(client) ? client.scan : undefined;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-redis-client', 'useRedisAuthState RedisAuthClient methods could not be read');
        }
        if (typeof get !== 'function' || typeof set !== 'function' || typeof del !== 'function' || typeof keys !== 'function') {
            throw new errors_js_1.ConfigError('invalid-redis-client', 'useRedisAuthState needs a RedisAuthClient with get/set/del/keys methods');
        }
        // HB-982 addendum 110: scan is optional, but a present
        // non-function scan is a config mistake, not a request
        // for the KEYS fallback (the HB-975 addendum 27 rule).
        // HB-1004 addendum 388: presence is judged by
        // liveness, not typeof alone — scan's presence
        // SELECTS the enumeration strategy (SCAN replaces
        // KEYS), so a revoked callable that answers
        // 'function' yet throws on every call used to pass
        // construction and fail every list() forever while
        // the healthy keys path was never tried again. A
        // present-but-dead scan is the same config mistake.
        if (scan !== undefined && !isLiveFunction(scan)) {
            throw new errors_js_1.ConfigError('invalid-redis-client', 'useRedisAuthState needs RedisAuthClient.scan to be a function when present');
        }
        // fix2296 (HB-1015 addendum 133): a lawful client
        // function carrying a definitive refusal field
        // declared that command failed — it must not be bound
        // into the snapshot beside the judged client object
        // (fix2242). Same verdict as a non-function.
        for (const method of [get, set, del, keys, scan]) {
            if (method !== undefined && isDefinitiveRefusalRecord(method)) {
                throw new errors_js_1.ConfigError('invalid-redis-client', 'useRedisAuthState RedisAuthClient method carried a definitive refusal record');
            }
        }
        // HB-1018 addendum 40: a lone surrogate cannot ride in
        // the negated shape class without also refusing valid
        // pairs, so it is refused beside the shape test.
        if (typeof keyPrefix !== 'string' || !REDIS_PREFIX_SHAPE.test(keyPrefix) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(keyPrefix)) {
            throw new errors_js_1.ConfigError('invalid-redis-prefix', 'redis keyPrefix must be 1-64 characters without whitespace or glob characters', { keyPrefix: echoRejectedValue(keyPrefix) });
        }
        // HB-676 addenda 58/65: adopt the command results so a
        // then() returning a rejected promise cannot orphan.
        // HB-676 addendum 91: wrap the client's own throws
        // like the adapter boundary (see callBackend).
        this.getCommand = (key) => callBackend('get', () => get.call(client, key), backendTimeoutMs);
        this.setCommand = (key, value) => callBackend('set', () => set.call(client, key, value), backendTimeoutMs, this.writeTracker);
        this.delCommand = (key) => callBackend('del', () => del.call(client, key), backendTimeoutMs, this.writeTracker);
        this.keysCommand = (pattern) => callBackend('keys', () => keys.call(client, pattern), backendTimeoutMs);
        this.scanCommand =
            typeof scan === 'function' ? (cursor, pattern, count) => callBackend('scan', () => scan.call(client, cursor, pattern, count), backendTimeoutMs) : undefined;
        this.scanRaw = typeof scan === 'function' ? (cursor, pattern, count) => scan.call(client, cursor, pattern, count) : undefined;
        this.backendTimeoutMs = backendTimeoutMs;
        this.keyPrefix = keyPrefix;
    }
    // HB-1043 addendum 52: one SCAN step under the walk's
    // absolute deadline — the step spends only what remains.
    async scanStep(cursor, pattern, deadlineMs) {
        const scan = this.scanRaw;
        const answer = await callBackend('scan', () => scan(cursor, pattern, REDIS_SCAN_COUNT), walkStepTimeoutMs(deadlineMs, 'scan', this.backendTimeoutMs));
        // fix2129 (HB-1015 addendum 113): a definitive record
        // beside cursor '0'/keys [] read as a lawful empty
        // listing at both SCAN walks (list and listForTrim),
        // so clearAll/trim concluded an empty namespace over
        // a backend that had refused. Judged here, before
        // either caller reads cursor/keys. fix2192 (HB-1015
        // addendum 121): the array answer form judges the
        // same way — lawful cursor/keys beside a definitive
        // field on the answer array are still a refused scan.
        if (isDefinitiveRefusalRecord(answer)) {
            fail('corrupt-record', 'a redis scan answer carried a definitive refusal record');
        }
        return answer;
    }
    async get(key) {
        checkKey(key);
        const value = await this.getCommand(`${this.keyPrefix}${key}`);
        if (value === null || value === undefined) {
            return undefined;
        }
        // HB-1015: a non-string answer used to leak verbatim typed
        // as a stored string.
        return checkBackendValue(value, 'a stored redis value');
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        const ack = await this.setCommand(`${this.keyPrefix}${key}`, value);
        // HB-1015 addendum 7: a null SET reply is the
        // definitive no-write answer — set() used to resolve
        // while nothing was stored. A void/undefined ack
        // stays accepted, like the document backend.
        // HB-1015 addendum 28: only the known landed shapes
        // are accepted — 'OK' (the SET reply) or a void ack.
        // A false/0/error-string/record answer fell past
        // the null-only judgement and resolved as landed
        // while nothing was stored, the same silent
        // credential loss the document backend's ack gate
        // refuses.
        if (ack !== undefined && ack !== 'OK') {
            fail('write-failed', 'a redis auth-state write answered no usable acknowledgement');
        }
    }
    async delete(key) {
        checkKey(key);
        const ack = await this.delCommand(`${this.keyPrefix}${key}`);
        // HB-1015 addendum 8: DEL answers the count of keys
        // removed — a null or otherwise non-numeric answer
        // used to be discarded while the key stayed stored.
        // A count of 0 is the legitimate absent-key answer,
        // and a void/undefined ack stays accepted, like set().
        // HB-676 addendum 112: DEL answers the number of keys
        // removed — for this single-key delete, 0 or 1. A
        // fractional or over-range count (1.5, 2) is a
        // malformed answer, not a landed delete: the finite
        // non-negative check resolved both as landed. A void
        // answer stays accepted (fire-and-forget clients).
        if (ack !== undefined && ack !== 0 && ack !== 1) {
            fail('write-failed', 'a redis auth-state delete answered no usable acknowledgement');
        }
    }
    async list(prefix) {
        checkListPrefix(prefix);
        // HB-995: the prefix is a literal key prefix (the
        // AuthKeyValueStore contract), not a glob pattern. Escape
        // glob metacharacters before handing it to KEYS, and filter
        // the answer to the literal prefix as well, so a prefix
        // carrying `*`/`?`/`[...]` can never list another namespace.
        const escaped = prefix.replace(/[*?[\]\\]/g, '\\$&');
        const pattern = `${this.keyPrefix}${escaped}*`;
        // HB-982 addendum 110: walk SCAN when the client offers
        // it — KEYS materialises the whole keyspace match in
        // one blocking server-side pass, and this list runs
        // after every collection save. The walk takes the same
        // MATCH pattern and the same enumeration cap as the
        // KEYS path (snapshotBackendKeys), dedupes across
        // batches (a scan may repeat a key while the table
        // rehashes), and is bounded in batches so a cursor
        // that never returns to '0' refuses instead of
        // walking forever. Clients without scan keep KEYS.
        // HB-982 addendum 206 (fix1767) + addendum 214
        // (fix1832): both walks narrow to this store's own
        // prefix and dedupe DURING the walk — the
        // enumeration cap counts unique own keys, never
        // foreign keys a pattern-ignoring client returned
        // or copies of one key (a SCAN rehash repeat, a
        // KEYS answer with duplicates). Foreign and
        // duplicate entries step over under the separate
        // walk bound, the SQL/Mongo discipline; redis was
        // the outlier refusing the whole list.
        const ownPrefix = `${this.keyPrefix}${prefix}`;
        let ownEnumerated = 0;
        const acceptOwn = (entry) => {
            if (!entry.startsWith(ownPrefix)) {
                return false;
            }
            ownEnumerated += 1;
            if (ownEnumerated > MAX_BACKEND_KEY_ENUMERATION) {
                fail('corrupt-record', `a redis key list enumerates more than ${MAX_BACKEND_KEY_ENUMERATION} keys`);
            }
            return true;
        };
        const keys = this.scanCommand !== undefined
            ? await this.scanKeys(pattern, acceptOwn)
            : snapshotBackendKeysForEnumeration(await this.keysCommand(pattern), 'a redis key list', acceptOwn);
        // HB-1015: a non-string key in the answer used to throw a
        // raw TypeError out of the startsWith filter below.
        // HB-1015 addendum 3: narrow to this namespace first, then
        // cap-check with the redis prefix counted in the allowance
        // — a foreign over-cap key must not refuse the list, an
        // own one is a corrupt record.
        const own = keys.filter((entry) => entry.startsWith(this.keyPrefix) && entry.slice(this.keyPrefix.length).startsWith(prefix));
        return assertBackendKeyCaps(own, 'a redis key list', MAX_KEY_LENGTH + this.keyPrefix.length).map((entry) => entry.slice(this.keyPrefix.length));
    }
    /**
     * HB-725 addendum 9: the trim listing (see the SQL
     * backend) — the SCAN/KEYS walk under the trim
     * bound, counting accepted keys past the
     * enumeration cap instead of refusing at it. The
     * accept predicate and the returned keys speak the
     * adapter's key form (this store's prefix stripped).
     */
    async listForTrim(prefix, accept) {
        assertTrimAccept(accept, 'a redis key list');
        checkListPrefix(prefix);
        const escaped = prefix.replace(/[*?[\]\\]/g, '\\$&');
        const pattern = `${this.keyPrefix}${escaped}*`;
        const keys = [];
        const seen = new Set();
        let acceptedTotal = 0;
        let examined = 0;
        let truncated = false;
        const judge = (entry) => {
            examined += 1;
            if (examined > MAX_TRIM_WALK) {
                truncated = true;
                return false;
            }
            if (typeof entry !== 'string') {
                fail('corrupt-record', 'a redis key list must be an array of key strings');
            }
            const raw = entry;
            if (!raw.startsWith(this.keyPrefix)) {
                return true;
            }
            const stripped = raw.slice(this.keyPrefix.length);
            if (seen.has(stripped) || !stripped.startsWith(prefix) || !accept(stripped)) {
                return true;
            }
            seen.add(stripped);
            acceptedTotal += 1;
            if (keys.length < MAX_BACKEND_KEY_ENUMERATION) {
                keys.push(stripped);
            }
            else {
                truncated = true;
            }
            return true;
        };
        if (this.scanCommand !== undefined) {
            let batches = 0;
            let cursor = '0';
            // HB-1043 addendum 52: one absolute deadline for
            // the whole SCAN walk.
            const walkDeadlineMs = performance.now() + this.backendTimeoutMs;
            for (;;) {
                batches += 1;
                // HB-982 addendum 185: the batch bound matches
                // scanKeys (MAX_BACKEND_KEY_ENUMERATION) —
                // MAX_TRIM_WALK counts entries, and an empty-
                // batch cycling cursor never raised it, so
                // this walk burned a million round-trips
                // inside every collection save.
                if (batches > MAX_BACKEND_KEY_ENUMERATION) {
                    truncated = true;
                    break;
                }
                const answer = await this.scanStep(cursor, pattern, walkDeadlineMs);
                let nextCursorRaw;
                let batchRaw;
                try {
                    if (probeIsArray(answer) === true) {
                        nextCursorRaw = answer[0];
                        batchRaw = answer[1];
                    }
                    else if (isRecord(answer)) {
                        nextCursorRaw = answer['cursor'];
                        batchRaw = answer['keys'];
                    }
                }
                catch {
                    fail('corrupt-record', 'a redis scan answer could not be read (an accessor threw)');
                }
                // HB-982 addendum 223 (fix1979): a string cursor
                // is judged against the SCAN cursor domain (a
                // canonical unsigned decimal, at most the 20
                // digits of a uint64) like the number form —
                // a garbage or giant string used to ride
                // verbatim into the next SCAN call.
                const nextCursor = typeof nextCursorRaw === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(nextCursorRaw)
                    ? nextCursorRaw
                    : typeof nextCursorRaw === 'number' && Number.isSafeInteger(nextCursorRaw) && nextCursorRaw >= 0
                        ? String(nextCursorRaw)
                        : undefined;
                if (nextCursor === undefined || probeIsArray(batchRaw) !== true) {
                    fail('corrupt-record', 'a redis scan answer must carry a cursor and a key list');
                }
                // fix2192 (HB-1015 addendum 121): a definitive
                // field on the batch array itself refuses the
                // walk — its keys are not a listing beside a
                // declared failure (see scanStep).
                if (isDefinitiveRefusalRecord(batchRaw)) {
                    fail('corrupt-record', 'a redis scan batch carried a definitive refusal record');
                }
                const { iterator: batchIterator, next: batchIteratorNext } = acquireJudgedIterator(batchRaw, 'a redis key list');
                let walkFinished = false;
                let keepWalking = true;
                try {
                    for (;;) {
                        let step = { done: true, value: undefined };
                        let entry;
                        try {
                            step = batchIteratorNext();
                            if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                                fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                            }
                            judgeIteratorStep(step, 'a redis key list');
                            const stepDone = step.done;
                            if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                                fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                            }
                            if (stepDone === true) {
                                walkFinished = true;
                                break;
                            }
                            entry = step.value;
                        }
                        catch (error) {
                            if (isKernelError(error)) {
                                throw error;
                            }
                            fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                        }
                        if (!judge(entry)) {
                            keepWalking = false;
                            break;
                        }
                    }
                }
                finally {
                    if (!walkFinished) {
                        closeIterator(batchIterator);
                    }
                }
                if (!keepWalking) {
                    break;
                }
                // HB-982 addendum 185: a cursor that answers
                // itself makes no progress — stop the walk
                // (truncated) instead of cycling.
                if (nextCursor === cursor && cursor !== '0') {
                    truncated = true;
                    break;
                }
                cursor = nextCursor;
                if (cursor === '0') {
                    break;
                }
            }
        }
        else {
            const rawKeys = await this.keysCommand(pattern);
            if (probeIsArray(rawKeys) !== true) {
                fail('corrupt-record', 'a redis key list must be an array of key strings');
            }
            // fix2192 (HB-1015 addendum 121): a definitive field
            // on the KEYS array refuses the trim listing — the
            // list() KEYS arm takes the same verdict through
            // snapshotBackendKeysForEnumeration.
            if (isDefinitiveRefusalRecord(rawKeys)) {
                fail('corrupt-record', 'a redis key list carried a definitive refusal record');
            }
            const { iterator: keysIterator, next: keysIteratorNext } = acquireJudgedIterator(rawKeys, 'a redis key list');
            let walkFinished = false;
            try {
                for (;;) {
                    let step = { done: true, value: undefined };
                    let entry;
                    try {
                        step = keysIteratorNext();
                        if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                            fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                        }
                        judgeIteratorStep(step, 'a redis key list');
                        const stepDone = step.done;
                        if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                            fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                        }
                        if (stepDone === true) {
                            walkFinished = true;
                            break;
                        }
                        entry = step.value;
                    }
                    catch (error) {
                        if (isKernelError(error)) {
                            throw error;
                        }
                        fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                    }
                    if (!judge(entry)) {
                        break;
                    }
                }
            }
            finally {
                if (!walkFinished) {
                    closeIterator(keysIterator);
                }
            }
        }
        return { keys, acceptedTotal, truncated };
    }
    /** HB-982 addendum 110: the SCAN cursor walk behind list() — see there. */
    async scanKeys(pattern, accept) {
        const collected = [];
        const seen = new Set();
        let examined = 0;
        let batches = 0;
        let cursor = '0';
        // HB-1043 addendum 52: one absolute deadline for the
        // whole SCAN walk.
        const walkDeadlineMs = performance.now() + this.backendTimeoutMs;
        for (;;) {
            batches += 1;
            if (batches > MAX_BACKEND_KEY_ENUMERATION) {
                fail('corrupt-record', `a redis key list scan walks more than ${MAX_BACKEND_KEY_ENUMERATION} batches`);
            }
            const answer = await this.scanStep(cursor, pattern, walkDeadlineMs);
            let nextCursorRaw;
            let batchRaw;
            try {
                if (probeIsArray(answer) === true) {
                    nextCursorRaw = answer[0];
                    batchRaw = answer[1];
                }
                else if (isRecord(answer)) {
                    nextCursorRaw = answer['cursor'];
                    batchRaw = answer['keys'];
                }
            }
            catch {
                fail('corrupt-record', 'a redis scan answer could not be read (an accessor threw)');
            }
            // HB-982 addendum 223 (fix1979): a string cursor
            // is judged against the SCAN cursor domain (a
            // canonical unsigned decimal, at most the 20
            // digits of a uint64) like the number form —
            // a garbage or giant string used to ride
            // verbatim into the next SCAN call.
            const nextCursor = typeof nextCursorRaw === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(nextCursorRaw)
                ? nextCursorRaw
                : typeof nextCursorRaw === 'number' && Number.isSafeInteger(nextCursorRaw) && nextCursorRaw >= 0
                    ? String(nextCursorRaw)
                    : undefined;
            if (nextCursor === undefined || probeIsArray(batchRaw) !== true) {
                fail('corrupt-record', 'a redis scan answer must carry a cursor and a key list');
            }
            // fix2192 (HB-1015 addendum 121): a definitive field
            // on the batch array itself refuses the walk — its
            // keys are not a listing beside a declared failure
            // (see scanStep).
            if (isDefinitiveRefusalRecord(batchRaw)) {
                fail('corrupt-record', 'a redis scan batch carried a definitive refusal record');
            }
            // Walk the batch through its iterator under a
            // walk bound — a length claim is not the
            // bound (HB-1004 addendum 206). The bound
            // counts every entry stepped over; the
            // enumeration cap rides the accept predicate
            // over unique own keys (fix1767/fix1832).
            const { iterator: batchIterator, next: batchIteratorNext } = acquireJudgedIterator(batchRaw, 'a redis key list');
            let walkFinished = false;
            try {
                for (;;) {
                    let step = { done: true, value: undefined };
                    let entry;
                    try {
                        step = batchIteratorNext();
                        if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                            fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                        }
                        judgeIteratorStep(step, 'a redis key list');
                        // HB-676 addendum 112: a present non-boolean
                        // done is a malformed listing, not a
                        // finished one.
                        const stepDone = step.done;
                        if (stepDone !== undefined && typeof stepDone !== 'boolean') {
                            fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                        }
                        if (stepDone === true) {
                            walkFinished = true;
                            break;
                        }
                        entry = step.value;
                    }
                    catch (error) {
                        if (isKernelError(error)) {
                            throw error;
                        }
                        fail('corrupt-record', 'a redis key list could not be read (an accessor threw)');
                    }
                    examined += 1;
                    if (examined > MAX_TRIM_WALK) {
                        fail('corrupt-record', `a redis key list scan walks more than ${MAX_TRIM_WALK} entries`);
                    }
                    if (typeof entry !== 'string') {
                        fail('corrupt-record', 'a redis key list must be an array of key strings');
                    }
                    if (!seen.has(entry)) {
                        seen.add(entry);
                        if (accept(entry)) {
                            collected.push(entry);
                        }
                    }
                }
            }
            finally {
                if (!walkFinished) {
                    closeIterator(batchIterator);
                }
            }
            // HB-982 addendum 185: a cursor that answers
            // itself is a walk that makes no progress —
            // refuse it now instead of burning the whole
            // batch bound on round-trips.
            if (nextCursor === cursor && cursor !== '0') {
                fail('corrupt-record', 'a redis key list scan cursor does not advance');
            }
            cursor = nextCursor;
            if (cursor === '0') {
                return collected;
            }
        }
    }
}
exports.RedisKeyValueStore = RedisKeyValueStore;
const useRedisAuthState = (client, options = {}) => {
    // HB-808: options.keyPrefix is dereferenced here, before
    // buildAuthState's own guard can run.
    checkOptionsShape(options, ['keyPrefix']);
    // HB-1004 addendum 125: a throwing keyPrefix getter is the
    // invalid-redis-prefix verdict, never a raw escape.
    let keyPrefix;
    try {
        keyPrefix = options.keyPrefix;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-redis-prefix', 'redis keyPrefix could not be read');
    }
    // HB-975 addendum 27: only an absent prefix defaults.
    return buildAuthState(new RedisKeyValueStore(client, keyPrefix === undefined ? 'auth:' : keyPrefix, resolveBackendTimeoutMs(options)), options, true, ['keyPrefix']);
};
exports.useRedisAuthState = useRedisAuthState;
const OBJECT_PREFIX_SHAPE = /^[^\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]{1,64}$/;
/**
 * HB-1089: AuthKeyValueStore over object storage. The
 * consistency contract is the object store's own: a
 * single-object put is the atomic unit (S3/R2 answer
 * read-after-write for it), there is no multi-key
 * transaction, and there is no cross-process lock — the
 * adapter's per-process queues serialise one process's
 * writes, and a second process writing the same
 * namespace needs an external lock the host owns. That
 * residue is recorded in spec/catalog-fragments/
 * p2-auth-proto.md beside the allocation.
 */
class ObjectStorageKeyValueStore {
    getCommand;
    putCommand;
    deleteCommand;
    listCommand;
    keyPrefix;
    /** HB-1043 addendum 39 shape: raw write settlements, drained like the other backends'. */
    writeTracker = { pending: new Set() };
    constructor(client, keyPrefix = 'auth:', backendTimeoutMs = exports.DEFAULT_BACKEND_TIMEOUT_MS) {
        assertBackendTimeoutMs(backendTimeoutMs);
        // fix2243 (HB-1089 addendum 2): a lawful client object
        // carrying a definitive refusal field beside its
        // methods is the backend declaring itself failed — it
        // must not serve creds/signal reads or key
        // enumeration. Same verdict as an error-only client.
        if (isDefinitiveRefusalRecord(client)) {
            throw new errors_js_1.ConfigError('invalid-object-storage-client', 'useObjectStorageAuthState ObjectStorageClient carried a definitive refusal record');
        }
        // HB-1004 add. 39/131 shape: read each method once,
        // under a guard, validate the locals, keep bound
        // snapshots through the backend funnel.
        let getObject;
        let putObject;
        let deleteObject;
        let listObjects;
        try {
            const readable = client && typeof client === 'object' && !Array.isArray(client);
            getObject = readable ? client.getObject : undefined;
            putObject = readable ? client.putObject : undefined;
            deleteObject = readable ? client.deleteObject : undefined;
            listObjects = readable ? client.listObjects : undefined;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-object-storage-client', 'useObjectStorageAuthState ObjectStorageClient methods could not be read');
        }
        if (typeof getObject !== 'function' || typeof putObject !== 'function' || typeof deleteObject !== 'function' || typeof listObjects !== 'function') {
            throw new errors_js_1.ConfigError('invalid-object-storage-client', 'useObjectStorageAuthState needs an ObjectStorageClient with getObject/putObject/deleteObject/listObjects methods');
        }
        // fix2297 (HB-1089 addendum 3): a lawful client
        // function carrying a definitive refusal field
        // declared that operation failed — it must not be
        // bound into the snapshot beside the judged client
        // object (fix2243). Same verdict as a non-function.
        for (const method of [getObject, putObject, deleteObject, listObjects]) {
            if (isDefinitiveRefusalRecord(method)) {
                throw new errors_js_1.ConfigError('invalid-object-storage-client', 'useObjectStorageAuthState ObjectStorageClient method carried a definitive refusal record');
            }
        }
        if (typeof keyPrefix !== 'string' || !OBJECT_PREFIX_SHAPE.test(keyPrefix) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(keyPrefix)) {
            throw new errors_js_1.ConfigError('invalid-object-storage-prefix', 'object-storage keyPrefix must be 1-64 characters without whitespace or control characters', { keyPrefix: echoRejectedValue(keyPrefix) });
        }
        this.getCommand = (key) => callBackend('getObject', () => getObject.call(client, key), backendTimeoutMs);
        this.putCommand = (key, value) => callBackend('putObject', () => putObject.call(client, key, value), backendTimeoutMs, this.writeTracker);
        this.deleteCommand = (key) => callBackend('deleteObject', () => deleteObject.call(client, key), backendTimeoutMs, this.writeTracker);
        this.listCommand = (prefix) => callBackend('listObjects', () => listObjects.call(client, prefix), backendTimeoutMs);
        this.keyPrefix = keyPrefix;
    }
    async get(key) {
        checkKey(key);
        const value = await this.getCommand(`${this.keyPrefix}${key}`);
        // HB-1015 addendum 71 (fix1912): only undefined is
        // absent on this port — a null answer is a malformed
        // reply, not a missing record, and reading it as
        // absent started fresh pairing over a healthy
        // account. Null falls into checkBackendValue below
        // and refuses as a corrupt record, like false.
        if (value === undefined) {
            return undefined;
        }
        // HB-1015 shape: a non-string answer never leaks
        // verbatim typed as a stored string.
        return checkBackendValue(value, 'a stored object-storage value');
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        const ack = await this.putCommand(`${this.keyPrefix}${key}`, value);
        // HB-1015 addendum 28 shape: only a void ack (or an
        // ETag string, the S3/R2 put answer) reads as
        // landed; anything else resolved as stored while
        // nothing was written.
        // fix1312: an empty or whitespace-bearing string is
        // not an ETag — a put that wrote nothing but
        // answered '' resolved as stored, losing the
        // credentials silently.
        // fix2060 (HB-982 addendum 238): the ETag length cap
        // judges before the whitespace scan — a megabyte ack
        // was accepted as landed and scanned whole per set.
        if (ack !== undefined && (typeof ack !== 'string' || ack.length === 0 || ack.length > 1024 || /[\s\u0000-\u001f\u007f-\u009f]/.test(ack))) {
            fail('write-failed', 'an object-storage auth-state write answered no usable acknowledgement');
        }
    }
    async delete(key) {
        checkKey(key);
        const ack = await this.deleteCommand(`${this.keyPrefix}${key}`);
        // fix1312: a false ack is the backend stating it did
        // not delete — only a void ack or an explicit true
        // reads as landed (the Redis/Mongo verdict class).
        if (ack !== undefined && ack !== true) {
            fail('write-failed', 'an object-storage auth-state delete answered no usable acknowledgement');
        }
    }
    // fix1313: expose the write drain like the SQL/Mongo/
    // Redis backends — without the slot the adapter cannot
    // hold its serialisation chain for a put that lost the
    // backend-timeout race, so the late put landed after
    // clearAll and resurrected cleared credentials.
    async drainBackendWrites() {
        await drainBackendWrites(this.writeTracker);
    }
    async list(prefix) {
        checkListPrefix(prefix);
        // fix2192 (HB-1015 addendum 121): a definitive field
        // on the listObjects answer array refuses the list
        // through snapshotBackendKeysForEnumeration.
        const keys = snapshotBackendKeysForEnumeration(await this.listCommand(`${this.keyPrefix}${prefix}`), 'an object-storage key list', (entry) => entry.startsWith(this.keyPrefix) && entry.slice(this.keyPrefix.length).startsWith(prefix));
        return assertBackendKeyCaps(keys, 'an object-storage key list', MAX_KEY_LENGTH + this.keyPrefix.length).map((entry) => entry.slice(this.keyPrefix.length));
    }
    /** HB-725 addendum 9 shape: the trim listing over the object walk, prefix stripped. */
    async listForTrim(prefix, accept) {
        assertTrimAccept(accept, 'an object-storage key list');
        checkListPrefix(prefix);
        // fix2192 (HB-1015 addendum 121): a definitive field
        // on the listObjects answer array refuses the trim
        // listing through snapshotBackendKeysBounded.
        const bounded = snapshotBackendKeysBounded(await this.listCommand(`${this.keyPrefix}${prefix}`), 'an object-storage key list', (entry) => entry.startsWith(this.keyPrefix) &&
            entry.slice(this.keyPrefix.length).startsWith(prefix) &&
            accept(entry.slice(this.keyPrefix.length)));
        return {
            keys: bounded.keys.map((entry) => entry.slice(this.keyPrefix.length)),
            acceptedTotal: bounded.acceptedTotal,
            truncated: bounded.truncated
        };
    }
}
exports.ObjectStorageKeyValueStore = ObjectStorageKeyValueStore;
/**
 * HB-1089: the in-tree reference object client — a Map
 * with object semantics (put/get/delete by full key,
 * prefix listing), proving the ObjectStorageClient
 * contract offline the way MemoryAuthKeyValueStore
 * proves AuthKeyValueStore. Hosts inject a real
 * S3/R2 client for production.
 */
class InMemoryObjectStorageClient {
    objects = new Map();
    // fix1332 (HB-982 addendum 169): the reference object
    // client carries the same ceiling and key/value domain
    // MemoryAuthKeyValueStore took in addendum 159 — without
    // them direct use of this public client grew without
    // bound and every list copied the whole key set. Object
    // keys are full keys (adapter prefix included), so the
    // length cap admits the prefix beside the store key cap.
    checkObjectKey(key) {
        if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH + 64 || KEY_FORBIDDEN_CHARS.test(key)) {
            fail('invalid-key', 'an object key must be a non-empty string without whitespace or control characters, within the length cap', {
                length: typeof key === 'string' ? key.length : -1
            });
        }
    }
    async getObject(key) {
        this.checkObjectKey(key);
        return this.objects.get(key);
    }
    async putObject(key, value) {
        this.checkObjectKey(key);
        checkValue(value);
        if (!this.objects.has(key) && this.objects.size >= MAX_BACKEND_KEY_ENUMERATION) {
            fail('corrupt-record', `the in-memory object client holds at most ${MAX_BACKEND_KEY_ENUMERATION} entries`, {
                entries: this.objects.size
            });
        }
        this.objects.set(key, value);
    }
    async deleteObject(key) {
        this.checkObjectKey(key);
        this.objects.delete(key);
    }
    async listObjects(prefix) {
        if (typeof prefix !== 'string' || prefix.length > MAX_KEY_LENGTH + 64 || KEY_FORBIDDEN_CHARS.test(prefix)) {
            fail('invalid-key', 'an object list prefix must be a string without whitespace or control characters, within the length cap', {
                length: typeof prefix === 'string' ? prefix.length : -1
            });
        }
        const keys = [];
        for (const key of this.objects.keys()) {
            if (key.startsWith(prefix)) {
                keys.push(key);
            }
        }
        return keys;
    }
}
exports.InMemoryObjectStorageClient = InMemoryObjectStorageClient;
const useObjectStorageAuthState = (client, options = {}) => {
    checkOptionsShape(options, ['keyPrefix']);
    let keyPrefix;
    try {
        keyPrefix = options.keyPrefix;
    }
    catch {
        throw new errors_js_1.ConfigError('invalid-object-storage-prefix', 'object-storage keyPrefix could not be read');
    }
    return buildAuthState(new ObjectStorageKeyValueStore(client, keyPrefix === undefined ? 'auth:' : keyPrefix, resolveBackendTimeoutMs(options)), options, true, ['keyPrefix']);
};
exports.useObjectStorageAuthState = useObjectStorageAuthState;
//# sourceMappingURL=auth-state.js.map