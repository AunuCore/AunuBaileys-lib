"use strict";
// BlackBox flight recorder: a bounded, redacting, in-memory diagnostic
// recorder that attaches to typed buses from the outside.
//
// Budget (spec/resource-budget.md, row "Perekam sesi (BlackBox)"): the
// recording lives in memory as a rolling ring of at most 2.000 entries
// or 32 MiB of estimated bytes, whichever is hit first. The oldest
// entries are evicted first and every eviction is counted, so a full
// recorder is observable through stats() instead of silently dropping
// history. This module owns no timers; dispose() removes every bus
// subscription it made and empties the ring.
//
// Redaction is the core contract. Entries store metadata only: a
// timestamp, a category, an event name, and the SHAPE of the payload
// (field names plus value types). Payload values are never stored.
// On top of that, any field whose name marks it as key material, a
// secret, a credential, or a pairing challenge has its shape entry
// replaced by the REDACTED marker, and message-bearing fields are
// recorded only as a coarse type (with an element count for arrays) —
// their inner fields are never walked.
//
// Shape paths are built from schema field names only. A payload value
// that is a plain object may be a schema record (its keys are field
// names) or a data map (its keys are identifiers or secrets, e.g. a
// presence map keyed by participant id). A key is stored verbatim only
// when it is shaped like a field name; any other key is a payload
// value in disguise, so the entry below it is recorded under the
// synthetic '$entry' segment and the key itself never reaches a
// snapshot.
Object.defineProperty(exports, "__esModule", { value: true });
exports.BlackBoxRecorder = exports.BLACKBOX_REDACTED = exports.BLACKBOX_MAX_BYTES = exports.BLACKBOX_MAX_ENTRIES = void 0;
const errors_js_1 = require("../kernel/errors.js");
const events_config_js_1 = require("../services/events-config.js");
/** Hard caps from the resource budget; host options may only lower them. */
exports.BLACKBOX_MAX_ENTRIES = 2000;
exports.BLACKBOX_MAX_BYTES = 32 * 1024 * 1024;
/** Marker stored in place of the shape of a redacted field. */
exports.BLACKBOX_REDACTED = '[redacted]';
// Field-name fragments (lowercase, alphanumeric only) that mark a field
// as sensitive wherever it appears. Matching is by substring on the
// normalized name, so compound names are caught as well.
const SENSITIVE_FRAGMENTS = [
    'key',
    'secret',
    'token',
    'private',
    'adv',
    'password',
    'passwd',
    'credential',
    'creds',
    'auth',
    'signature',
    'nonce',
    'seed',
    'pairingcode',
    'qr',
    'cert',
    'pin',
    'otp',
    'passphrase',
    'mnemonic',
    'bearer',
    'cookie'
];
// Field-name fragments whose values carry message content. These are
// recorded as a coarse type only; the walker never descends into them,
// so no inner field name or content of a message can reach an entry.
const CONTENT_FRAGMENTS = ['message', 'messages', 'content', 'text', 'body', 'caption', 'conversation', 'payload'];
// Per-event extra sensitive fields: the challenge value hides behind a
// generic field name, so the event name decides the redaction.
const EVENT_SENSITIVE_FIELDS = {
    qr: ['value'],
    pairingCode: ['code']
};
const MAX_SHAPE_DEPTH = 3;
const MAX_STANZA_DEPTH = 64;
/**
 * Widest shape one entry may carry (HB-652 / SCAN-X3): depth was
 * capped but breadth was not, so one payload with thousands of fields
 * produced one entry with thousands of shape rows and blew the ring's
 * byte budget accounting. Fields past the cap are not walked and not
 * stored — the entry keeps the first fields in walk order.
 */
const MAX_SHAPE_FIELDS = 64;
/**
 * Per-entry fixed cost used by the byte estimator (HB-652): the entry
 * object, its shape/redacted containers, and the ring slot. The old
 * estimator counted raw string lengths only and understated real
 * memory by roughly 5.7x, so the 32 MiB ring budget was not real;
 * the estimator now charges UTF-16 storage (2 bytes per character)
 * plus a per-field property-slot cost, which keeps the estimate at
 * or above the entry's actual footprint.
 */
const ENTRY_OVERHEAD_BYTES = 128;
const SHAPE_FIELD_OVERHEAD_BYTES = 48;
const REDACTED_FIELD_OVERHEAD_BYTES = 32;
// fix2482 (HB-975 addendum 124): a definitive record —
// { acknowledged: false } or a non-empty error/errors
// field — riding on lawful recorder material (the now
// clock, the bus, its on function, the attach options,
// the events array, the unsubscribe handle) is that
// material's own refusal, never material to bind. The
// empty spellings stay lawful; a throwing
// definitive-field getter reads as the refusal
// (fail-closed), like the sibling hook judgements.
const hasDefinitiveRefusalFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        for (const field of ['error', 'errors']) {
            const refusal = record[field];
            let emptyArray = false;
            try {
                emptyArray = Array.isArray(refusal) && refusal.length === 0;
            }
            catch {
                emptyArray = false;
            }
            if (refusal !== undefined &&
                refusal !== null &&
                refusal !== '' &&
                refusal !== false &&
                refusal !== 0 &&
                !emptyArray) {
                return true;
            }
        }
        return false;
    }
    catch {
        return true;
    }
};
// A revoked callable keeps a function's typeof while
// every call throws; the clock judgement below leaves
// it to the record-time clock-failed verdict the
// recorder already owns, and judges only a live
// function's definitive fields at construction.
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
const normalizeFieldName = (name) => {
    return name.toLowerCase().replace(/[^a-z0-9]/g, '');
};
const isSensitiveField = (field, event) => {
    const normalized = normalizeFieldName(field);
    if (SENSITIVE_FRAGMENTS.some((fragment) => normalized.includes(fragment))) {
        return true;
    }
    const extras = EVENT_SENSITIVE_FIELDS[event];
    return extras !== undefined && extras.some((extra) => normalizeFieldName(extra) === normalized);
};
const isContentField = (field) => {
    const normalized = normalizeFieldName(field);
    return CONTENT_FRAGMENTS.some((fragment) => normalized.includes(fragment));
};
// HB-1004 addendum 355: every host read on the shape
// path is guarded — Array.isArray and getPrototypeOf
// run a revoked proxy's traps, Object.entries runs
// payload getters, and each used to escape record()
// as a raw TypeError/Error instead of a recorded
// shape. A value that cannot answer its own shape is
// described 'unreadable', never thrown raw.
const safeIsArray = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const safeEntries = (value) => {
    try {
        return Object.entries(value);
    }
    catch {
        return undefined;
    }
};
const isPlainObject = (value) => {
    if (typeof value !== 'object' || value === null || safeIsArray(value)) {
        return false;
    }
    try {
        if (value instanceof Uint8Array || value instanceof Date) {
            return false;
        }
        const proto = Object.getPrototypeOf(value);
        return proto === Object.prototype || proto === null;
    }
    catch {
        return false;
    }
};
const describeType = (value) => {
    if (value === null) {
        return 'null';
    }
    if (safeIsArray(value)) {
        return `array(len=${value.length})`;
    }
    try {
        if (value instanceof Uint8Array) {
            return `bytes(len=${value.length})`;
        }
        if (value instanceof Date) {
            return 'date';
        }
    }
    catch {
        return 'unreadable';
    }
    if (typeof value === 'object') {
        const entries = safeEntries(value);
        return entries === undefined ? 'unreadable' : `object(keys=${entries.length})`;
    }
    return typeof value;
};
// Field-name shape gate for shape paths: identifier characters with a
// letter, '_' or '$' first and a bounded length. Real schema field
// names fit this; data keys (participant ids, phone numbers, session
// tokens, credential ids) do not, because they start with a digit or
// carry '@', '-', '.' or similar separators, or run far longer than
// any field name.
const SCHEMA_FIELD_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MAX_FIELD_NAME_LENGTH = 40;
/** Path segment recorded in place of a data key that must never be stored. */
const MAP_ENTRY_SEGMENT = '$entry';
const shapeSegment = (field) => {
    return field.length <= MAX_FIELD_NAME_LENGTH && SCHEMA_FIELD_PATTERN.test(field) ? field : MAP_ENTRY_SEGMENT;
};
const buildShape = (payload, event) => {
    const shape = {};
    const redactedFields = [];
    // HB-1004 addendum 356: sensitivity and content
    // judgements run on the field's ORIGINAL name — the
    // path segment substitutes '$entry' for names past
    // the field-name gate, and judging the segment let
    // a long secret/message field name walk its inner
    // fields unredacted. The segment shapes the path
    // only; the name decides the redaction.
    // Coordinator refinement (batch 3.0.31 integration):
    // a DATA key (segment '$entry' because the key fails
    // the identifier pattern — a map key that is itself
    // data, e.g. a session token used as a key) is
    // already hidden by the segment, and the shape
    // records types only, never values — so the entry
    // still descends keylessly and its inner schema
    // fields are judged by their own names (HB-597).
    // An identifier-shaped name past the length cap is
    // a schema field (fix1516): the original-name
    // judgement applies.
    const visit = (path, field, value, depth) => {
        if (Object.keys(shape).length >= MAX_SHAPE_FIELDS) {
            return;
        }
        const isDataKey = (path === MAP_ENTRY_SEGMENT || path.endsWith(`.${MAP_ENTRY_SEGMENT}`)) && !SCHEMA_FIELD_PATTERN.test(field);
        if (!isDataKey && isSensitiveField(field, event)) {
            shape[path] = exports.BLACKBOX_REDACTED;
            redactedFields.push(path);
            return;
        }
        if (!isDataKey && isContentField(field)) {
            shape[path] = describeType(value);
            return;
        }
        if (isPlainObject(value) && depth < MAX_SHAPE_DEPTH) {
            shape[path] = describeType(value);
            const childEntries = safeEntries(value);
            if (childEntries === undefined) {
                shape[path] = 'unreadable';
                return;
            }
            for (const [childField, childValue] of childEntries) {
                const segment = shapeSegment(childField);
                visit(`${path}.${segment}`, childField, childValue, depth + 1);
            }
            return;
        }
        shape[path] = describeType(value);
    };
    if (isPlainObject(payload)) {
        const payloadEntries = safeEntries(payload);
        if (payloadEntries === undefined) {
            shape['$payload'] = 'unreadable';
        }
        else {
            for (const [field, value] of payloadEntries) {
                const segment = shapeSegment(field);
                visit(segment, field, value, 1);
            }
        }
    }
    else if (payload !== undefined) {
        // A scalar or array payload has no fields to name; if the event
        // itself is a challenge channel, even its type stays hidden.
        const eventSensitive = EVENT_SENSITIVE_FIELDS[event] !== undefined || isSensitiveField(event, event);
        if (eventSensitive && (typeof payload === 'string' || payload instanceof Uint8Array)) {
            shape['$payload'] = exports.BLACKBOX_REDACTED;
            redactedFields.push('$payload');
        }
        else {
            shape['$payload'] = describeType(payload);
        }
    }
    return { shape, redactedFields };
};
/** Byte estimator for stanza summaries: counts lengths only, retains nothing. */
const estimateStanzaBytes = (node, depth) => {
    if (depth > MAX_STANZA_DEPTH || node === null || node === undefined) {
        return 0;
    }
    // Strings are charged at UTF-16 width plus a per-value slot cost,
    // matching the entry estimator's conservative accounting (HB-652):
    // counting raw character lengths understated the real footprint.
    if (typeof node === 'string') {
        return node.length * 2 + 16;
    }
    try {
        if (node instanceof Uint8Array) {
            return node.length + 16;
        }
    }
    catch {
        return 16;
    }
    if (safeIsArray(node)) {
        let total = 16;
        for (const child of node) {
            total += estimateStanzaBytes(child, depth + 1);
        }
        return total;
    }
    if (typeof node === 'object') {
        // HB-1004 addendum 355: a stanza whose fields
        // cannot be read estimates coarse, never raw.
        const entries = safeEntries(node);
        if (entries === undefined) {
            return 16;
        }
        let total = 16;
        for (const [field, value] of entries) {
            total += field.length * 2 + estimateStanzaBytes(value, depth + 1);
        }
        return total;
    }
    return 16;
};
const sanitizeLimit = (value, fallback, cap, code, label) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        // HB-1004 addendum 355: the refusal names the
        // type, never String(value) — a hostile value's
        // toString must not replace the verdict.
        throw new errors_js_1.ConfigError(code, `BlackBoxRecorder ${label} must be a finite number, got ${value === null ? 'null' : typeof value}`);
    }
    const truncated = Math.trunc(value);
    if (truncated < 1) {
        throw new errors_js_1.ConfigError(code, `BlackBoxRecorder ${label} must be at least 1, got ${truncated}`);
    }
    return Math.min(truncated, cap);
};
const copyEntry = (entry) => {
    return {
        ...entry,
        shape: { ...entry.shape },
        redactedFields: [...entry.redactedFields],
        ...(entry.stanza ? { stanza: { ...entry.stanza } } : {})
    };
};
/**
 * The recorder itself. All state lives on the instance; attaching the
 * same recorder to several buses is supported, and dispose() detaches
 * it from every one of them.
 */
class BlackBoxRecorder {
    maxEntries;
    maxBytes;
    now;
    ring = [];
    detachments = new Set();
    estimatedBytes = 0;
    seq = 0;
    recordedCount = 0;
    evictedCount = 0;
    droppedCount = 0;
    redactedCount = 0;
    disposed = false;
    constructor(options = {}) {
        if (!options || typeof options !== 'object' || hasDefinitiveRefusalFields(options)) {
            throw new errors_js_1.ConfigError('invalid-options', 'BlackBoxRecorder options must be an object');
        }
        // HB-1004 addendum 355: read each option once,
        // guarded — a throwing limit getter escaped raw,
        // and the clock was read twice (validate, then
        // store), so a flipping getter stored a
        // non-function the first record() then called
        // raw. The validated local is what is stored.
        let maxEntriesOption;
        let maxBytesOption;
        let nowOption;
        try {
            maxEntriesOption = options.maxEntries;
            maxBytesOption = options.maxBytes;
            nowOption = options.now;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-options', 'BlackBoxRecorder options could not be read');
        }
        this.maxEntries = sanitizeLimit(maxEntriesOption, exports.BLACKBOX_MAX_ENTRIES, exports.BLACKBOX_MAX_ENTRIES, 'invalid-max-entries', 'maxEntries');
        this.maxBytes = sanitizeLimit(maxBytesOption, exports.BLACKBOX_MAX_BYTES, exports.BLACKBOX_MAX_BYTES, 'invalid-max-bytes', 'maxBytes');
        if (nowOption !== undefined &&
            (typeof nowOption !== 'function' || (isLiveFunction(nowOption) && hasDefinitiveRefusalFields(nowOption)))) {
            throw new errors_js_1.ConfigError('invalid-clock', 'BlackBoxRecorder now must be a function returning milliseconds');
        }
        this.now = nowOption ?? Date.now;
    }
    get isDisposed() {
        return this.disposed;
    }
    get size() {
        return this.ring.length;
    }
    /**
     * Attach to any typed bus for the named events. Returns an
     * idempotent detach function; dispose() also detaches everything.
     */
    attach(bus, options) {
        if (this.disposed) {
            throw new errors_js_1.KernelError('diagnostics/disposed', 'cannot attach a disposed BlackBoxRecorder');
        }
        // fix2482: snapshot the bus surface and the attach
        // options once, guarded, and judge every layer — a
        // definitive bus/on/options/events beside lawful
        // material declared the attachment failed and must
        // not subscribe, exactly like the error-only shapes.
        let on;
        try {
            on = bus && (typeof bus === 'object' || typeof bus === 'function') ? bus.on : undefined;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-bus', 'BlackBoxRecorder.attach requires a typed bus');
        }
        if (!bus || typeof on !== 'function' || hasDefinitiveRefusalFields(bus) || hasDefinitiveRefusalFields(on)) {
            throw new errors_js_1.ConfigError('invalid-bus', 'BlackBoxRecorder.attach requires a typed bus');
        }
        let eventsOption;
        let categoryOption;
        try {
            eventsOption = options ? options.events : undefined;
            categoryOption = options ? options.category : undefined;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-events', 'BlackBoxRecorder.attach requires a non-empty events list');
        }
        if (!options ||
            hasDefinitiveRefusalFields(options) ||
            !safeIsArray(eventsOption) ||
            eventsOption.length === 0 ||
            hasDefinitiveRefusalFields(eventsOption)) {
            throw new errors_js_1.ConfigError('invalid-events', 'BlackBoxRecorder.attach requires a non-empty events list');
        }
        const category = categoryOption ?? 'generic';
        // Validate and dedupe every name before subscribing to anything:
        // attach is atomic, so a bad or repeated name late in the list
        // must neither strand the subscriptions already made for the
        // earlier ones nor record one emit twice.
        const eventNames = [];
        for (const event of eventsOption) {
            if (typeof event !== 'string' || event.length === 0) {
                throw new errors_js_1.ConfigError('invalid-events', 'BlackBoxRecorder.attach event names must be non-empty strings');
            }
            if (!eventNames.includes(event)) {
                eventNames.push(event);
            }
        }
        const offs = [];
        try {
            for (const eventName of eventNames) {
                const off = on.call(bus, eventName, (payload) => {
                    this.record(category, eventName, payload);
                });
                // fix2482: a definitive (or non-function)
                // unsubscribe handle is a subscription stated
                // failed — refuse the attach on the invalid-bus
                // verdict, roll back the earlier subscriptions
                // below, and never call the refused handle.
                if (typeof off !== 'function' || hasDefinitiveRefusalFields(off)) {
                    throw new errors_js_1.ConfigError('invalid-bus', 'BlackBoxRecorder.attach bus answered no usable unsubscribe handle');
                }
                offs.push(off);
            }
        }
        catch (err) {
            // Roll back every subscription this call already made; a
            // half-attached recorder would keep recording past dispose().
            for (const off of offs) {
                try {
                    off();
                }
                catch {
                    // Rollback must still reach the remaining subscriptions.
                }
            }
            throw err;
        }
        let detached = false;
        const detach = () => {
            if (detached) {
                return;
            }
            detached = true;
            this.detachments.delete(detach);
            for (const off of offs) {
                off();
            }
        };
        this.detachments.add(detach);
        return detach;
    }
    /** Attach to a client facade bus: session, pairing, and transport lifecycle events. */
    attachClientEvents(bus) {
        const detaches = [
            this.attach(bus, { events: ['connection', 'close'], category: 'client' }),
            this.attach(bus, { events: ['pairingState', 'qr', 'pairingCode'], category: 'pairing' }),
            this.attach(bus, { events: ['creds', 'prekeys.upload'], category: 'session' })
        ];
        let detached = false;
        return () => {
            if (detached) {
                return;
            }
            detached = true;
            for (const detach of detaches) {
                detach();
            }
        };
    }
    /** Attach to a service-layer bus for every known service event name. */
    attachServiceEvents(bus) {
        return this.attach(bus, { events: [...events_config_js_1.SERVICE_EVENT_NAMES], category: 'service' });
    }
    /** Record one event payload directly. Returns the stored entry copy, or undefined when the entry was dropped. */
    record(category, event, payload) {
        if (typeof event !== 'string' || event.length === 0) {
            throw new errors_js_1.ConfigError('invalid-event', 'BlackBoxRecorder.record requires a non-empty event name');
        }
        const { shape, redactedFields } = buildShape(payload, event);
        return this.store(category, event, shape, redactedFields, undefined);
    }
    /**
     * Record one stanza by summary only: tag, child count, and an
     * estimated byte length. The stanza content itself is never walked
     * for shape and never stored.
     */
    recordStanza(node) {
        // HB-1004 addendum 355: the tag/content reads
        // are guarded — a throwing stanza getter takes
        // the bad-stanza verdict, never a raw escape.
        let tag;
        let content;
        try {
            tag = isPlainObject(node) ? node.tag : undefined;
            content = isPlainObject(node) ? node.content : undefined;
        }
        catch {
            throw new errors_js_1.KernelError('diagnostics/bad-stanza', 'recordStanza requires a stanza object with a non-empty tag');
        }
        if (typeof tag !== 'string' || tag.length === 0) {
            throw new errors_js_1.KernelError('diagnostics/bad-stanza', 'recordStanza requires a stanza object with a non-empty tag');
        }
        const childCount = safeIsArray(content) ? content.length : content === undefined ? 0 : 1;
        const stanza = { tag, childCount, byteLength: estimateStanzaBytes(node, 0) };
        const shape = { tag: 'string', childCount: 'number', byteLength: 'number' };
        return this.store('stanza', tag, shape, [], stanza);
    }
    /** Bounded copy of the current ring, oldest first. Safe to share: it holds metadata only. */
    entries() {
        return this.ring.map(copyEntry);
    }
    /** Host inspection point: a bounded entries copy plus the counters. */
    snapshot() {
        return { entries: this.entries(), stats: this.stats() };
    }
    stats() {
        return {
            entries: this.ring.length,
            recorded: this.recordedCount,
            evicted: this.evictedCount,
            dropped: this.droppedCount,
            redactedFieldCount: this.redactedCount,
            estimatedBytes: this.estimatedBytes,
            maxEntries: this.maxEntries,
            maxBytes: this.maxBytes,
            attachments: this.detachments.size,
            disposed: this.disposed
        };
    }
    /** Empty the ring without detaching; counters keep accumulating so the loss stays observable. */
    clear() {
        this.ring.length = 0;
        this.estimatedBytes = 0;
    }
    /**
     * Detach from every bus and empty the ring. Idempotent. Afterwards
     * record() counts drops instead of storing, and attach() throws a
     * structured error.
     */
    dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        for (const detach of [...this.detachments]) {
            try {
                detach();
            }
            catch {
                // One failing detach must not strand the remaining ones.
            }
        }
        this.detachments.clear();
        this.clear();
    }
    store(category, event, shape, redactedFields, stanza) {
        if (this.disposed) {
            this.droppedCount += 1;
            return undefined;
        }
        // HB-676 addendum 158: the clock is read before
        // any ring mutation and the latch re-judged
        // after it — the read used to sit after the
        // eviction loop, so a clock disposing the
        // recorder still saw its entry recorded, a
        // clock recording reentrantly pushed the ring
        // past its cap, and a throwing clock escaped
        // raw with the eviction already counted. A
        // clock failure is this boundary's structured
        // verdict, and nothing has mutated yet when it
        // lands.
        let rawNow;
        try {
            rawNow = this.now();
        }
        catch {
            throw new errors_js_1.KernelError('diagnostics/clock-failed', 'the BlackBoxRecorder clock threw when called');
        }
        if (this.disposed) {
            this.droppedCount += 1;
            return undefined;
        }
        let byteEstimate = ENTRY_OVERHEAD_BYTES + 2 * (category.length + event.length);
        for (const [field, descriptor] of Object.entries(shape)) {
            byteEstimate += SHAPE_FIELD_OVERHEAD_BYTES + 2 * (field.length + descriptor.length);
        }
        for (const field of redactedFields) {
            byteEstimate += REDACTED_FIELD_OVERHEAD_BYTES + 2 * field.length;
        }
        if (stanza) {
            byteEstimate += 2 * stanza.tag.length + 32;
        }
        if (byteEstimate > this.maxBytes) {
            // A single entry that can never fit is dropped whole and
            // counted; truncating its shape would corrupt the record.
            this.droppedCount += 1;
            return undefined;
        }
        while (this.ring.length >= this.maxEntries || this.estimatedBytes + byteEstimate > this.maxBytes) {
            const evicted = this.ring.shift();
            if (!evicted) {
                break;
            }
            this.estimatedBytes -= evicted.byteEstimate;
            this.evictedCount += 1;
        }
        const entry = {
            seq: ++this.seq,
            timestamp: Number.isFinite(rawNow) ? Math.trunc(rawNow) : 0,
            category,
            event,
            shape,
            redactedFields,
            byteEstimate,
            ...(stanza ? { stanza } : {})
        };
        this.ring.push(entry);
        this.estimatedBytes += byteEstimate;
        this.recordedCount += 1;
        this.redactedCount += redactedFields.length;
        return copyEntry(entry);
    }
}
exports.BlackBoxRecorder = BlackBoxRecorder;
//# sourceMappingURL=blackbox.js.map