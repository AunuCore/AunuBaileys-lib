"use strict";
// HTML-app validation and the multiplayer prelude (D-1481-G) —
// LOCAL surface.
//
// Recorded facts (spec fragment spec/catalog-fragments/p2-stickers.md,
// written before this code): HTML-app validation carries a 960 KB
// budget and a 1 MB ceiling, with visibility/storage guards named
// but not detailed; a multiplayer prelude exists (wss room/seat,
// reconnect backoff) with no recorded backoff numbers, seat cap, or
// wire layout.
//
// Built for real here, from those facts only:
//   - the ceiling (1048576 bytes, 1 MB read as 1024-based) is enforced
//     with a structured rejection; the budget (983040 bytes) is a
//     reported threshold — over budget is an explicit warning on the
//     result, never a silent pass and never conflated with the
//     ceiling rejection;
//   - caller-declared visibility/storage values are shape-validated
//     (storage quota sanitized and never above the ceiling), while
//     the guard ENFORCEMENT semantics stay DEFERRED per facet — the
//     result names them instead of pretending to enforce them;
//   - the multiplayer prelude is a validated local descriptor (room,
//     seat, wss url parsed first) plus a local reconnect-delay
//     schedule; no socket is opened, because no wss wire layout is
//     recorded — the transport facet is DEFERRED.
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildMultiplayerPrelude = exports.multiplayerReconnectDelayMs = exports.MULTIPLAYER_RECONNECT_MAX_MS = exports.MULTIPLAYER_RECONNECT_INITIAL_MS = exports.validateHtmlApp = exports.MAX_MULTIPLAYER_SEAT = exports.MULTIPLAYER_TRANSPORT_DEFERRED_REASON = exports.HTML_APP_GUARD_DEFERRED_REASON = exports.HTML_APP_CEILING_BYTES = exports.HTML_APP_BUDGET_BYTES = void 0;
const errors_js_1 = require("../kernel/errors.js");
// ---- errors and recorded bounds -----------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`htmlapp/${code}`, message, context);
};
/** Recorded budget: 960 KB, read as 1024-based (see the catalog fragment for the stated reading). */
exports.HTML_APP_BUDGET_BYTES = 960 * 1024;
/** Recorded ceiling: 1 MB, read as 1024-based. Enforced, structured. */
exports.HTML_APP_CEILING_BYTES = 1024 * 1024;
exports.HTML_APP_GUARD_DEFERRED_REASON = 'visibility/storage guard enforcement rules not recorded in recon-1481 (family D-1481-G); declarations are shape-validated only';
exports.MULTIPLAYER_TRANSPORT_DEFERRED_REASON = 'no wss room/seat wire layout recorded in recon-1481 (family D-1481-G); the prelude is a local descriptor and opens no socket';
const MAX_ROOM_ID_LENGTH = 128;
/** Local API cap for a seat index (own design, not a wire fact — see the fragment). */
exports.MAX_MULTIPLAYER_SEAT = 1023;
// ---- guards ---------------------------------------------------------------------------
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const reqRecord = (value, what) => {
    if (!isRecord(value)) {
        fail('invalid-input', `${what} must be an object`, { what });
    }
    return value;
};
const reqNonEmptyString = (value, what, maxLength) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
        fail('invalid-input', `${what} must be a string of 1..${maxLength} characters`, { what });
    }
    return value;
};
const VISIBILITIES = ['public', 'unlisted', 'private'];
// HB-1004 addendum 84: an own 'byteLength' property shadows the
// typed-array accessor, so a 2 MiB source claiming 10 bytes
// passed the ceiling gate and an empty source claiming 10
// passed the empty gate. Read the prototype getter (the
// media.ts trueByteLength pattern).
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const trueByteLength = (value) => typedArrayByteLength ? typedArrayByteLength.call(value) : value.byteLength;
const htmlByteLength = (html) => {
    if (typeof html === 'string') {
        if (html.length === 0) {
            fail('invalid-input', 'an HTML app source must not be empty', {});
        }
        return new TextEncoder().encode(html).byteLength;
    }
    if (html instanceof Uint8Array) {
        const length = trueByteLength(html);
        if (length === 0) {
            fail('invalid-input', 'an HTML app source must not be empty', {});
        }
        return length;
    }
    return fail('invalid-input', 'an HTML app source must be a string or bytes', {});
};
const validateStorageDeclaration = (value) => {
    const record = reqRecord(value, 'html app storage declaration');
    if (typeof record['persistent'] !== 'boolean') {
        fail('invalid-input', 'storage.persistent must be a boolean', { what: 'storage.persistent' });
    }
    const declaration = { persistent: record['persistent'] };
    if (record['quotaBytes'] !== undefined) {
        const quota = record['quotaBytes'];
        if (typeof quota !== 'number' || !Number.isSafeInteger(quota) || quota < 0) {
            fail('invalid-input', 'storage.quotaBytes must be a finite non-negative safe integer', { what: 'storage.quotaBytes' });
        }
        if (quota > exports.HTML_APP_CEILING_BYTES) {
            fail('invalid-input', `storage.quotaBytes must not exceed the ${exports.HTML_APP_CEILING_BYTES}-byte ceiling`, {
                what: 'storage.quotaBytes',
                quotaBytes: quota
            });
        }
        declaration.quotaBytes = quota;
    }
    return declaration;
};
/**
 * Validate one HTML app against the recorded size facts. Over the
 * ceiling is a structured rejection ('htmlapp/size-ceiling-exceeded')
 * — the app is not truncated or partially accepted. Over the budget
 * but under the ceiling is accepted with withinBudget=false on the
 * result. Visibility/storage declarations are shape-validated and
 * echoed; their enforcement is listed under deferredGuards.
 */
const validateHtmlApp = (input) => {
    const record = reqRecord(input, 'html app input');
    const sizeBytes = htmlByteLength(record['html']);
    if (sizeBytes > exports.HTML_APP_CEILING_BYTES) {
        fail('size-ceiling-exceeded', `HTML app of ${sizeBytes} bytes exceeds the ${exports.HTML_APP_CEILING_BYTES}-byte ceiling`, {
            sizeBytes,
            ceilingBytes: exports.HTML_APP_CEILING_BYTES
        });
    }
    const result = {
        sizeBytes,
        budgetBytes: exports.HTML_APP_BUDGET_BYTES,
        ceilingBytes: exports.HTML_APP_CEILING_BYTES,
        withinBudget: sizeBytes <= exports.HTML_APP_BUDGET_BYTES,
        deferredGuards: ['visibility', 'storage'],
        deferredReason: exports.HTML_APP_GUARD_DEFERRED_REASON
    };
    // HB-1004 addendum 84: pin visibility once — reading the
    // getter three times let a flipping getter answer a
    // recorded value to the closed-set check and a bogus one
    // to the result.
    const visibility = record['visibility'];
    if (visibility !== undefined) {
        if (!VISIBILITIES.includes(visibility)) {
            fail('invalid-input', `visibility must be one of: ${VISIBILITIES.join(', ')}`, { what: 'visibility' });
        }
        result.visibility = visibility;
    }
    if (record['storage'] !== undefined) {
        const storage = validateStorageDeclaration(record['storage']);
        if (storage.quotaBytes !== undefined) {
            result.storageQuotaBytes = storage.quotaBytes;
        }
    }
    return result;
};
exports.validateHtmlApp = validateHtmlApp;
// ---- multiplayer prelude ---------------------------------------------------------------------
/** Local reconnect schedule (own design, not a recorded fact): 500 ms doubling to a 30 s cap. */
exports.MULTIPLAYER_RECONNECT_INITIAL_MS = 500;
exports.MULTIPLAYER_RECONNECT_MAX_MS = 30_000;
const MAX_RECONNECT_ATTEMPT = 20;
/**
 * Delay before reconnect attempt `attempt` (0-based): exponential
 * doubling from the initial delay, clamped at the cap. The attempt
 * is sanitized at the boundary — a non-finite or out-of-range attempt
 * is a structured rejection, never a silently huge timer value.
 */
const multiplayerReconnectDelayMs = (attempt) => {
    if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 0 || attempt > MAX_RECONNECT_ATTEMPT) {
        fail('invalid-input', `a reconnect attempt must be a safe integer in 0..${MAX_RECONNECT_ATTEMPT}`, { attempt: String(attempt) });
    }
    return Math.min(exports.MULTIPLAYER_RECONNECT_MAX_MS, exports.MULTIPLAYER_RECONNECT_INITIAL_MS * 2 ** attempt);
};
exports.multiplayerReconnectDelayMs = multiplayerReconnectDelayMs;
/**
 * Build the local multiplayer prelude descriptor: the wss url is
 * parsed first (wss only, no embedded credentials) and the room/seat
 * are sanitized, so a descriptor can never carry a url whose parse
 * reaches somewhere other than its string suggests. No socket is
 * opened — the recorded surface names the prelude, not its wire
 * layout, so transport stays deferred (see deferredTransport).
 */
const buildMultiplayerPrelude = (input) => {
    const record = reqRecord(input, 'multiplayer prelude input');
    const roomId = reqNonEmptyString(record['roomId'], 'multiplayer roomId', MAX_ROOM_ID_LENGTH);
    const rawUrl = reqNonEmptyString(record['url'], 'multiplayer url', 4096);
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        return fail('invalid-input', 'a multiplayer url must be a valid URL', { what: 'multiplayer url' });
    }
    if (parsed.protocol !== 'wss:') {
        fail('invalid-input', 'a multiplayer url must use wss', { scheme: parsed.protocol });
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
        fail('invalid-input', 'a multiplayer url must not carry credentials', {});
    }
    if (parsed.hostname.length === 0) {
        fail('invalid-input', 'a multiplayer url must carry a hostname', {});
    }
    const prelude = {
        kind: 'html-multiplayer-prelude',
        roomId,
        url: parsed.toString(),
        hostname: parsed.hostname,
        reconnect: { initialDelayMs: exports.MULTIPLAYER_RECONNECT_INITIAL_MS, maxDelayMs: exports.MULTIPLAYER_RECONNECT_MAX_MS },
        deferredTransport: exports.MULTIPLAYER_TRANSPORT_DEFERRED_REASON
    };
    if (record['seat'] !== undefined) {
        const seat = record['seat'];
        if (typeof seat !== 'number' || !Number.isSafeInteger(seat) || seat < 0 || seat > exports.MAX_MULTIPLAYER_SEAT) {
            fail('invalid-input', `a multiplayer seat must be a safe integer in 0..${exports.MAX_MULTIPLAYER_SEAT}`, { what: 'multiplayer seat' });
        }
        prelude.seat = seat;
    }
    return prelude;
};
exports.buildMultiplayerPrelude = buildMultiplayerPrelude;
//# sourceMappingURL=html-app.js.map