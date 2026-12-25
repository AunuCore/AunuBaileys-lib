"use strict";
// Wire application version: bundled floor, live fetch, and the
// per-client connect resolver.
//
// The wire version moves independently of this library's releases, so
// a client that only ever sends the version it was built with is
// eventually rejected as too old (the server answers 405). Following
// Aunu's order (1 Dec 2026, handshake-hunt FINDINGS addendum), the
// client catches the latest version at connect time from the same
// public sources the reference implementation reads:
//
//   - The `client_revision` WhatsApp Web itself serves in its
//     service worker (`WA_WEB_SW_URL`) is the server-acceptance
//     proxy: it is what the server currently runs.
//   - The pinned version line in the reference repo's Defaults file
//     (`WA_VERSION_SOURCE_URL`) is a second source — and a proven
//     stale one: on 1 Dec 2026 the pin was still [2,3000,1043857760]
//     while pairing already demanded [2,3000,1056665813] (proved by
//     the Tenka V2 bot coming online only after switching to it),
//     yet the pin fetch cheerfully reported that stale value as
//     "latest". NO source's isLatest label is trusted on its own:
//     the combined fetcher CROSS-VALIDATES — it reads every source
//     and the resolved candidate is the MAXIMUM of all successfully
//     read values, so a stale source can never hold the client back
//     when a fresher one (above all the live sw.js revision) was
//     successfully read. Only when sw.js is unreachable do the
//     pin/cache/bundled floor govern, monotonically.
//   - LAST resort: the bundled floor below, so the connect path NEVER
//     fails with version-unavailable.
//
// Fetch succeeds  -> the fetched version is used (isLatest true);
// fetch fails     -> the remembered version is the floor, and the
// bundled floor is the floor of last resort; a host pin
// (payloadOptions.appVersion) always wins and skips resolution
// entirely (handled by the caller).
//
// Monotonicity is inherited from the VersionStore contract
// (src/services/version-store.ts): the resolved version is the newer
// of fetched and remembered, never a downgrade. Both live sources
// are wire-fact constants recorded in
// spec/protocol-strings-audit.md.
Object.defineProperty(exports, "__esModule", { value: true });
exports.createConnectVersionResolver = exports.fetchLatestWaVersion = exports.fetchLatestBaileysVersion = exports.fetchLatestWaWebVersion = exports.WA_VERSION_SOURCE_URL = exports.WA_WEB_SW_URL = exports.BUNDLED_WA_VERSION = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const version_store_js_1 = require("../services/version-store.js");
/**
 * The bundled floor version: the newest wire version verified when
 * this build was cut — [2,3000,1056665813], the version the Tenka V2
 * bot proved good for pairing on 1 Dec 2026. Used when no fetch has
 * ever succeeded and nothing newer is remembered. The previous floor
 * [2,3000,1043857760] is retired: the server had already started
 * rejecting it as too old (405).
 */
// Frozen (HB-988): the floor is read live on the connect path, so a
// host writing through the export must not lower it process-wide.
exports.BUNDLED_WA_VERSION = Object.freeze([2, 3000, 1056665813]);
/** The service worker WhatsApp Web itself serves; its `client_revision` is the primary version authority. */
exports.WA_WEB_SW_URL = 'https://web.whatsapp.com/sw.js';
/** The public source of the pinned reference version (secondary source; see spec/protocol-strings-audit.md). */
exports.WA_VERSION_SOURCE_URL = 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/index.ts';
/** Default bound for one version fetch, matching the reference client's 10 s. */
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
/** Minimal headers the reference client sends when reading the service worker (anti-bot bypass). */
const WA_WEB_SW_HEADERS = {
    'sec-fetch-site': 'none',
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};
/** HB-1012: largest version-source body read into memory; anything bigger is a compromised or wrong endpoint, not a version line. */
const MAX_VERSION_BODY_BYTES = 4 * 1024 * 1024;
// HB-1012 addendum 5: judge chunk sizes by the intrinsic byte
// length, never value.length — a genuine Uint8Array can carry an
// own-property `length` shadow (defineProperty succeeds on typed
// arrays), and the cap used to total the shadowed 0 while
// TextDecoder decoded the real bytes, so an over-cap body was
// accepted whole. The intrinsic getter cannot be shadowed.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const intrinsicByteLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 247: `Array.isArray` on a revoked Proxy
// throws a raw TypeError — a value that cannot answer its own
// shape is not an array, so the structured options verdict
// speaks instead.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// fix2171 (HB-872 addendum 5): an answer carrying the
// definitive refusal fields — acknowledged:false or a
// non-empty error — beside otherwise lawful material is
// the owner's refusal, not a version to adopt or a body
// to read (the client ack predicate's judgement, applied
// to the version fetch answers). A throwing accessor
// proves nothing lawful either, so it refuses too.
const hasDefinitiveRefusalFields = (value) => {
    // fix2267 (HB-872 addendum 7): a fetchLatest function can
    // carry the definitive fields too — functions judge like
    // records, not as lawful ports by typeof alone.
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        // fix2451/fix2484 (HB-872 addenda 12/14): the errors
        // spelling takes the same judgement as error.
        // fix2552 (HB-872 addendum 16): the empty spellings
        // error:0 and errors:[] stay lawful, the canonical
        // judgement the version store and migration target
        // predicates already apply — an answer declaring no
        // error in those spellings is not a refusal.
        const error = record.error;
        if (!(error === undefined ||
            error === null ||
            error === '' ||
            error === false ||
            error === 0 ||
            (isArrayValue(error) && error.length === 0))) {
            return true;
        }
        const errors = record.errors;
        return !(errors === undefined ||
            errors === null ||
            errors === '' ||
            errors === false ||
            errors === 0 ||
            (isArrayValue(errors) && errors.length === 0));
    }
    catch {
        return true;
    }
};
// fix2552/fix2553/fix2554 (HB-872 addenda 16-18): judging
// only the answer carrier a fetch/text/read call returns
// is not enough — a lawful outer thenable fulfilling with
// a definitive thenable had that inner carrier adopted
// sight unseen, and the version it carried was reported
// as latest beside the refusal it declared; the text and
// read carriers were not judged at all. Adoption
// therefore judges every thenable level before calling
// its then(): a definitive level settles (so no rejection
// orphans, and its fulfilment still reaches
// onDefinitiveValue for body discard) and reports the
// refusal instead of its fulfilment, while a plain
// definitive record is the resolved value itself and
// keeps its downstream verdict. Cycle and depth bounds
// mirror the kernel adoption this replaces at these
// slots.
const MAX_JUDGED_ADOPTION_DEPTH = 64;
const adoptJudgedAnswer = (answer, onDefinitiveValue) => new Promise((resolve, reject) => {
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
                        try {
                            onDefinitiveValue?.(fulfilled);
                        }
                        catch {
                            // Discard is best-effort; the
                            // definitive verdict stands.
                        }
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
/**
 * HB-1012 addendum 1: race one body-phase promise against the fetch
 * timeout. The AbortSignal only reaches fetchImpl; a body that stalls
 * after the headers (or a fetchImpl ignoring the signal) used to park
 * the version fetch forever, one stuck reader per reconnect. The
 * losing promise keeps the race's handlers, so a late settlement can
 * never surface as an orphan rejection; the timer is always cleared.
 * Resolves undefined when the bound elapses first.
 */
const raceBodyBound = async (pending, timeoutMs) => {
    let timer;
    try {
        return await Promise.race([
            // HB-676 addendum 54: adopt the body-phase result so
            // a then() returning a rejected promise cannot orphan.
            (0, thenable_js_1.adoptThenable)(pending),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(undefined), timeoutMs);
            })
        ]);
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
// fix2552/fix2553 (HB-872 addenda 16/17): the same bound
// as raceBodyBound, over a judged adoption — a definitive
// fetch or text thenable reports its refusal inside the
// bound instead of the value it carried. Resolves
// undefined when the bound elapses first; the losing
// adoption keeps the race's handlers and its definitive
// fulfilment still reaches onDefinitiveValue for discard.
const raceJudgedBound = async (pending, timeoutMs, onDefinitiveValue) => {
    let timer;
    try {
        return await Promise.race([
            adoptJudgedAnswer(pending, onDefinitiveValue),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(undefined), timeoutMs);
            })
        ]);
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
const discardBody = async (response, timeoutMs) => {
    try {
        await raceBodyBound((0, thenable_js_1.adoptThenable)(response.body?.cancel?.()), timeoutMs);
    }
    catch {
        // Best-effort: the fallback answer stands either way.
    }
};
const readBodyCapped = async (response, timeoutMs) => {
    // fix2441 (HB-872 addendum 11): every nested layer of
    // the fetch answer — body, getReader, reader, read,
    // chunk, chunk value, text — carrying a definitive
    // refusal field is a body read marked failed, so the
    // lawful version bytes beside it state nothing and
    // the bundled floor stands, exactly as for an
    // error-only response. Slots are pinned from one read
    // so the judged callable is the one invoked.
    const body = response.body;
    if (hasDefinitiveRefusalFields(body)) {
        return undefined;
    }
    let getReader;
    try {
        getReader = body?.getReader;
    }
    catch {
        return undefined;
    }
    if (body && typeof getReader === 'function') {
        if (hasDefinitiveRefusalFields(getReader)) {
            return undefined;
        }
        const reader = getReader.call(body);
        if (hasDefinitiveRefusalFields(reader)) {
            return undefined;
        }
        let read;
        try {
            read = reader.read;
        }
        catch {
            return undefined;
        }
        if (typeof read !== 'function' || hasDefinitiveRefusalFields(read)) {
            return undefined;
        }
        // HB-1012 addendum 1: the whole read phase rides the same
        // bound; on timeout the reader is cancelled best-effort
        // (never awaited — a cancel that itself stalls must not
        // re-park the caller) and the body counts as unreadable.
        const readAll = async () => {
            const decoder = new TextDecoder();
            let total = 0;
            let text = '';
            // HB-764 addendum 2: the byte cap alone never trips
            // on zero-byte chunks, and a reader resolving them
            // as microtasks starved the macrotask timer bound
            // forever. Bound the iterations too: a run of empty
            // chunks past a small allowance (and, as a backstop,
            // more chunks than the byte cap could ever need)
            // reads as unreadable, the byte cap's own verdict.
            let chunks = 0;
            let emptyChunks = 0;
            try {
                for (;;) {
                    chunks += 1;
                    if (chunks > MAX_VERSION_BODY_BYTES + 1024 || emptyChunks > 1024) {
                        try {
                            await (0, thenable_js_1.adoptThenable)(reader.cancel?.());
                        }
                        catch {
                            // Best-effort cancel; the cap verdict stands.
                        }
                        return undefined;
                    }
                    // fix2554 (HB-872 addendum 18): the read
                    // answer thenable is judged at every
                    // adoption level — a lawful chunk inside
                    // a definitive thenable is a body read
                    // marked failed, unreadable like the
                    // error-only chunk below.
                    const readOutcome = await adoptJudgedAnswer(read.call(reader));
                    if (readOutcome.definitive) {
                        return undefined;
                    }
                    const chunk = readOutcome.value;
                    // fix2441: a chunk carrying definitive
                    // refusal fields ends the read as
                    // unreadable, done or not.
                    if (hasDefinitiveRefusalFields(chunk)) {
                        return undefined;
                    }
                    // HB-729 addendum 9: only a literal true ends
                    // the body — a truthy non-boolean done (the
                    // string 'false') truncated the read at the
                    // first chunk and the version fell back.
                    if (chunk.done === true) {
                        break;
                    }
                    const value = chunk.value;
                    if (hasDefinitiveRefusalFields(value)) {
                        return undefined;
                    }
                    if (!isByteArray(value) || intrinsicByteLength(value) < 0) {
                        return undefined;
                    }
                    // HB-1012 addendum 5: both the empty-chunk
                    // run and the byte total judge the intrinsic
                    // length the decoder will actually consume.
                    const chunkBytes = intrinsicByteLength(value);
                    emptyChunks = chunkBytes === 0 ? emptyChunks + 1 : 0;
                    total += chunkBytes;
                    if (total > MAX_VERSION_BODY_BYTES) {
                        try {
                            await (0, thenable_js_1.adoptThenable)(reader.cancel?.());
                        }
                        catch {
                            // Best-effort cancel; the cap verdict stands.
                        }
                        return undefined;
                    }
                    text += decoder.decode(value, { stream: true });
                }
            }
            finally {
                try {
                    reader.releaseLock?.();
                }
                catch {
                    // Already released/cancelled.
                }
            }
            return text + decoder.decode();
        };
        const bodyText = await raceBodyBound(readAll(), timeoutMs);
        if (bodyText === undefined) {
            try {
                // HB-676 addendum 54: settle whatever then()
                // returns as well as the cancel result itself.
                (0, thenable_js_1.settleThenable)(reader.cancel?.());
            }
            catch {
                // A throwing cancel must not break the fallback.
            }
        }
        return bodyText;
    }
    let textSlot;
    try {
        textSlot = response.text;
    }
    catch {
        return undefined;
    }
    if (typeof textSlot !== 'function' || hasDefinitiveRefusalFields(textSlot)) {
        return undefined;
    }
    // fix2553 (HB-872 addendum 17): the text answer
    // thenable is judged at every adoption level — a
    // lawful body inside a definitive thenable is a body
    // read marked failed, unreadable like the error-only
    // text answer.
    const textOutcome = await raceJudgedBound(textSlot.call(response), timeoutMs);
    if (textOutcome === undefined || textOutcome.definitive) {
        return undefined;
    }
    const text = textOutcome.value;
    if (typeof text !== 'string') {
        return undefined;
    }
    // HB-1012 addendum 2: the cap is a BYTE cap — a body of
    // multi-byte characters used to pass on its character
    // count while carrying twice the capped bytes. UTF-8
    // byte length never undercuts the code-unit count, so the
    // cheap length check runs first and only a body under it
    // is encoded for the exact measure.
    if (text.length > MAX_VERSION_BODY_BYTES) {
        return undefined;
    }
    return new TextEncoder().encode(text).length <= MAX_VERSION_BODY_BYTES ? text : undefined;
};
// HB-1012 addendum 4: the digit run must not be the integer
// part of a decimal (123.9 read as revision 123) — a following
// digit or '.' disqualifies the match.
const WA_WEB_REVISION_PATTERN = /\\?"client_revision\\?":\s*(\d+)(?![\d.])/g;
const PIN_VERSION_LINE_PATTERN = /const version = \[(\d+),\s*(\d+),\s*(\d+)\]/g;
/**
 * HB-609 addendum 62: blank out everything in the pin source that
 * is not code — line and block comments (tracked across lines),
 * string and template literals, and regex literals — preserving
 * length and newlines. The per-line comment screen of addendum
 * 51 could not see a pin inside a multi-line block comment whose
 * line carries no marker, nor one inside a string literal; both
 * won the max scan and the monotonic version memory then locked
 * a never-issued version in for the life of the process. The pin
 * scan runs over this masked text, so only a pin written as code
 * can match. A small state machine suffices: the source is a
 * plain defaults module, and anything it misjudges only ever
 * masks more text, never invents a pin.
 *
 * HB-1012 addendum 8: the sw.js revision scan reuses this
 * machine with preserveRevisionKey — the revision's key is
 * itself a string literal, so that one literal (a double-quoted
 * client_revision standing in code position) survives the mask
 * while comments and every other literal blank out.
 */
const maskNonCode = (body, preserveRevisionKey = false) => {
    const out = [];
    const mask = (char) => {
        out.push(char === '\n' ? '\n' : ' ');
    };
    let mode = 'code';
    let escaped = false;
    // Brace depth of each open template interpolation, innermost last.
    const templateDepths = [];
    // The last significant code character and identifier word, so a
    // '/' can be told apart as regex opener versus division.
    let prevSignificant = '';
    let prevWord = '';
    let word = '';
    const finishWord = () => {
        if (word !== '') {
            prevWord = word;
            word = '';
        }
    };
    const regexAllowed = () => {
        finishWord();
        if (prevSignificant === '') {
            return true;
        }
        if ('(=;:,[!&|?{}+-*%^~<>'.includes(prevSignificant)) {
            return true;
        }
        return ['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'instanceof', 'do', 'else', 'yield', 'await'].includes(prevWord);
    };
    for (let index = 0; index < body.length; index += 1) {
        const char = body[index];
        const next = body[index + 1] ?? '';
        if (mode === 'lineComment') {
            mask(char);
            if (char === '\n') {
                mode = 'code';
            }
            continue;
        }
        if (mode === 'blockComment') {
            mask(char);
            if (char === '*' && next === '/') {
                mask(next);
                index += 1;
                mode = 'code';
            }
            continue;
        }
        if (mode === 'single' || mode === 'double') {
            mask(char);
            if (escaped) {
                escaped = false;
            }
            else if (char === '\\') {
                escaped = true;
            }
            else if (char === (mode === 'single' ? "'" : '"')) {
                mode = 'code';
                prevSignificant = '"';
                prevWord = '';
            }
            else if (char === '\n') {
                mode = 'code';
            }
            continue;
        }
        if (mode === 'template') {
            mask(char);
            if (escaped) {
                escaped = false;
            }
            else if (char === '\\') {
                escaped = true;
            }
            else if (char === '`') {
                mode = 'code';
                prevSignificant = '"';
                prevWord = '';
            }
            else if (char === '$' && next === '{') {
                mask(next);
                index += 1;
                templateDepths.push(0);
                mode = 'code';
            }
            continue;
        }
        if (mode === 'regex' || mode === 'regexClass') {
            mask(char);
            if (escaped) {
                escaped = false;
            }
            else if (char === '\\') {
                escaped = true;
            }
            else if (char === '\n') {
                mode = 'code';
            }
            else if (mode === 'regex' && char === '[') {
                mode = 'regexClass';
            }
            else if (mode === 'regexClass' && char === ']') {
                mode = 'regex';
            }
            else if (mode === 'regex' && char === '/') {
                mode = 'code';
                prevSignificant = '"';
                prevWord = '';
            }
            continue;
        }
        // Code mode.
        if (char === '/' && next === '/') {
            mask(char);
            mask(next);
            index += 1;
            mode = 'lineComment';
            continue;
        }
        if (char === '/' && next === '*') {
            mask(char);
            mask(next);
            index += 1;
            mode = 'blockComment';
            continue;
        }
        if (char === "'" || char === '"' || char === '`') {
            // HB-1012 addendum 8: the sw.js revision scan
            // preserves the one string literal that IS the
            // revision key — a double-quoted literal whose
            // whole content is client_revision, standing in
            // code position (an object key in the service
            // worker, escaped-quote JSON fragments included:
            // the backslash before it is a code character
            // here and rides through). Every other literal
            // masks whole, so a revision quoted inside a
            // string example can never win the scan.
            if (preserveRevisionKey && char === '"') {
                // The plain literal and its escaped-quote JSON
                // form (\"client_revision\") both stand in code
                // position here — the backslash before the
                // opening quote was a code character and
                // already rode through, and the escaped form's
                // closing backslash-quote is part of the key
                // token, not a new string opener.
                const plainKey = body.startsWith('"client_revision"', index);
                const escapedKey = !plainKey && body.startsWith('"client_revision\\"', index);
                if (plainKey || escapedKey) {
                    out.push(escapedKey ? '"client_revision\\"' : '"client_revision"');
                    index += (escapedKey ? '"client_revision\\"'.length : '"client_revision"'.length) - 1;
                    prevSignificant = '"';
                    prevWord = '';
                    word = '';
                    continue;
                }
            }
            mask(char);
            mode = char === "'" ? 'single' : char === '"' ? 'double' : 'template';
            escaped = false;
            continue;
        }
        if (char === '/' && regexAllowed()) {
            mask(char);
            mode = 'regex';
            escaped = false;
            continue;
        }
        if (char === '{' && templateDepths.length > 0) {
            templateDepths[templateDepths.length - 1] = templateDepths[templateDepths.length - 1] + 1;
        }
        if (char === '}' && templateDepths.length > 0) {
            if (templateDepths[templateDepths.length - 1] === 0) {
                templateDepths.pop();
                mask(char);
                mode = 'template';
                continue;
            }
            templateDepths[templateDepths.length - 1] = templateDepths[templateDepths.length - 1] - 1;
        }
        out.push(char);
        if (/[A-Za-z0-9_$]/.test(char)) {
            word += char;
        }
        else {
            finishWord();
        }
        if (char.trim() !== '') {
            prevSignificant = char;
        }
    }
    return out.join('');
};
/**
 * HB-1012 addendum 2: a candidate may only be reported as the
 * latest when it does not sit below the bundled floor — a
 * zero or stale revision read from a live source used to be
 * labelled isLatest and handed to callers of the public
 * fetchLatest* exports below the floor this build already
 * knows the server accepts.
 */
const isLatestCandidate = (version) => (0, version_store_js_1.compareVersions)(version, [...exports.BUNDLED_WA_VERSION]) >= 0;
const fallbackLatest = () => ({ version: [...exports.BUNDLED_WA_VERSION], isLatest: false });
/**
 * Sanity gate for one wire version component, matching the sw.js
 * path below: a component is only usable when it is a non-negative
 * safe integer. A digit run too long for a safe integer (a poisoned
 * pin) parses to an imprecise float and must be rejected, never
 * trusted as a version.
 */
// HB-1012 addendum 3: the handshake payload caps every
// component at uint32, so a component past 0xffffffff can
// never be sent — yet it was accepted as "latest" here and
// then won the monotonic version memory forever, wedging
// every later connect on a payload the client itself
// refuses to build. The candidate gate takes the same cap.
const isSaneVersionComponent = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
/** True when a candidate version is an array whose every component passes the sanity gate. */
const isSaneVersion = (value) => isArrayValue(value) &&
    value.length >= 1 &&
    value.length <= 8 &&
    value.every((part) => typeof part === 'number' && isSaneVersionComponent(part));
/**
 * HB-872 addendum 2: sanity is not plausibility. A poisoned or
 * corrupt store carrying [2, 3000, 4000000000] — or a foreign
 * shape like [3, 3000, 1] — passed the uint32 component gate,
 * was adopted as the standing version, and then won the
 * monotonic comparison forever: every later handshake carried
 * a revision the server never issued, and no healthy fetch
 * could ever displace it. A version this resolver may adopt
 * must carry the wire shape [2, 3000, revision] (the shape
 * both live sources construct, HB-1012 addendum 6) with a
 * revision no further ahead of the bundled floor than the
 * advance cap below. The cap is deliberately generous — the
 * floor moves with every library release, and real revisions
 * advance by small steps — while staying orders of magnitude
 * below the uint32 ceiling a corrupt store wedges on.
 * Anything outside the gate is not a version at all: the
 * resolver falls back to the fetched/bundled floor instead of
 * adopting it.
 */
const MAX_REVISION_ADVANCE = 100_000_000;
const isPlausibleWaVersion = (value) => isSaneVersion(value) &&
    value.length === 3 &&
    value[0] === 2 &&
    value[1] === 3000 &&
    value[2] >= 1 &&
    value[2] <= exports.BUNDLED_WA_VERSION[2] + MAX_REVISION_ADVANCE;
const VERSION_FETCH_OPTION_KEYS = new Set(['fetchImpl', 'timeoutMs']);
const VERSION_RESOLVER_OPTION_KEYS = new Set(['fetchLatest', 'storage']);
const rejectUnknownVersionKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        throw new errors_js_1.SessionError('bad-version-options', `${what} could not be read (an accessor threw)`);
    }
    if (keys.length > 64) {
        throw new errors_js_1.SessionError('bad-version-options', `${what} carry too many keys`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            throw new errors_js_1.SessionError('bad-version-options', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
        }
    }
};
const resolveFetchOptions = (options) => {
    // HB-975 addendum 29: only an omitted options value defaults —
    // a present null/array/non-object silently fetched with the
    // default implementation and timeout.
    if (options !== undefined && (options === null || typeof options !== 'object' || isArrayValue(options))) {
        throw new errors_js_1.SessionError('bad-version-options', 'version fetch options must be an object when supplied');
    }
    const opts = options ?? {};
    // HB-729 addendum 23: a typo'd option key (`timeoutMS`)
    // used to drop silently and the fetch ran on the default
    // timeout. Unknown keys refuse up front; the enumeration
    // is guarded against a throwing ownKeys trap.
    if (options !== undefined) {
        rejectUnknownVersionKeys(opts, VERSION_FETCH_OPTION_KEYS, 'version fetch options');
    }
    // HB-1004 addendum 127: a throwing options getter is the
    // structured bad-version-options verdict, never raw.
    let fetchImplOption;
    let timeoutMsOption;
    try {
        fetchImplOption = opts.fetchImpl;
        timeoutMsOption = opts.timeoutMs;
    }
    catch {
        throw new errors_js_1.SessionError('bad-version-options', 'version fetch options could not be read');
    }
    // fix2070 (HB-1004 addendum 391): typeof answers 'function'
    // for a revoked callable, whose bind below then threw raw
    // outside the fetcher's never-throws boundary. Probe
    // liveness like the resolver in this file before binding.
    let fetchImplLive = false;
    if (typeof fetchImplOption === 'function') {
        try {
            Object.getPrototypeOf(fetchImplOption);
            fetchImplLive = true;
        }
        catch {
            fetchImplLive = false;
        }
    }
    if (fetchImplOption !== undefined && !fetchImplLive) {
        throw new errors_js_1.SessionError('bad-version-options', `fetchImpl must be a function, got ${typeof fetchImplOption}`);
    }
    // fix2381 (HB-872 addendum 9): a lawful fetchImpl carrying
    // a definitive field is a foundation declared failed — it
    // must not be bound and used to read the version.
    if (fetchImplOption !== undefined && hasDefinitiveRefusalFields(fetchImplOption)) {
        throw new errors_js_1.SessionError('bad-version-options', 'fetchImpl carries a definitive refusal field');
    }
    if (timeoutMsOption !== undefined && (!Number.isInteger(timeoutMsOption) || timeoutMsOption < 1 || timeoutMsOption > 60_000)) {
        throw new errors_js_1.SessionError('bad-version-options', `timeoutMs must be an integer in [1, 60000], got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(timeoutMsOption), 512)}`);
    }
    // HB-775 addendum 28 (fix1894): fetchImpl binds to the
    // host options at snapshot — a method keeping state on
    // `this` (the options) used to throw on an undefined
    // receiver and silently fall back to the bundled floor.
    // fix2070: the bind itself is guarded too — a live callable
    // whose bind access throws takes the same structured
    // verdict, never a raw throw.
    let boundFetchImpl;
    try {
        boundFetchImpl =
            fetchImplOption !== undefined ? fetchImplOption.bind(opts) : (url, init) => fetch(url, init);
    }
    catch {
        throw new errors_js_1.SessionError('bad-version-options', 'fetchImpl must be a function');
    }
    return {
        fetchImpl: boundFetchImpl,
        timeoutMs: timeoutMsOption ?? DEFAULT_FETCH_TIMEOUT_MS
    };
};
/**
 * Read the latest wire version from the WhatsApp Web service worker
 * (primary authority): GET sw.js, parse `client_revision`, return
 * [2, 3000, revision]. Any failure yields the bundled floor with
 * isLatest false — the caller (the combined fetcher) then falls back
 * to the secondary source instead of failing the connect.
 */
const fetchWaWebWith = async (resolved) => {
    const { fetchImpl, timeoutMs } = resolved;
    // HB-1012 addendum 4: one deadline covers the fetch AND
    // the body phase — each phase used to race its own full
    // timeoutMs, so a slow-headers-then-stalled-body fetch
    // took ~2x the per-fetch budget.
    // fix1320 (HB-1012 addendum 9): the deadline is a
    // duration, so it runs on the monotonic clock — a
    // wall-clock jump forward used to zero the remaining
    // bound and kill a healthy body, and a jump backward
    // stretched the anti-parking bound by the jump.
    const deadline = performance.now() + timeoutMs;
    const remainingMs = () => Math.max(0, deadline - performance.now());
    try {
        // HB-1004 add. 53: a fresh headers object per fetch — the
        // module-level record handed live to fetchImpl let one
        // fetch mutate/delete entries for every later fetch in the
        // process.
        // fix2484 (HB-872 addendum 14): the fetch Promise
        // itself takes the definitive judgement — a lawful
        // promise beside a refusal field is a failed fetch,
        // its body discarded unread below.
        // fix2552 (HB-872 addendum 16): the judgement runs
        // at every thenable level of the fetch answer, not
        // only the carrier fetchImpl returns; a definitive
        // level's response is discarded unread through the
        // fulfilment hook.
        const pending = fetchImpl(exports.WA_WEB_SW_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { ...WA_WEB_SW_HEADERS } });
        const fetchOutcome = await raceJudgedBound(pending, remainingMs(), (value) => {
            void discardBody(value, remainingMs());
        });
        const response = fetchOutcome !== undefined && !fetchOutcome.definitive ? fetchOutcome.value : undefined;
        // HB-729 addendum 9: only a literal true is a
        // successful response — a truthy non-boolean ok
        // (the string 'false' on a 500) was trusted and
        // its body read as the latest version.
        // fix2171: an ok response carrying a definitive
        // refusal record is a failed fetch — its body is
        // discarded unread and the floor stands, exactly
        // like a not-ok response.
        if (!response || response.ok !== true || hasDefinitiveRefusalFields(response)) {
            if (response) {
                await discardBody(response, remainingMs());
            }
            return fallbackLatest();
        }
        const body = await readBodyCapped(response, remainingMs());
        if (body === undefined) {
            return fallbackLatest();
        }
        // HB-1012 addendum 2: scan every occurrence and keep
        // the largest usable revision — the first match used
        // to shadow a valid revision behind an unsafe digit
        // run or a stale small one, and a zero revision was
        // reported as the latest below the bundled floor.
        // HB-1012 addendum 8: the scan runs over the masked
        // source, like the pin scan below — a revision inside
        // a comment or a string example used to win this max
        // scan over the code revision and the monotonic
        // resolver then locked that never-issued version in
        // for the life of the process. The mask preserves
        // the key literal itself in code position, so only a
        // revision written as code can match.
        let best;
        for (const match of maskNonCode(body, true).matchAll(WA_WEB_REVISION_PATTERN)) {
            const revision = Number(match[1]);
            // HB-1012 addendum 3: a revision past uint32 is
            // not a usable candidate — the payload builder
            // refuses it, so reporting it as latest only
            // poisons the monotonic memory downstream.
            if (!isSaneVersionComponent(revision) || revision <= 0) {
                continue;
            }
            // HB-872 addendum 2: a revision past the
            // plausibility cap is not a usable candidate
            // either — reporting it as latest would hand
            // the monotonic resolver a version it must
            // refuse to adopt.
            if (!isPlausibleWaVersion([2, 3000, revision])) {
                continue;
            }
            if (best === undefined || revision > best) {
                best = revision;
            }
        }
        if (best === undefined || !isLatestCandidate([2, 3000, best])) {
            return fallbackLatest();
        }
        return { version: [2, 3000, best], isLatest: true };
    }
    catch {
        return fallbackLatest();
    }
};
/**
 * Read the pinned version from the reference repo's Defaults file
 * (secondary source): GET the file, parse the
 * `const version = [x, y, z]` line. Any failure yields the bundled
 * floor with isLatest false.
 */
const fetchLatestWaWebVersion = async (options = {}) => fetchWaWebWith(resolveFetchOptions(options));
exports.fetchLatestWaWebVersion = fetchLatestWaWebVersion;
const fetchPinWith = async (resolved) => {
    const { fetchImpl, timeoutMs } = resolved;
    // HB-1012 addendum 4: one shared fetch+body deadline (see
    // fetchLatestWaWebVersion). fix1320: monotonic, as there.
    const deadline = performance.now() + timeoutMs;
    const remainingMs = () => Math.max(0, deadline - performance.now());
    try {
        // fix2484 (HB-872 addendum 14): as the sw.js fetcher
        // above — the fetch Promise itself is judged.
        // fix2552 (HB-872 addendum 16): at every thenable
        // level, as there.
        const pending = fetchImpl(exports.WA_VERSION_SOURCE_URL, { signal: AbortSignal.timeout(timeoutMs) });
        const fetchOutcome = await raceJudgedBound(pending, remainingMs(), (value) => {
            void discardBody(value, remainingMs());
        });
        const response = fetchOutcome !== undefined && !fetchOutcome.definitive ? fetchOutcome.value : undefined;
        // HB-729 addendum 9: literal true only, as on the
        // sw.js path above.
        // fix2171: an ok response carrying a definitive
        // refusal record is a failed fetch — its body is
        // discarded unread and the floor stands, exactly
        // like a not-ok response.
        if (!response || response.ok !== true || hasDefinitiveRefusalFields(response)) {
            if (response) {
                await discardBody(response, remainingMs());
            }
            return fallbackLatest();
        }
        const body = await readBodyCapped(response, remainingMs());
        if (body === undefined) {
            return fallbackLatest();
        }
        // HB-1012 addendum 2: same scan as the sw.js path —
        // every pin line is considered and a candidate needs
        // positive components (a [0, 0, 0] pin used to pass as
        // isLatest). Addendum 7: positive is not enough — the
        // pin takes the same floor gate as the sw.js path
        // below, so a stale pin under the bundled floor is a
        // stale read, never a latest one. Labelling it latest
        // let the combined fetcher hand a below-floor version
        // to callers (and to a resolver over empty custom
        // storage) whenever sw.js was unreachable.
        let best;
        // HB-609 addenda 51/62: a pin inside a comment or a string
        // literal is an example, not the pin — a commented or
        // quoted line carrying a larger example version used to
        // win the max scan over the real pin below it. The scan
        // runs over the masked source (comments and literals
        // blanked, block comments tracked across lines), so only
        // a pin written as code can match.
        for (const match of maskNonCode(body).matchAll(PIN_VERSION_LINE_PATTERN)) {
            const version = [Number(match[1]), Number(match[2]), Number(match[3])];
            if (!version.every((part) => isSaneVersionComponent(part) && part > 0)) {
                continue;
            }
            // HB-1012 addendum 6: shape gate — a wire version is
            // [2, 3000, revision] by construction on the sw.js
            // path, and the pin must carry the same shape. A pin
            // like [3, 3000, 1] passed the component gate, won
            // the cross-validation maximum over the live sw.js
            // revision, and the monotonic version memory then
            // wedged that never-issued version for the life of
            // the process. A candidate outside the known shape
            // is not a version at all. HB-872 addendum 2: the
            // gate also bounds the revision's advance over the
            // bundled floor, so an in-shape but impossible
            // revision cannot win the scan either.
            if (!isPlausibleWaVersion(version)) {
                continue;
            }
            if (best === undefined || (0, version_store_js_1.compareVersions)(version, best) > 0) {
                best = version;
            }
        }
        if (best === undefined || !isLatestCandidate(best)) {
            return fallbackLatest();
        }
        return { version: best, isLatest: true };
    }
    catch {
        return fallbackLatest();
    }
};
/**
 * Read the latest wire version with cross-validation: BOTH public
 * sources are read, and the answer is the maximum of the values that
 * were successfully read — a source reporting a stale value with
 * isLatest true (the exact Hermes defect: the stale master pin
 * labeled itself latest) cannot win over a fresher live value, above
 * all the sw.js client_revision, which is the server-acceptance
 * proxy. When neither source can be read, the bundled floor is
 * returned with isLatest false. Never throws.
 */
const fetchLatestBaileysVersion = async (options = {}) => fetchPinWith(resolveFetchOptions(options));
exports.fetchLatestBaileysVersion = fetchLatestBaileysVersion;
const fetchLatestWaVersion = async (options = {}) => {
    // HB-1004 addendum 127: the options verdict is a caller
    // error, not a fetch failure — resolve (and refuse) before
    // the never-throws fetch boundary below, whose fallback
    // would otherwise swallow the structured bad-options error.
    // HB-1004 addendum 377: resolve ONCE and hand the resolved
    // pair to both fetchers — re-resolving the raw options in
    // each fetcher let a getter that flips its answer pass
    // the first verdict, throw bad-version-options on the
    // second read inside the fetch boundary, and be swallowed
    // into the fallback floor.
    const resolved = resolveFetchOptions(options);
    try {
        const [fromWeb, fromPin] = await Promise.all([fetchWaWebWith(resolved), fetchPinWith(resolved)]);
        // A candidate whose components fail the sanity gate is not a
        // version at all: it is discarded here instead of reaching
        // compareVersions, which would reject it with a structured
        // error and break this fetcher's never-throws contract.
        const fresh = [fromWeb, fromPin].filter((candidate) => candidate.isLatest && isPlausibleWaVersion(candidate.version));
        if (fresh.length === 0) {
            return fallbackLatest();
        }
        return fresh.reduce((best, candidate) => ((0, version_store_js_1.compareVersions)(candidate.version, best.version) > 0 ? candidate : best));
    }
    catch {
        return fallbackLatest();
    }
};
exports.fetchLatestWaVersion = fetchLatestWaVersion;
/**
 * The resolver the client consults at connect time. Wraps a
 * VersionStore whose memory starts at the bundled floor, which is
 * what makes the connect path total: resolution always yields at
 * least the bundled version, even fully offline on first run.
 */
// fix1781: the one path that still needs a direct fetch (the store
// resolved without consulting the port) races the same bound the
// store applies to port calls, so a never-settling port degrades
// to the floor instead of parking resolve() forever.
const boundedFetchLatest = async (fetchLatest) => {
    let timer;
    try {
        return await Promise.race([
            (0, thenable_js_1.adoptThenable)(fetchLatest()),
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new errors_js_1.SessionError('version-fetch-timeout', 'the version fetch did not settle within its bound'));
                }, version_store_js_1.VERSION_PORT_TIMEOUT_MS);
            })
        ]);
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
const createConnectVersionResolver = (options = {}) => {
    if (options !== undefined && (options === null || typeof options !== 'object' || isArrayValue(options))) {
        throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver options must be an object when supplied');
    }
    const opts = options ?? {};
    if (options !== undefined) {
        rejectUnknownVersionKeys(opts, VERSION_RESOLVER_OPTION_KEYS, 'connect version resolver options');
    }
    // HB-1004 addendum 187: the option reads were unguarded — a
    // throwing storage/fetchLatest getter escaped raw instead
    // of this boundary's structured bad-version-options verdict.
    let storageOption;
    let fetchLatestOption;
    try {
        storageOption = opts.storage;
        fetchLatestOption = opts.fetchLatest;
    }
    catch {
        throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver options could not be read (an accessor threw)');
    }
    // HB-872 addendum 3: a non-function fetchLatest used to
    // construct cleanly and every resolve() silently fell
    // back to the bundled floor — a permanent misconfiguration
    // invisible until the server refused the stale version.
    // Wrong-shaped ports refuse at construction, the
    // resolveFetchOptions verdict. A revoked callable passes
    // typeof, so liveness is probed beside it.
    const isLivePortFunction = (value) => {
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
    if (fetchLatestOption !== undefined && !isLivePortFunction(fetchLatestOption)) {
        throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver fetchLatest must be a function when present');
    }
    // fix2267: a lawful storage/fetchLatest port beside a
    // definitive refusal field is a foundation declared
    // failed — it refuses like the error-only storage.
    if (fetchLatestOption !== undefined && hasDefinitiveRefusalFields(fetchLatestOption)) {
        throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver fetchLatest carries a definitive refusal record');
    }
    if (storageOption !== undefined && hasDefinitiveRefusalFields(storageOption)) {
        throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver storage carries a definitive refusal record');
    }
    if (storageOption !== undefined) {
        let storageRead;
        let storageWrite;
        try {
            const candidate = storageOption;
            if (candidate !== null && typeof candidate === 'object' && !isArrayValue(candidate)) {
                storageRead = candidate.read;
                storageWrite = candidate.write;
            }
        }
        catch {
            throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver storage could not be read (an accessor threw)');
        }
        if (!isLivePortFunction(storageRead) || !isLivePortFunction(storageWrite)) {
            throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver storage must be a port with read/write functions when present');
        }
        // fix2451 (HB-872 addendum 12): the storage read/write
        // functions themselves take the definitive judgement
        // fix2267 gave the storage record — a lawful function
        // beside a refusal field is a foundation declared
        // failed.
        if (hasDefinitiveRefusalFields(storageRead) || hasDefinitiveRefusalFields(storageWrite)) {
            throw new errors_js_1.SessionError('bad-version-options', 'connect version resolver storage read/write carries a definitive refusal record');
        }
    }
    let memory = JSON.stringify({ version: [...exports.BUNDLED_WA_VERSION] });
    const storage = storageOption ?? {
        read: async () => memory,
        write: async (text) => {
            memory = text;
        }
    };
    // HB-775 addendum 29 (fix1895): fetchLatest binds to the
    // resolver options at snapshot — a method keeping state on
    // `this` (the options) used to throw in the wrapper below
    // and silently resolve to the bundled floor.
    const fetchLatestRaw = (fetchLatestOption !== undefined ? fetchLatestOption.bind(opts) : undefined) ??
        (async () => {
            const latest = await (0, exports.fetchLatestWaVersion)();
            return latest.version;
        });
    // HB-872 addendum 2: the fetch port's answer passes the
    // plausibility gate before the store can persist it — an
    // implausible fetch verdict used to be written into the
    // monotonic memory and then win every later comparison.
    // An implausible answer counts as no fresh version: the
    // bundled floor stands in, so the store resolves to the
    // newer of remembered and bundled, and the adoption gate
    // below judges the remembered side.
    // fix1781 (HB-1000 addendum 12): remember the gated verdict of
    // the fetch the store already bounded, so the implausible-
    // memory branch below never calls the raw port a second time
    // outside that bound.
    let lastFetchedVerdict;
    const fetchLatest = async () => {
        const fetched = await fetchLatestRaw();
        // fix2171: a plausible version array carrying a
        // definitive refusal record is a failed fetch — it
        // must not be adopted or persisted into the
        // monotonic memory; the bundled floor stands in,
        // like an implausible answer.
        lastFetchedVerdict = isPlausibleWaVersion(fetched) && !hasDefinitiveRefusalFields(fetched) ? [...fetched] : [...exports.BUNDLED_WA_VERSION];
        return [...lastFetchedVerdict];
    };
    const store = (0, version_store_js_1.createVersionStore)({ storage, fetchLatest });
    // HB-872 addendum 1: the remembered floor. A store failure
    // (a malformed fetch verdict throwing inside resolve, a
    // storage read failing) used to degrade straight to the
    // bundled floor — below a newer version this client had
    // already remembered, so the next handshake advertised a
    // version the server had moved past. Degrade to the newer
    // of bundled and remembered; bundled only when nothing
    // sane is remembered.
    let standing = [...exports.BUNDLED_WA_VERSION];
    const rememberedFloor = async () => {
        // HB-1000 addendum 8: the floor read goes through the
        // store's remembered() — the bounded settlePort path —
        // never a bare storage.read(). The raw read hung
        // resolve() forever behind a storage that never
        // settles, past the store's own port bound; a timed-out
        // read now degrades to the standing floor.
        try {
            const version = await store.remembered();
            // HB-872 addendum 2: adoption takes the
            // plausibility gate, not mere sanity — a
            // remembered [2, 3000, 4000000000] or [3, 3000, 1]
            // used to become the standing floor here and
            // wedge every later handshake.
            if (isPlausibleWaVersion(version) && (0, version_store_js_1.compareVersions)(version, standing) > 0) {
                standing = [...version];
            }
        }
        catch {
            // An unreadable memory degrades to the standing floor.
        }
        return [...standing];
    };
    return {
        resolve: async () => {
            try {
                const resolved = await store.resolve();
                // HB-872 addendum 2: an implausible store
                // verdict (a poisoned memory winning the
                // store's own monotonic comparison) is
                // never adopted or returned — the resolver
                // degrades to the plausible remembered
                // floor, so a healthy fetch on the next
                // connect can still win.
                if (!isPlausibleWaVersion(resolved)) {
                    // The store's comparison let the
                    // poisoned memory swallow the fetch
                    // verdict, so ask the (gated) fetch
                    // port directly: a plausible fresh
                    // version becomes the standing floor,
                    // and only its absence degrades to
                    // the bundled floor.
                    try {
                        const fetched = lastFetchedVerdict !== undefined ? [...lastFetchedVerdict] : await boundedFetchLatest(fetchLatest);
                        if (isPlausibleWaVersion(fetched) && (0, version_store_js_1.compareVersions)(fetched, standing) > 0) {
                            standing = [...fetched];
                        }
                    }
                    catch {
                        // A failed fetch degrades to the floor below.
                    }
                    return rememberedFloor();
                }
                if ((0, version_store_js_1.compareVersions)(resolved, standing) > 0) {
                    standing = [...resolved];
                }
                return (0, version_store_js_1.compareVersions)(resolved, standing) >= 0 ? resolved : [...standing];
            }
            catch {
                // The connect path must not die on version bookkeeping:
                // any store failure degrades to the remembered floor.
                return rememberedFloor();
            }
        },
        lastKnown: () => [...standing]
    };
};
exports.createConnectVersionResolver = createConnectVersionResolver;
//# sourceMappingURL=wa-version.js.map