"use strict";
// Status store (D-1709-B) — LOCAL surface.
//
// Recorded donor surface: extractStatusEntry / makeStatusStore /
// saveStatus / getStatuses / fetchStatuses — a store for broadcast
// status (status@broadcast) posts: a stored message in the broadcast
// chat extracts to a status entry; entries are saved into a bounded
// store, listed per author, and a fetch pulls a batch of stored
// messages through the extractor into the store. No wire shape is
// involved; this is the local bookkeeping the donor names.
Object.defineProperty(exports, "__esModule", { value: true });
exports.makeStatusStore = exports.MAX_STATUS_FETCH_RESULT_BYTES = exports.MAX_STATUS_FETCH_BATCH = exports.MAX_STATUS_ENTRIES_CEILING = exports.MAX_STATUS_ENTRIES = exports.extractStatusEntry = exports.STATUS_BROADCAST_JID = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
exports.STATUS_BROADCAST_JID = 'status@broadcast';
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
// HB-1004 addendum 272: shape probes and error classification
// on host-supplied values must survive a revoked Proxy —
// `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once
// revoked, breaking extractStatusEntry's total contract and
// replacing structured verdicts with raw throws.
const probeIsArray = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return undefined;
    }
};
// fix2194 (HB-818 addendum 2): a definitive record —
// { acknowledged: false } or a non-empty error field — beside
// lawful status material is a refusal verdict, never a post
// to extract or a batch to save from. The predicate mirrors
// the auth-state material judgement: empty error spellings
// (undefined/null/''/false/0/[]) stay lawful, and a throwing
// definitive-field getter reads as the refusal (fail-closed).
const isDefinitiveRefusalRecord = (value) => {
    // fix2414 (HB-818 addendum 6): a lawful callable — the
    // batch's iterator method or next function — beside a
    // definitive field is the same refusal, so functions
    // judge here too.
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
// fix2357 (HB-818 addendum 4): the errors spelling joins
// the batch judgement, under this file's fail-closed
// domain — a throwing definitive-field getter reads as
// the refusal, like the error field above.
const hasDefinitiveRefusalFields = (value) => {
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
const isByteArrayValue = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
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
/** HB-982 addendum 44: longest status id/author accepted — 100.000-char identifiers were stored and extracted verbatim, and ride in every store key. */
const MAX_STATUS_IDENTIFIER_LENGTH = 256;
/** The id/author domain every status surface shares: a non-empty string within the length cap, no whitespace, control or lone-surrogate characters. */
const isStatusIdentifier = (value) => typeof value === 'string' &&
    value.length <= MAX_STATUS_IDENTIFIER_LENGTH &&
    value.trim().length > 0 &&
    !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);
// HB-1004 addendum 46: a cycle-safe deep copy of plain content
// data (the same discipline the message store applies to its
// records). The store must never alias the caller's entry or
// content object: mutating either after the save used to rewrite
// the stored entry under its original key, so the author in the
// map key and the author in the entry diverged and a re-save
// duplicated the post instead of replacing it.
// HB-982 addendum 12: the recursive copy carries a depth cap. A
// 100.000-level nested content object recursed into a raw
// RangeError with no structured code; genuine status content nests
// a handful of levels.
const MAX_CONTENT_DEPTH = 64;
/** HB-982 addendum 31: total node/byte budgets for one content copy — depth alone let a 200.000-entry array store and re-copy whole. */
const MAX_CONTENT_NODES = 10_000;
const MAX_CONTENT_BYTES = 1024 * 1024;
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
const copyContentValue = (value, seen = new Map(), depth = 0, budget = { nodes: 0, bytes: 0 }) => {
    if (depth > MAX_CONTENT_DEPTH) {
        fail('status-invalid-entry', 'status content nests deeper than the copy depth cap');
    }
    budget.nodes += 1;
    if (budget.nodes > MAX_CONTENT_NODES) {
        fail('status-invalid-entry', 'status content holds more nodes than the copy breadth cap');
    }
    // fix2413 (HB-818 addendum 5): every content node
    // judges, not only the top record (fix2194/fix2298) —
    // a nested record, array or byte field beside a
    // definitive field is a refused post, never content
    // to copy the refusal into the store. The direct save
    // surfaces service/invalid-request; extraction reads
    // the copy refusal as no entry, the same paths the
    // top-record judgement already took.
    if (typeof value === 'object' && value !== null && hasDefinitiveRefusalFields(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'status content carried a definitive refusal record', {});
    }
    if (isByteArrayValue(value)) {
        // HB-1004 addendum 146: measure intrinsically — a
        // Proxy-wrapped view throws on the byteLength accessor
        // and a shadowed length lies to the byte budget.
        let byteLength = -1;
        try {
            byteLength = typedArrayByteLengthGetter === undefined ? value.byteLength : typedArrayByteLengthGetter.call(value);
        }
        catch {
            fail('status-invalid-entry', 'status content carries an unmeasurable byte field');
        }
        budget.bytes += byteLength;
        if (budget.bytes > MAX_CONTENT_BYTES) {
            fail('status-invalid-entry', 'status content holds more bytes than the copy breadth cap');
        }
        try {
            return new Uint8Array(value);
        }
        catch {
            return fail('status-invalid-entry', 'status content byte field could not be copied');
        }
    }
    if (typeof value === 'string') {
        budget.bytes += value.length;
        if (budget.bytes > MAX_CONTENT_BYTES) {
            fail('status-invalid-entry', 'status content holds more bytes than the copy breadth cap');
        }
        // HB-1018 addendum 69: a lone surrogate anywhere in
        // the content (a text field, a caption) is not
        // storable text — it copied verbatim into the entry
        // and surfaced on every later read.
        if ((0, safe_render_js_1.hasLoneSurrogate)(value)) {
            fail('status-invalid-entry', 'status content must be well-formed text');
        }
        return value;
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'undefined') {
        return value;
    }
    // HB-982 addendum 135: a non-plain value is refused, not
    // copied by alias or flattened. A function rode verbatim
    // into the stored entry (the store aliased the host's
    // callable across its boundary), and a Date/Map/Set or
    // class instance enumerated into an empty record — data
    // lost in silence on save and read alike. Content is
    // plain data: strings, numbers, booleans, null, arrays,
    // byte fields and plain records only.
    if (typeof value !== 'object') {
        fail('status-invalid-entry', 'status content must be plain data');
    }
    const existing = seen.get(value);
    if (existing !== undefined) {
        return existing;
    }
    if (probeIsArray(value) === true) {
        // HB-1004 addendum 153: the length read is guarded
        // like the element walk below — a throwing length
        // getter on a Proxy array escaped raw.
        let arrayLength = -1;
        try {
            arrayLength = value.length;
        }
        catch {
            fail('status-invalid-entry', 'status content could not be read (an accessor threw)');
        }
        // HB-676 addendum 126: the pinned length is judged
        // as a count before the walk, and the walk is
        // reconciled against it after. A non-number length
        // slipped the bare `>` comparison, and an iterator
        // yielding fewer entries than the length promised
        // stored a silently shortened copy whose unjudged
        // tail never met the content verdicts at all.
        if (!Number.isSafeInteger(arrayLength) || arrayLength < 0 || arrayLength > MAX_CONTENT_NODES) {
            fail('status-invalid-entry', 'status content holds more nodes than the copy breadth cap');
        }
        const copy = [];
        seen.set(value, copy);
        let examined = 0;
        try {
            for (const entry of value) {
                examined += 1;
                copy.push(copyContentValue(entry, seen, depth + 1, budget));
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            fail('status-invalid-entry', 'status content could not be read (an accessor threw)');
        }
        if (examined !== arrayLength) {
            fail('status-invalid-entry', 'status content could not be read (an accessor threw)');
        }
        return copy;
    }
    // HB-982 addendum 135: only a plain record is copied as
    // a record (see the non-plain refusal above). A Proxy
    // over a plain record answers the plain prototype
    // through its trap and copies under the guarded
    // enumeration below; a revoked one cannot answer and
    // takes the same refusal.
    let prototype;
    try {
        prototype = Object.getPrototypeOf(value);
    }
    catch {
        return fail('status-invalid-entry', 'status content must be plain data');
    }
    if (prototype !== Object.prototype && prototype !== null) {
        fail('status-invalid-entry', 'status content must be plain data');
    }
    const copy = {};
    seen.set(value, copy);
    // HB-1004 addendum 153: the key enumeration is guarded
    // like the per-key reads below — a throwing ownKeys
    // trap escaped raw out of Object.keys.
    let contentKeys;
    try {
        contentKeys = Object.keys(value);
    }
    catch {
        return fail('status-invalid-entry', 'status content could not be read (an accessor threw)');
    }
    for (const key of contentKeys) {
        budget.bytes += key.length;
        if (budget.bytes > MAX_CONTENT_BYTES) {
            fail('status-invalid-entry', 'status content holds more bytes than the copy breadth cap');
        }
        // HB-1018 addendum 69: a lone-surrogate content key
        // is refused like a lone-surrogate value.
        if ((0, safe_render_js_1.hasLoneSurrogate)(key)) {
            fail('status-invalid-entry', 'status content must be well-formed text');
        }
        let entry;
        try {
            entry = value[key];
        }
        catch {
            fail('status-invalid-entry', 'status content could not be read (an accessor threw)');
        }
        // HB-507 addendum 2: defineProperty, not assignment —
        // an own '__proto__' key assigned with copy[key] =
        // set the copy's prototype instead of landing as an
        // own property, silently dropping the key.
        Object.defineProperty(copy, key, {
            value: copyContentValue(entry, seen, depth + 1, budget),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return copy;
};
// HB-855 addendum 2: the non-empty judgement runs over
// the COPY, never over a separate enumeration of the
// host's object. Judging Object.keys first and copying
// second let a Proxy whose ownKeys answered ['text'] to
// the judgement and [] to the copy store an entry whose
// content is {} — the corrupt shape HB-855 exists to
// refuse, reached through enumeration divergence. One
// enumeration (the copy's) now decides: a copy with no
// keys is not a content object. A copy refusal also reads
// as "not a content object" here; the direct-entry path
// below keeps the refusal's own verdict.
const copyStatusContent = (content) => {
    if (typeof content !== 'object' || content === null || probeIsArray(content) !== false) {
        return undefined;
    }
    let copied;
    try {
        copied = copyContentValue(content);
    }
    catch {
        return undefined;
    }
    if (typeof copied !== 'object' || copied === null || Object.keys(copied).length === 0 || !hasDefinedContentValue(copied)) {
        return undefined;
    }
    return copied;
};
/** HB-974 addenda 7 + 23: epoch-millisecond ceiling (year 2100) for a status timestamp. */
const MAX_STATUS_TIMESTAMP_MS = 4_102_444_800_000;
const sanitizeStatusTimestamp = (timestamp) => typeof timestamp === 'number' &&
    Number.isSafeInteger(timestamp) &&
    timestamp >= 0 &&
    timestamp <= MAX_STATUS_TIMESTAMP_MS
    ? timestamp
    : 0;
/**
 * HB-849 addendum 15: one author, several spellings — the store
 * kept the author verbatim, so a device-spelled author
 * ('628111:5@...') missed the canonical lookup and the same post
 * saved under two spellings duplicated. A user address with a
 * digit userpart canonicalises (leading zeros and a device suffix
 * drop, a bare digit author keys as its phone-number address);
 * anything else keeps its spelling, so an author outside the user
 * domains still stores and matches verbatim.
 */
const canonicalStatusAuthor = (value) => {
    // HB-974 addendum 63: a status author is a user — a
    // group/newsletter/bare-domain author used to store
    // verbatim as a status author. Anything outside the
    // canonical user domain names no author.
    if (/^\d+$/.test(value)) {
        const user = value.replace(/^0+(?=\d)/, '');
        return /^(?:0|[1-9][0-9]{0,31})$/.test(user) ? `${user}@s.whatsapp.net` : undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return undefined;
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return undefined;
    }
    if (!/^\d+$/.test(parsed.user)) {
        return undefined;
    }
    const user = parsed.user.replace(/^0+(?=\d)/, '');
    // HB-795 addendum 103 (fix1480): the hosted spellings
    // are one class with their plain twins, but keeping
    // the server verbatim split one author's entries —
    // a post saved hosted was invisible to the plain
    // lookup, the same post in both spellings stored
    // twice, and at maxEntries=1 the hosted re-save
    // evicted the plain entry of the same live post.
    // The canonical author folds hosted into its plain
    // class, like canonicalTcUserAddressOf (fix1371).
    return /^(?:0|[1-9][0-9]{0,31})$/.test(user) ? `${user}@${(0, identity_js_1.foldedUserServer)(parsed.server)}` : undefined;
};
/** HB-974 addendum 63: a content copy whose every value is undefined states no content — non-empty is judged by defined values, not key count. */
const hasDefinedContentValue = (copied) => Object.values(copied).some((entry) => entry !== undefined);
/**
 * Extract a status entry from a stored message (D-1709-B): only a
 * message committed in the broadcast status chat is a status post;
 * anything else extracts to undefined.
 */
const extractStatusEntry = (message) => {
    if (!message || typeof message !== 'object' || probeIsArray(message) !== false) {
        return undefined;
    }
    // fix2194 (HB-818 addendum 2): a lawful post beside a
    // definitive field on its own record is not a status
    // post — its owner declared it failed.
    if (isDefinitiveRefusalRecord(message)) {
        return undefined;
    }
    // HB-1004 addendum 46: snapshot every field exactly once and
    // validate + return the locals. Re-reading id/from/content/
    // timestamp after their guards let a changing getter extract
    // an entry with an empty id, a different author than the one
    // validated, undefined content, or a NaN timestamp.
    // HB-1004 addendum 153 + HB-818 addendum 1: the snapshot
    // reads are guarded and the extractor is total — a
    // throwing field getter reads as "not a status post",
    // never a raw escape past this function's contract.
    let chatId;
    try {
        chatId = message.chatId;
    }
    catch {
        return undefined;
    }
    if (chatId !== exports.STATUS_BROADCAST_JID) {
        return undefined;
    }
    let id;
    let from;
    try {
        id = message.id;
        from = message.from;
    }
    catch {
        return undefined;
    }
    // HB-1018 addendum 4: whitespace-only id/author is not a post.
    // HB-1018 addendum 29: C0/DEL control bytes are not \s, yet
    // an id/author carrying one names no post either.
    // HB-982 addendum 44: an overlong id/author names no post
    // either.
    if (!isStatusIdentifier(id) || !isStatusIdentifier(from)) {
        return undefined;
    }
    // HB-855 add. 1: the content was forwarded verbatim, so a
    // stored message whose content slot is undefined (or any
    // other non-object) extracted to an entry violating the
    // StatusEntry interface and was stored as-is. A message
    // without an actual content object is not a usable status
    // post — the same judgement the direct-entry guard in
    // saveStatus makes.
    let content;
    let timestamp;
    try {
        content = message.content;
        timestamp = message.timestamp;
    }
    catch {
        return undefined;
    }
    // fix2194 (HB-818 addendum 2): the content judges like
    // the record — lawful content beside a definitive field
    // on the content object extracts to no post.
    if (isDefinitiveRefusalRecord(content)) {
        return undefined;
    }
    // HB-818 addendum 1: a content copy refusal (nesting or
    // node budget past the caps, a lone surrogate) is this
    // message's "not a usable status post" verdict, not a
    // throw — the extractor's total contract is what lets
    // fetchStatuses skip one bad post and keep the batch.
    // HB-855 addendum 2: the judgement and the copy share
    // one enumeration (see copyStatusContent).
    const copiedContent = copyStatusContent(content);
    if (copiedContent === undefined) {
        return undefined;
    }
    const author = canonicalStatusAuthor(from);
    if (author === undefined) {
        return undefined;
    }
    return {
        id,
        author,
        // HB-974 addenda 7 + 23: the timestamp takes the
        // epoch domain — a negative, fractional or
        // astronomical value used to be stored verbatim
        // while a non-number was sanitised to 0. Out-of-domain
        // numbers take the same 0.
        timestamp: sanitizeStatusTimestamp(timestamp),
        // HB-1004 addendum 46: copy, never alias the message's
        // content object (see copyContentValue).
        content: copiedContent
    };
};
exports.extractStatusEntry = extractStatusEntry;
/** Default entry bound for the status store (invariant A: every collection is bounded). */
exports.MAX_STATUS_ENTRIES = 1000;
/** HB-975 addendum 50: written ceiling on a configured entry bound — a positive safe integer alone accepted 1e12, a practically unbounded status collection. */
exports.MAX_STATUS_ENTRIES_CEILING = 100_000;
/** Largest batch fetchStatuses pulls from its iterable in one call (HB-982 addendum 12). */
exports.MAX_STATUS_FETCH_BATCH = 10_000;
const MAX_FETCH_BATCH = exports.MAX_STATUS_FETCH_BATCH;
/** HB-982 addendum 58: raw entries fetchStatuses examines per call — the batch cap counts extracted, deduplicated entries, so non-status/duplicate entries ahead of a valid one no longer spend it; this separate budget keeps the pull bounded. */
const MAX_FETCH_EXAMINED = 100_000;
/** HB-982 addendum 102: byte budget for the copies one fetchStatuses call retains in its result — the entry caps alone let a 10.000-entry batch of 1 MiB contents retain gigabytes of result copies for a far smaller store. */
exports.MAX_STATUS_FETCH_RESULT_BYTES = 16 * 1024 * 1024;
/**
 * Retained-size estimate of one copied content value, for the
 * fetch result budget: string and key lengths plus intrinsic byte
 * lengths, with a per-node allowance. Cycle-safe and depth-capped
 * like the copy it measures; a value the copy accepted measures
 * within its own budgets.
 */
const measureContentBytes = (value) => {
    let total = 0;
    let nodes = 0;
    const seen = new Set();
    const walk = (current, depth) => {
        if (depth > MAX_CONTENT_DEPTH || nodes > MAX_CONTENT_NODES) {
            return;
        }
        nodes += 1;
        total += 16;
        if (typeof current === 'string') {
            total += current.length;
            return;
        }
        if (isByteArrayValue(current)) {
            try {
                total += typedArrayByteLengthGetter === undefined ? current.byteLength : typedArrayByteLengthGetter.call(current);
            }
            catch {
                // An unmeasurable field already failed the copy; count nothing for it.
            }
            return;
        }
        if (current === null || typeof current !== 'object' || seen.has(current)) {
            return;
        }
        seen.add(current);
        // HB-1004 addendum 272: the walk reads are guarded —
        // measurement runs over copies, but an unprobeable
        // node must still measure as its counted node cost,
        // never throw raw out of a listing.
        try {
            if (probeIsArray(current) === true) {
                for (const entry of current) {
                    walk(entry, depth + 1);
                }
                return;
            }
            for (const key of Object.keys(current)) {
                total += key.length;
                walk(current[key], depth + 1);
            }
        }
        catch {
            // Counted at its node cost above.
        }
    };
    walk(value, 0);
    return total;
};
/** Create a bounded status store (D-1709-B): the oldest entries are evicted past the bound. */
const makeStatusStore = (options) => {
    // HB-1004 add. 12: read maxEntries exactly once. The ternary
    // used to read it up to four times (present-check, integer
    // check, sign check, assignment), so a getter returning a
    // valid cap during validation and NaN at assignment stored a
    // NaN cap — `size > NaN` is always false and eviction never
    // ran, leaving the store unbounded (invariant A).
    // HB-975 addendum 21: a present-but-invalid cap (or a
    // non-record options value) is a host config mistake — it
    // used to fall back to the default bound silently, so the
    // store the host believed was capped at 2 held 1000. Only an
    // absent option defaults.
    if (options !== undefined && (typeof options !== 'object' || options === null || probeIsArray(options) !== false)) {
        throw new errors_js_1.KernelError('runtime/status-invalid-options', 'makeStatusStore options must be an object when supplied', {
            received: options === null ? 'null' : typeof options
        });
    }
    // HB-729 addendum 19: an unknown option key is a typo
    // that silently dropped the bound it named — a
    // `maxEntrie: 2` cap fell back to the default 1000
    // while the host believed the store was capped at 2.
    if (options !== undefined) {
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.KernelError('runtime/status-invalid-options', 'makeStatusStore options could not be read', {});
        }
        for (const optionKey of optionKeys) {
            if (optionKey !== 'maxEntries') {
                throw new errors_js_1.KernelError('runtime/status-invalid-options', `makeStatusStore options carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(optionKey, 512)}"`, {
                    key: (0, safe_render_js_1.sliceWellFormed)(optionKey, 512)
                });
            }
        }
    }
    // HB-1004 addendum 131: a throwing maxEntries getter is the
    // structured invalid-options verdict, never a raw escape.
    let maxEntriesOption;
    try {
        maxEntriesOption = options?.maxEntries;
    }
    catch {
        throw new errors_js_1.KernelError('runtime/status-invalid-options', 'makeStatusStore options could not be read', {});
    }
    if (maxEntriesOption !== undefined &&
        (!Number.isSafeInteger(maxEntriesOption) || maxEntriesOption <= 0 || maxEntriesOption > exports.MAX_STATUS_ENTRIES_CEILING)) {
        throw new errors_js_1.KernelError('runtime/status-invalid-options', `makeStatusStore maxEntries must be a positive safe integer up to ${exports.MAX_STATUS_ENTRIES_CEILING} when supplied`, {
            maxEntries: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(maxEntriesOption), 512)
        });
    }
    const maxEntries = maxEntriesOption === undefined ? exports.MAX_STATUS_ENTRIES : maxEntriesOption;
    const entries = new Map();
    // HB-1018 addendum 44: a separator-joined key collides when a
    // component carries the separator — the tuple is encoded
    // structurally so author/id pairs never alias.
    const keyOf = (entry) => JSON.stringify([entry.author, entry.id]);
    const saveStatus = (input) => {
        // HB-818: the discriminator only runs on an object input —
        // the `in` checks used to throw a raw TypeError on
        // null/undefined/primitive input; those now fall through
        // to the extractor, which reads them as "not a status
        // post" (undefined), exactly like extractStatusEntry.
        // HB-1004 addendum 153: the discriminator's `in`
        // probes are guarded — a throwing has trap escaped
        // raw instead of the invalid-entry verdict the
        // direct-entry reads below already give.
        let isDirectEntry = false;
        try {
            isDirectEntry = input !== null && typeof input === 'object' && probeIsArray(input) === false && 'content' in input && 'author' in input;
        }
        catch {
            fail('status-invalid-entry', 'a status entry could not be read (an accessor threw)');
        }
        let entry;
        if (isDirectEntry) {
            // HB-1004 addendum 46: snapshot id/author/timestamp/
            // content exactly once, validate the locals, and store
            // a fresh entry built from them. Validating one read
            // and storing the caller's object let a changing getter
            // smuggle undefined content past the HB-855 guard or
            // file the entry under a different author than the one
            // it carries, and a plain-object alias let later caller
            // mutation rewrite (and on re-save duplicate) the
            // stored post.
            const direct = input;
            let id;
            let author;
            let timestamp;
            let content;
            try {
                id = direct.id;
                author = direct.author;
                timestamp = direct.timestamp;
                content = direct.content;
            }
            catch {
                fail('status-invalid-entry', 'a status entry could not be read (an accessor threw)');
            }
            // HB-1018 addendum 29: same C0/DEL refusal as the extractor.
            // HB-982 addendum 44: same length cap as the extractor.
            if (!isStatusIdentifier(id) || !isStatusIdentifier(author)) {
                fail('status-invalid-entry', 'a status entry needs a non-empty id and author');
            }
            // HB-729 addendum 19: an unknown key on a direct
            // entry is a typo that silently dropped what it
            // named (a `timestmp` filed the post at epoch 0).
            // The direct-entry record's key set is closed.
            let entryKeys;
            try {
                entryKeys = Object.keys(direct);
            }
            catch {
                return fail('status-invalid-entry', 'a status entry could not be read (an accessor threw)');
            }
            for (const entryKey of entryKeys) {
                if (entryKey !== 'id' && entryKey !== 'author' && entryKey !== 'timestamp' && entryKey !== 'content') {
                    fail('status-invalid-entry', `a status entry carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(entryKey, 512)}"`);
                }
            }
            // HB-855: on the direct-entry path the discriminator only
            // proved the content KEY exists — its value was never
            // validated, so an entry with content: undefined was stored
            // verbatim, violating the StatusEntry interface. A direct
            // entry must carry an actual content object.
            // HB-855 addendum 2: the non-empty judgement runs
            // over the copy (see copyStatusContent) — a copy
            // refusal keeps its status-invalid-entry verdict,
            // an empty copy takes the HB-855 verdict.
            if (typeof content !== 'object' || content === null || probeIsArray(content) !== false) {
                throw new errors_js_1.KernelError('service/invalid-request', 'a status entry needs a content object', {});
            }
            // fix2298 (HB-818 addendum 3): the direct-entry
            // content judges like the extractor's (fix2194) —
            // lawful content beside a definitive field, and
            // error-only content, refuse instead of saving
            // with the refusal field copied into the store.
            if (isDefinitiveRefusalRecord(content)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'a status entry content carried a definitive refusal record', {});
            }
            const copiedDirectContent = copyContentValue(content);
            if (typeof copiedDirectContent !== 'object' ||
                copiedDirectContent === null ||
                Object.keys(copiedDirectContent).length === 0 ||
                !hasDefinedContentValue(copiedDirectContent)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'a status entry needs a content object', {});
            }
            const canonicalAuthor = canonicalStatusAuthor(author);
            if (canonicalAuthor === undefined) {
                fail('status-invalid-entry', 'a status entry author must be a user address');
            }
            entry = {
                id: id,
                author: canonicalAuthor,
                timestamp: sanitizeStatusTimestamp(timestamp),
                content: copiedDirectContent
            };
        }
        else {
            const extracted = (0, exports.extractStatusEntry)(input);
            if (extracted === undefined) {
                return undefined;
            }
            // HB-855 add. 1: the content check no longer depends on
            // the path — extractStatusEntry applies the same content
            // judgement, so an entry arriving through the extractor
            // is held to it too. The extractor already snapshotted
            // and copied, so its entry is safe to store as-is.
            entry = extracted;
        }
        entries.delete(keyOf(entry));
        entries.set(keyOf(entry), entry);
        // HB-725 addendum 8: the eviction victim is the
        // entry with the smallest timestamp, ties breaking
        // by save order (the Map's iteration order). The
        // contract above promises the oldest entries are
        // evicted, but the victim used to be whichever entry
        // was saved least recently — a late backfill of an
        // old status evicted the newest live one while the
        // oldest was kept.
        while (entries.size > maxEntries) {
            let victimKey;
            let victimTimestamp = Number.POSITIVE_INFINITY;
            for (const [candidateKey, candidate] of entries) {
                if (candidate.timestamp < victimTimestamp) {
                    victimTimestamp = candidate.timestamp;
                    victimKey = candidateKey;
                }
            }
            if (victimKey === undefined) {
                break;
            }
            entries.delete(victimKey);
        }
        // HB-1004 addendum 46: hand back a copy — returning the
        // stored entry itself would re-alias the store to the
        // caller through the return value.
        return { ...entry, content: copyContentValue(entry.content) };
    };
    return {
        saveStatus,
        getStatuses: (author) => {
            // HB-975 addendum 69: a supplied author outside
            // the save-side domain (a non-string, an empty
            // or control-bearing string, a revoked value)
            // used to answer an empty list — a wrong-typed
            // lookup indistinguishable from an author with
            // no status. The save paths already refuse the
            // same values; the lookup now refuses them too.
            // An absent author still lists every author.
            if (author !== undefined && !isStatusIdentifier(author)) {
                fail('status-invalid-entry', 'a status lookup author must be a non-empty identifier within the length cap');
            }
            // HB-795 addendum 110 (fix1519): a lookup naming
            // a group, channel or other non-user address
            // answered an empty list — canonicalStatusAuthor
            // names no author there, so the filter matched
            // nothing and the wrong-domain lookup read as
            // "this author has no status". The save paths
            // refuse the same domains as authors; the
            // lookup refuses them too, structured, instead
            // of answering empty silently. A user-class
            // spelling that canonicalises to nothing (a
            // non-digit userpart) still answers empty: it
            // names a user slot no post can occupy.
            const canonicalAuthor = author === undefined ? undefined : canonicalStatusAuthor(author);
            if (author !== undefined && canonicalAuthor === undefined) {
                const kind = (0, identity_js_1.classifyAddress)(author);
                if (kind === 'group' || kind === 'newsletter' || kind === 'broadcast' || kind === 'other') {
                    fail('status-invalid-entry', 'a status lookup author must be a user address');
                }
            }
            const listed = [...entries.values()]
                // HB-849 addendum 15: the lookup canonicalises
                // like the save paths, so any spelling of the
                // author finds the post.
                .filter((entry) => author === undefined || entry.author === canonicalAuthor)
                .sort((a, b) => b.timestamp - a.timestamp);
            // HB-982 addendum 118: the listing carries the same
            // aggregate byte budget fetchStatuses enforces
            // (MAX_STATUS_FETCH_RESULT_BYTES). Copying the whole
            // store unbounded made one listing call materialise
            // the store's full retention (~1 GiB at the entry
            // ceiling) in fresh copies. Newest first: entries
            // are included while the cumulative measured bytes
            // fit the budget, and older entries past it are
            // left for a narrower (per-author) listing — the
            // newest entry is always included.
            const out = [];
            let totalBytes = 0;
            for (const entry of listed) {
                const bytes = measureContentBytes(entry.content) + entry.id.length + entry.author.length + 64;
                if (out.length > 0 && totalBytes + bytes > exports.MAX_STATUS_FETCH_RESULT_BYTES) {
                    break;
                }
                totalBytes += bytes;
                // HB-1004 addendum 46: copies, not the stored entries
                // themselves — a caller mutating a listed entry must
                // not rewrite the store (see copyContentValue).
                out.push({ ...entry, content: copyContentValue(entry.content) });
            }
            return out;
        },
        fetchStatuses: (messages) => {
            // fix2194 (HB-818 addendum 2): a definitive field
            // on the batch array itself reads as an empty
            // batch — its posts are not saved beside a
            // declared failure. fix2357 (HB-818 addendum 4):
            // the carrier is any iterable, not only an array
            // — a definitive Set/custom iterable/generator
            // batch reads empty the same way, unconsumed.
            if (hasDefinitiveRefusalFields(messages)) {
                return [];
            }
            // HB-818: a non-iterable batch reads as an empty batch
            // instead of throwing a raw TypeError out of the
            // for..of — consistent with this store's total-function
            // style (extractStatusEntry never throws either).
            // HB-1004 addendum 46: read the iterator method once —
            // validating one read and iterating through a second let
            // a changing getter throw a raw TypeError past this guard.
            // HB-1004 addendum 153: the iterator-method read
            // itself is guarded — a throwing Symbol.iterator
            // getter escaped raw past the never-throws
            // contract; an unreadable batch reads as empty.
            let iterator;
            try {
                iterator = messages && typeof messages === 'object' ? messages[Symbol.iterator] : undefined;
            }
            catch {
                return [];
            }
            if (typeof iterator !== 'function') {
                return [];
            }
            // fix2414 (HB-818 addendum 6): a lawful iterator
            // method beside a definitive field declared the
            // batch failed — it reads empty, unconsumed, like
            // a definitive batch itself (fix2357).
            if (hasDefinitiveRefusalFields(iterator)) {
                return [];
            }
            // HB-982 addendum 12: the batch is capped. A 50.000-entry
            // batch was extracted, copied and retained whole in the
            // result even though the store itself holds at most
            // maxEntries; past the batch ceiling the rest is not
            // pulled from the iterable at all.
            // HB-1004 addendum 117: the iterator RESULT is validated
            // before the pull loop — a host iterable whose
            // [Symbol.iterator]() returns a non-object (or whose next
            // is not callable) used to throw a raw TypeError out of
            // the for..of, past this store's never-throws contract.
            // An unusable iterator reads as an empty batch, like a
            // missing one above; a next() that throws mid-pull ends
            // the batch with what was already saved.
            let iterable;
            let nextMethod;
            try {
                const result = iterator.call(messages);
                if (result === null || (typeof result !== 'object' && typeof result !== 'function')) {
                    return [];
                }
                // fix2414: the iterator itself and its next
                // function judge like the method above — a
                // definitive carrier reads as an empty batch
                // before the first pull. The judged next is
                // pinned, so a changing getter cannot swap in
                // an unjudged one mid-walk.
                if (hasDefinitiveRefusalFields(result)) {
                    return [];
                }
                const next = result.next;
                if (typeof next !== 'function' || hasDefinitiveRefusalFields(next)) {
                    return [];
                }
                nextMethod = next;
                iterable = { [Symbol.iterator]: () => result };
            }
            catch {
                return [];
            }
            // HB-982 addendum 58: the batch cap counts entries
            // that pass extraction, deduplicated by author+id —
            // counting raw pulls let 10.000 non-status (or
            // duplicate) entries spend the whole batch ahead of
            // a valid tail entry, which then never reached the
            // store. A separate examined budget bounds the pull.
            // HB-982 addendum 102: the result retains copies,
            // so it is bounded twice over — an entry the store
            // has since evicted drops out of the result, and
            // the retained copies stay within a byte budget
            // (oldest retained copies drop first; the store
            // itself is untouched by the budget). A re-saved
            // entry appears once, with its newest content.
            const retained = new Map();
            const savedKeys = new Set();
            let retainedBytes = 0;
            let examined = 0;
            // HB-982 addendum 136: the caps are judged BEFORE
            // the next pull. The for..of pulled one entry
            // past the cap and then broke — on a generator or
            // stream iterable that entry was consumed and
            // silently lost, and no later fetch could ever
            // see it again. The manual walk pulls only while
            // both budgets still have room.
            const pullIterator = iterable[Symbol.iterator]();
            // fix2414: a definitive step mid-walk refuses the
            // whole batch — posts already saved from it roll
            // back to this snapshot, so the batch reads empty
            // in the store as well as in the result.
            const entriesBeforeFetch = new Map(entries);
            let refusedBatch = false;
            // HB-676 addendum 147: a walk that leaves before
            // the iterator reports done — the cap break, a
            // malformed step, a throwing next() — must close
            // the iterator so a host generator's finally
            // cleanup runs; leaving without return() abandoned
            // the generator mid-yield with its resources held
            // until GC. The close is guarded and best-effort,
            // like the auth-state walks' closeIterator: a
            // throwing return() (or return getter) never
            // replaces the walk's own verdict.
            let walkExhausted = false;
            try {
                for (;;) {
                    if (examined >= MAX_FETCH_EXAMINED || savedKeys.size >= MAX_FETCH_BATCH) {
                        break;
                    }
                    const step = nextMethod.call(pullIterator);
                    if (step === null || (typeof step !== 'object' && typeof step !== 'function')) {
                        break;
                    }
                    // fix2414: a lawful step beside a definitive
                    // field refuses the batch (see the snapshot
                    // above), even a done step.
                    if (hasDefinitiveRefusalFields(step)) {
                        refusedBatch = true;
                        break;
                    }
                    if (step.done === true) {
                        walkExhausted = true;
                        break;
                    }
                    const message = step.value;
                    examined += 1;
                    // HB-818 addendum 1: a per-message save
                    // refusal skips that message — it is not
                    // the iterator failing. Only a hostile
                    // next() (the loop head, outside this
                    // inner guard) ends the batch below.
                    let entry;
                    try {
                        entry = saveStatus(message);
                    }
                    catch {
                        continue;
                    }
                    if (entry !== undefined) {
                        const key = keyOf(entry);
                        savedKeys.add(key);
                        const prior = retained.get(key);
                        if (prior !== undefined) {
                            retainedBytes -= prior.bytes;
                            retained.delete(key);
                        }
                        const bytes = measureContentBytes(entry.content) + key.length + 64;
                        retained.set(key, { entry, bytes });
                        retainedBytes += bytes;
                        // HB-725 addendum 8: evicted entries are
                        // no longer a prefix of the retained
                        // order — the victim is the smallest
                        // timestamp, which can sit anywhere in
                        // save order, including the entry just
                        // saved. Prune by per-entry membership.
                        // The scan runs only while the store is
                        // at its bound, the only state in which
                        // this save can have evicted anything;
                        // below the bound the retained set is
                        // still a subset of the store.
                        if (entries.size >= maxEntries) {
                            for (const [retainedKey, retainedValue] of retained) {
                                if (!entries.has(retainedKey)) {
                                    retained.delete(retainedKey);
                                    retainedBytes -= retainedValue.bytes;
                                }
                            }
                        }
                        while (retainedBytes > exports.MAX_STATUS_FETCH_RESULT_BYTES && retained.size > 1) {
                            const oldest = retained.entries().next().value;
                            retained.delete(oldest[0]);
                            retainedBytes -= oldest[1].bytes;
                        }
                    }
                }
            }
            catch {
                // A hostile next() ends the batch; what was saved stays.
            }
            finally {
                if (!walkExhausted) {
                    try {
                        const close = pullIterator.return;
                        if (typeof close === 'function') {
                            const closed = close.call(pullIterator);
                            // fix2126 (HB-676 addendum 251): the
                            // close answer is settled, not adopted
                            // through Promise.resolve — adoption
                            // discards whatever then() itself
                            // returns, so a thenable close whose
                            // then() handed back a rejected promise
                            // orphaned that rejection.
                            (0, thenable_js_1.settleThenable)(closed);
                        }
                    }
                    catch {
                        // Cleanup is best-effort; the walk's verdict stands.
                    }
                }
            }
            if (refusedBatch) {
                entries.clear();
                for (const [key, entry] of entriesBeforeFetch) {
                    entries.set(key, entry);
                }
                return [];
            }
            // HB-631 addendum 29: the walk above runs host
            // code (the iterator's next()) between saves —
            // a generator that clears or replaces entries
            // reentrantly left the retained copies naming
            // posts the store no longer holds, or holding
            // text a replacement already superseded. The
            // result is reconciled against the store as it
            // stands now: a retained key the store dropped
            // leaves the result, a replaced key answers
            // with the store's current entry (the newest
            // content, addendum 102's rule), and the byte
            // budget re-judges the reconciled copies.
            const reconciled = [];
            let reconciledBytes = 0;
            for (const key of retained.keys()) {
                const current = entries.get(key);
                if (current === undefined) {
                    continue;
                }
                const entry = { ...current, content: copyContentValue(current.content) };
                const bytes = measureContentBytes(entry.content) + key.length + 64;
                reconciled.push({ entry, bytes });
                reconciledBytes += bytes;
            }
            while (reconciledBytes > exports.MAX_STATUS_FETCH_RESULT_BYTES && reconciled.length > 1) {
                const oldest = reconciled.shift();
                reconciledBytes -= oldest.bytes;
            }
            return reconciled.map((value) => value.entry);
        },
        get size() {
            return entries.size;
        },
        clear: () => {
            entries.clear();
        }
    };
};
exports.makeStatusStore = makeStatusStore;
//# sourceMappingURL=status-store.js.map