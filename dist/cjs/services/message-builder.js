"use strict";
// Unified message builder set (spec/catalog-fragments/p2-builder.md,
// entry A; recorded as a unified builder at version 4.7 whose namespace
// groups a rich-response builder, a native-flow button builder, a
// classic button builder, a carousel builder and a toolkit).
//
// Clean-room rule for this whole module: the builders compile ONLY
// into content shapes already verified in the catalog (rich response,
// interactive card, legacy buttons) through the ONE shared encoder in
// message-proto.ts, so a built message and a relayed one can never
// diverge (invariant D). Facets whose behaviour is recorded but whose
// wire shape is NOT recorded in the catalog are validated in full and
// then reported per-facet in the result's `deferred` list — the same
// honesty pattern as the rich primitive builder — never encoded with
// invented fields and never dropped silently.
//
// Builders are plain per-call instances (no module-level state, per
// the dual-package hazard rule). Sending is optional: a builder built
// with a sender port can `send(jid)`; without one, `send` refuses with
// a structured error while `build()` keeps working offline.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MB = exports.Toolkit = exports.CarouselBuilder = exports.ButtonV2Builder = exports.ButtonBuilder = exports.AIRichBuilder = exports.BUILDER_SEND_TIMEOUT_MS = exports.MAX_CAROUSEL_CARDS = exports.MAX_BUILDER_BUTTONS = exports.MESSAGE_BUILDER_VERSION = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const content_js_1 = require("./content.js");
const interop_js_1 = require("./interop.js");
const rich_message_js_1 = require("./rich-message.js");
// ---- errors, bounds, sender port ---------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`content/${code}`, message, context);
};
/** The recorded builder version, surfaced so callers can pin behaviour. */
exports.MESSAGE_BUILDER_VERSION = '4.7';
/** Bounded collections (invariant A): every caller-built list in this module has an explicit cap. */
exports.MAX_BUILDER_BUTTONS = 32;
exports.MAX_CAROUSEL_CARDS = 32;
const MAX_BUILDER_TEXT_LENGTH = 65536;
const MAX_BUILDER_LABEL_LENGTH = 256;
const MAX_CARD_DEFERRED = 64;
const DEFERRED_REASON = 'this facet is recorded in the builder description but no wire shape for it is recorded in spec/content-catalog.md; encoding it would require inventing wire fields';
/**
 * HB-1043 addendum 27: the default bound on one builder
 * send handoff — mirrors the relay port default
 * (DEFAULT_RELAY_TIMEOUT_MS in relay-extras.ts).
 */
exports.BUILDER_SEND_TIMEOUT_MS = 30_000;
const MAX_BUILDER_TIMER_MS = 2_147_483_647;
/**
 * Build one builder message through the ONE shared outbound builder
 * (HB-616 addendum 2): the secret buildOutgoing stamps is pinned on
 * the builder instance, so repeated build() calls and the build
 * inside send() all produce identical bytes, and sendVia forwards
 * that same secret to the sender.
 */
const buildForBuilder = (holder, content, deferred) => {
    const outgoing = (0, content_js_1.buildOutgoing)(content, {
        ...(holder.pinnedSecret !== undefined ? { messageSecret: holder.pinnedSecret } : {}),
        // Builders construct the shape they document: a classic-button build stays a
        // legacy buttons value here (its golden vector pins those bytes). sendVia
        // forwards legacyInteractive + mentionFormat 'keep' so the sender's
        // rebuild preserves exactly this shape and these mentions (HB-743/745).
        legacyInteractive: true
    });
    if (outgoing.messageSecret !== undefined) {
        // HB-1004 addendum 11: the pin and the returned secret
        // are separate copies — flipping a byte of the returned
        // secret used to rewrite the pin, so the next build
        // stamped different bytes under the parity promise.
        holder.pinnedSecret = new Uint8Array(outgoing.messageSecret);
    }
    // HB-1004 addendum 192: the result carries its own
    // deferred entries — CarouselBuilder.build() pushes the
    // entries stored on its cards, so handing those objects
    // out let a caller mutate a built result's deferred
    // reason and rewrite the next build of the same
    // carousel. Entries are plain records; a per-build copy
    // closes the alias for every builder through this one
    // construction point.
    const built = { content, protoBytes: outgoing.protoBytes, deferred: deferred.map((entry) => ({ ...entry })) };
    if (outgoing.messageSecret !== undefined) {
        built.messageSecret = new Uint8Array(outgoing.messageSecret);
    }
    return built;
};
// ---- input guards --------------------------------------------------------------
// HB-1004 addendum 225: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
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
        if (Array.isArray(ack)) {
            return true;
        }
        // fix2097 (HB-676 addendum 240): a record carrying the
        // definitive not-delivered fields — acknowledged
        // false, or a non-empty error — is the same refusal
        // false/null already were. Only those fields judge;
        // a throwing accessor is a refusal.
        const record = ack;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        return error !== undefined && error !== null && error !== '' && error !== false;
    }
    catch {
        return true;
    }
};
// fix2316 (batch 3.1.6): the same definitive fields
// riding on otherwise lawful material — a builder sender object or its send function —
// state that material failed, so it must never be used.
// This is the isRefusedAck field judgement above
// (acknowledged false, or a non-empty error/errors; this
// file's legacy error: 0 / [] reading stays definitive)
// applied to material shapes the ack predicate refuses
// wholesale. A throwing accessor is a refusal, never a
// raw escape.
const hasDefinitiveFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        if (error !== undefined && error !== null && error !== '' && error !== false) {
            return true;
        }
        const errors = record.errors;
        return errors !== undefined && errors !== null && errors !== '' && errors !== false;
    }
    catch {
        return true;
    }
};
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 226: instanceof runs getPrototypeOf on the
// caught value, which throws afresh on a revoked proxy inside
// the catch that exists to produce the structured verdict.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 246: a revoked callable passes typeof;
// the sender verdict probes liveness so a dead sender
// takes the structured invalid-sender refusal at the gate.
const isLiveFunction = (value) => {
    try {
        return typeof value === 'function' && Object.getPrototypeOf(value) !== undefined;
    }
    catch {
        return false;
    }
};
const reqText = (value, what, max = MAX_BUILDER_TEXT_LENGTH) => {
    // HB-1018 add. 6: a whitespace-only label/id/code (or body)
    // passed the length-only guard and encoded as a ghost
    // button; whitespace-only is not text. Internal spaces in
    // real text stay legal.
    // HB-1018 addendum 52: the control/C1/bidi/zero-width
    // class is not builder text either — a bidi button id
    // rode into paramsJson verbatim.
    if (typeof value !== 'string' || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) || value.length > max) {
        fail('builder-invalid-input', `${what} must be a non-empty string of at most ${max} characters`, { what });
    }
    return value;
};
/** Identifier-shaped builder fields (button ids, copy codes) additionally refuse whitespace anywhere. */
const reqIdText = (value, what, max = MAX_BUILDER_LABEL_LENGTH) => {
    const text = reqText(value, what, max);
    if (/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
        fail('builder-invalid-input', `${what} must not contain whitespace or invisible characters`, { what });
    }
    return text;
};
const reqLabel = (value, what) => reqText(value, what, MAX_BUILDER_LABEL_LENGTH);
const reqUrl = (value, what) => {
    const url = reqText(value, what);
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return fail('builder-invalid-input', `${what} must be a valid http(s) URL`, { what });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        fail('builder-invalid-input', `${what} must be a valid http(s) URL`, { what });
    }
    // HB-878 addendum 14: userinfo rode verbatim into the
    // wire params (url + merchant_url) — credentials in a
    // builder URL are refused, never shipped to the peer.
    if (parsed.username !== '' || parsed.password !== '') {
        fail('builder-invalid-input', `${what} must not carry URL userinfo credentials`, { what });
    }
    return url;
};
/**
 * HB-953 addendum 3: a send target is an address in a known
 * chat domain with a digit user part — a ghost domain
 * (`999@evil.example`), a non-digit user (`abc@s.whatsapp.net`),
 * the status broadcast, or an empty-user `@newsletter` used
 * to pass the '@' check and reach the sender port verbatim.
 *
 * HB-858 addendum 13: the binding mirrors the send path's
 * digit-chat binding (isDigitChatAddress in messages.ts) —
 * a legacy dash group (`<creator>-<timestamp>@g.us`, at most
 * two capped digit segments) and an interop peer are real
 * send targets the service accepts, and the builder refused
 * both with no builder route at all. The status broadcast
 * stays refused here: it is not a builder send target.
 */
const isCappedDigitSegment = (segment) => /^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
/**
 * HB-858 addendum 24 (fix1292): user "0" is no account —
 * the send path's binding took the non-zero segment
 * (HB-688 addendum 4) while this copy stayed capped, so
 * a ghost target reached the sender port verbatim.
 */
const isNonZeroDigitSegment = (segment) => isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0';
const isDigitChatTarget = (value) => {
    const interop = (0, interop_js_1.parseInteropJid)(value);
    if (interop !== undefined) {
        // fix2064 (HB-858 addendum 32): the interop arm binds
        // its servers and keyable device like the send path
        // (fix1773) — any domain (newsletter/group/ghost) and
        // an unkeyable device used to reach the sender port,
        // and canonicalisation then dropped the device.
        return (isNonZeroDigitSegment(interop.user) &&
            (interop.device === undefined || interop.device <= 255) &&
            (interop.server === 'interop' ||
                interop.server === 's.whatsapp.net' ||
                interop.server === 'hosted' ||
                interop.server === 'lid' ||
                interop.server === 'hosted.lid'));
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return false;
    }
    switch ((0, identity_js_1.classifyAddress)(value)) {
        case 'user-pn':
        case 'user-lid':
            // fix1292: the device arms join the segment
            // verdict — a suffix past the keyable range
            // names no device a frame may address
            // (the send path's addendum 19 verdict).
            return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255);
        case 'newsletter':
            return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device === 0);
        case 'group': {
            const segments = parsed.user.split('-');
            return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && (parsed.device === undefined || parsed.device === 0);
        }
        default:
            return false;
    }
};
/**
 * HB-737 addendum 8: the canonical spelling of a builder
 * send target — leading zeros drop from each digit
 * segment (the read path's canonicalReadChatId spelling),
 * the device suffix stays. The verbatim spelling used to
 * reach the sender port, so one peer held two identities
 * across the builder and send paths.
 */
const canonicalChatTarget = (value) => {
    const interop = (0, interop_js_1.parseInteropJid)(value);
    if (interop !== undefined) {
        // fix2064 (HB-858 addendum 32): the named device rides
        // along — dropping it sent to device 0 instead of the
        // device the caller addressed.
        const device = interop.device === undefined ? '' : `:${interop.device}`;
        return `${interop.integrator}-${interop.user.replace(/^0+(?=\d)/, '')}${device}@${interop.server}`;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return value;
    }
    const user = parsed.user
        .split('-')
        .map((segment) => segment.replace(/^0+(?=\d)/, ''))
        .join('-');
    return parsed.device === undefined ? `${user}@${parsed.server}` : `${user}:${parsed.device}@${parsed.server}`;
};
const reqJid = (value) => {
    // HB-1018 add. 6: a whitespace-bearing target (' @lid')
    // passed the includes('@') check and was handed to the
    // sender port as an address; no address carries whitespace.
    // HB-982 addendum 85: the length is capped at the same 256
    // the send path enforces — a 100.000-digit target reached
    // the sender port verbatim here while MessagesService.send
    // refused the identical string. The cap sits before the
    // parse so an overlong value is never walked at all.
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_BUILDER_LABEL_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) || !value.includes('@') || !isDigitChatTarget(value)) {
        fail('builder-invalid-input', 'send target must be a chat address in a known domain with a digit user part', { what: 'jid' });
    }
    return canonicalChatTarget(value);
};
const sendVia = async (sender, jidInput, built, options) => {
    const jid = reqJid(jidInput);
    // HB-1043 addendum 27: the handoff bound is read once
    // and sanitized at the boundary (positive safe integer,
    // timer ceiling), like every other port timeout in the
    // tree.
    let timeoutMs = exports.BUILDER_SEND_TIMEOUT_MS;
    if (options !== undefined) {
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            return fail('builder-invalid-input', 'builder send options must be an object when supplied', { what: 'sendOptions' });
        }
        let timeoutOption;
        try {
            timeoutOption = options.timeoutMs;
        }
        catch {
            return fail('builder-invalid-input', 'builder send options could not be read (an accessor threw)', { what: 'sendOptions' });
        }
        if (timeoutOption !== undefined) {
            if (typeof timeoutOption !== 'number' || !Number.isSafeInteger(timeoutOption) || timeoutOption < 1) {
                return fail('builder-invalid-input', 'builder send timeoutMs must be a positive safe integer when supplied', { what: 'timeoutMs' });
            }
            timeoutMs = Math.min(MAX_BUILDER_TIMER_MS, timeoutOption);
        }
    }
    if (sender === undefined) {
        return fail('builder-no-sender', 'this builder was created without a sender port; call build() and deliver the content yourself');
    }
    // A malformed sender port is refused structurally too (sweep
    // fix, rich/sticker): a non-object sender, or one without a
    // send() method, would otherwise throw a raw TypeError out of
    // every builder's send().
    if (typeof sender !== 'object' || sender === null || isArrayValue(sender)) {
        return fail('builder-invalid-sender', 'this builder was created with a sender port that has no send() method');
    }
    // HB-1004 addendum 64: read sender.send exactly once and pin
    // it — a getter flipping between validation and call sent
    // through an unvalidated second transport, and a throwing
    // second read escaped as a raw Error with no code.
    let send;
    try {
        send = sender.send;
    }
    catch {
        return fail('builder-invalid-sender', 'this builder was created with a sender port whose send() could not be read');
    }
    // fix2316: a sender object or send function carrying
    // definitive failure fields is no sender — the
    // invalid-sender verdict at this shared gate, before
    // any send, for every builder riding it.
    if (!isLiveFunction(send) || hasDefinitiveFields(sender) || hasDefinitiveFields(send)) {
        return fail('builder-invalid-sender', 'this builder was created with a sender port that has no send() method');
    }
    // Parity options (HB-743 / HB-745): build() built this content
    // with the legacy shape kept and mentions unreconciled, so the
    // sender is told to rebuild it exactly that way — the messages
    // service's default rebuild converts a legacy buttons shape to
    // the native card (HB-743) and reconciles @digits mentions
    // through its identity map (HB-745), and either rewrite made
    // the delivered bytes differ from build()'s protoBytes despite
    // the shared secret. With both options forwarded, the bytes
    // that leave are the bytes build() returned (invariant D).
    // HB-676 addendum 84: the sender result is adopted, not
    // returned raw — native assimilation of a foreign thenable
    // discards whatever its then() returns, so a thenable handing
    // back a rejected promise orphaned that rejection while this
    // send reported whatever the callbacks said. Adoption settles
    // the returned value too, the tree's standing isolation rule
    // at host boundaries.
    // HB-676 addendum 108: the sender handoff is wrapped
    // like sendViaPort wraps its own — adoption closed the
    // orphan facet (addendum 84) but a raw sender throw
    // still escaped with no code. A structured sender
    // failure keeps its own code.
    // HB-1043 addendum 27: the handoff is BOUNDED, like
    // sendViaPort's — a sender that never settles used to
    // park builder.send() forever with no verdict. Expiry
    // is a may-still-deliver timeout (the frame may have
    // left); the abandoned call stays subscribed through
    // the race, and the timer is cleared on every settle.
    let timer;
    try {
        const ack = await Promise.race([
            (0, thenable_js_1.adoptThenable)(send.call(sender, jid, built.content, {
                legacyInteractive: true,
                mentionFormat: 'keep',
                ...(built.messageSecret !== undefined ? { messageSecret: built.messageSecret } : {})
            })),
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new errors_js_1.KernelError('content/builder-sender-timeout', `this builder sender port did not settle within ${timeoutMs} ms and may still deliver`, {
                        timeoutMs,
                        mayStillDeliver: true
                    }));
                }, timeoutMs);
            })
        ]);
        // fix1964 (HB-676 addendum 201): a false/null or
        // primitive/array ack is the sender's definitive
        // "not sent" verdict — it used to resolve as
        // delivered on every builder surface. Void/object
        // acks stay lawful and ride back to the caller.
        if (isRefusedAck(ack)) {
            return fail('builder-sender-failed', 'this builder sender port refused the send');
        }
        return ack;
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        return fail('builder-sender-failed', 'this builder sender port failed', {
            reason: (0, errors_js_1.safeErrorMessage)(error)
        });
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
/**
 * Fluent rich-response builder. Text primitives compile through the
 * rich primitive compiler; title/footer and the code/table/suggestion
 * primitives follow that compiler's deferred rule.
 */
class AIRichBuilder {
    sender;
    state = { primitives: [] };
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret;
    constructor(sender) {
        this.sender = sender;
    }
    setTitle(title) {
        this.state.title = reqText(title, 'title');
        return this;
    }
    setFooter(footer) {
        this.state.footer = reqText(footer, 'footer');
        return this;
    }
    // HB-982 addendum 138: primitives are capped at add
    // time — an unbounded list used to accumulate until
    // build() refused it (or memory did). The text is
    // validated first, then the cap judges the push,
    // mirroring the button builder's add-time cap.
    pushPrimitive(primitive) {
        if (this.state.primitives.length >= rich_message_js_1.MAX_RICH_PRIMITIVES) {
            fail('builder-invalid-input', `a rich message carries at most ${rich_message_js_1.MAX_RICH_PRIMITIVES} primitives`, { what: 'primitives' });
        }
        this.state.primitives.push(primitive);
    }
    addText(text) {
        this.pushPrimitive({ kind: 'text', text: reqText(text, 'text') });
        return this;
    }
    addCode(language, code) {
        this.pushPrimitive({ kind: 'code', code: reqText(code, 'code'), language: reqText(language, 'language') });
        return this;
    }
    addTable(rows) {
        // HB-1004 addendum 164: the host array is snapshotted
        // inside a guard — an element getter that throws used to
        // escape raw, with no code, from a builder whose every
        // other refusal is structured. Cells are validated as
        // strings at add time too: deferring the type verdict to
        // build() let an unusable primitive sit in state until
        // compile time. Copy so later caller mutation cannot
        // rewrite a built message.
        let copied;
        try {
            if (!isArrayValue(rows)) {
                fail('builder-invalid-input', 'table rows must be an array of string arrays', { what: 'rows' });
            }
            // HB-982 addendum 138: the walk is bounded by
            // the compiler's own table caps at add time —
            // a 200,000-row table used to be copied whole
            // before build() refused it. Cap+1 reads
            // refuse; the walk never copies past a cap.
            copied = [];
            for (const row of rows) {
                if (copied.length >= rich_message_js_1.MAX_TABLE_ROWS) {
                    fail('builder-invalid-input', `a table carries at most ${rich_message_js_1.MAX_TABLE_ROWS} rows`, { what: 'rows' });
                }
                if (!isArrayValue(row)) {
                    fail('builder-invalid-input', 'table rows must be an array of string arrays', { what: 'rows' });
                }
                const cells = [];
                for (const cell of row) {
                    if (cells.length >= rich_message_js_1.MAX_TABLE_CELLS) {
                        fail('builder-invalid-input', `a table row carries at most ${rich_message_js_1.MAX_TABLE_CELLS} cells`, { what: 'rows' });
                    }
                    // HB-982 addendum 162: a cell takes the
                    // text gate every sibling string takes —
                    // the typeof-only check retained empty,
                    // whitespace, control-bearing and
                    // unbounded cells for the builder's
                    // whole lifetime.
                    cells.push(reqText(cell, 'rows cell'));
                }
                copied.push(cells);
            }
        }
        catch (err) {
            if (isKernelErrorValue(err)) {
                throw err;
            }
            return fail('builder-invalid-input', 'table rows could not be read (an accessor threw)', { what: 'rows' });
        }
        this.pushPrimitive({ kind: 'table', rows: copied });
        return this;
    }
    addSuggest(suggestions) {
        // HB-1004 addendum 164: the same guarded snapshot as
        // addTable — a throwing element getter escaped raw from
        // the bare spread, and a non-string suggestion was only
        // refused at build() time.
        let copied;
        try {
            if (!isArrayValue(suggestions)) {
                fail('builder-invalid-input', 'suggestions must be an array of strings', { what: 'suggestions' });
            }
            // HB-982 addendum 138: bounded by the
            // compiler's suggestion cap at add time.
            copied = [];
            for (const suggestion of suggestions) {
                if (copied.length >= rich_message_js_1.MAX_SUGGESTIONS) {
                    fail('builder-invalid-input', `a suggestions primitive carries at most ${rich_message_js_1.MAX_SUGGESTIONS} suggestions`, { what: 'suggestions' });
                }
                // HB-982 addendum 162: same text gate as
                // the table cells above.
                copied.push(reqText(suggestion, 'suggestions entry'));
            }
        }
        catch (err) {
            if (isKernelErrorValue(err)) {
                throw err;
            }
            return fail('builder-invalid-input', 'suggestions could not be read (an accessor threw)', { what: 'suggestions' });
        }
        this.pushPrimitive({ kind: 'suggestions', suggestions: copied });
        return this;
    }
    build() {
        const compiled = (0, rich_message_js_1.compileRichMessage)(this.state.primitives);
        const deferred = [];
        // The rich shape carries no title/footer fields: both facets are
        // recorded builder behaviour with no recorded wire home.
        if (this.state.title !== undefined) {
            deferred.push({ index: -1, kind: 'title', reason: DEFERRED_REASON });
        }
        if (this.state.footer !== undefined) {
            deferred.push({ index: -1, kind: 'footer', reason: DEFERRED_REASON });
        }
        deferred.push(...compiled.deferred);
        return buildForBuilder(this, compiled.content, deferred);
    }
    async send(jid, options) {
        return sendVia(this.sender, jid, this.build(), options);
    }
}
exports.AIRichBuilder = AIRichBuilder;
/**
 * Fluent native-flow button builder, compiling to the interactive
 * card shape. Reply buttons follow the catalog vector pattern exactly
 * (name `cta`, paramsJson `{"id":...}`); URL buttons use `cta_url`
 * with `{"display_text","url","merchant_url"}` and copy buttons use
 * `cta_copy` with `{"display_text","id","copy_code"}` (D-1697-A).
 */
class ButtonBuilder {
    sender;
    state = { actions: [] };
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret;
    constructor(sender) {
        this.sender = sender;
    }
    setTitle(title) {
        this.state.title = reqText(title, 'title');
        return this;
    }
    setBody(body) {
        this.state.body = reqText(body, 'body');
        return this;
    }
    setFooter(footer) {
        this.state.footer = reqText(footer, 'footer');
        return this;
    }
    setImage(url) {
        this.state.imageUrl = reqUrl(url, 'image');
        return this;
    }
    addReply(label, id) {
        this.pushAction({ kind: 'reply', label: reqLabel(label, 'label'), id: reqIdText(id, 'id') });
        return this;
    }
    addUrl(label, url) {
        this.pushAction({ kind: 'url', label: reqLabel(label, 'label'), url: reqUrl(url, 'url') });
        return this;
    }
    addCopy(label, code) {
        this.pushAction({ kind: 'copy', label: reqLabel(label, 'label'), code: reqIdText(code, 'code') });
        return this;
    }
    pushAction(action) {
        // HB-982 addendum 161: the cap counts unique buttons
        // on the encoder's dedupe key — the encoder keeps
        // the first button per params id (per name+params
        // pair when the params carry no id), so 32 copies
        // of one reply exhausted this cap and the next
        // distinct button was refused although the built
        // message holds one unique entry. A duplicate add
        // collapses here, first copy wins, exactly as the
        // encoder would collapse it.
        const keyOf = (entry) => entry.kind === 'reply'
            ? JSON.stringify(['cta', entry.id])
            : entry.kind === 'url'
                ? JSON.stringify(['cta_url', entry.label, entry.url])
                : JSON.stringify(['cta_copy', entry.code]);
        const key = keyOf(action);
        if (this.state.actions.some((entry) => keyOf(entry) === key)) {
            return;
        }
        if (this.state.actions.length >= exports.MAX_BUILDER_BUTTONS) {
            fail('builder-invalid-input', `a button message carries at most ${exports.MAX_BUILDER_BUTTONS} actions`, {
                what: 'actions'
            });
        }
        this.state.actions.push(action);
    }
    compile() {
        const deferred = [];
        const buttons = [];
        this.state.actions.forEach((action) => {
            if (action.kind === 'reply') {
                buttons.push({ name: 'cta', paramsJson: JSON.stringify({ id: action.id }) });
                return;
            }
            if (action.kind === 'url') {
                // D-1697-A: recorded wire shape; merchant_url defaults to the URL itself.
                buttons.push({
                    name: 'cta_url',
                    paramsJson: JSON.stringify({ display_text: action.label, url: action.url, merchant_url: action.url })
                });
                return;
            }
            // D-1697-A: recorded wire shape; the button id defaults to the copy code.
            buttons.push({
                name: 'cta_copy',
                paramsJson: JSON.stringify({ display_text: action.label, id: action.code, copy_code: action.code })
            });
        });
        if (this.state.imageUrl !== undefined) {
            deferred.push({ index: -1, kind: 'headerImage', reason: DEFERRED_REASON });
        }
        const content = {};
        if (this.state.title !== undefined) {
            content.headerTitle = this.state.title;
        }
        if (this.state.body !== undefined) {
            content.bodyText = this.state.body;
        }
        if (this.state.footer !== undefined) {
            content.footerText = this.state.footer;
        }
        if (buttons.length > 0) {
            content.buttons = buttons;
        }
        if (content.headerTitle === undefined && content.bodyText === undefined && content.buttons === undefined) {
            fail('builder-no-encodable-content', 'a button message needs a title, a body or at least one button');
        }
        return { content, deferred };
    }
    build() {
        const compiled = this.compile();
        const content = { interactive: compiled.content };
        return buildForBuilder(this, content, compiled.deferred);
    }
    /** Compiles this builder into one carousel card (see BuilderCard for the media rule). */
    toCard() {
        const compiled = this.compile();
        const card = { content: compiled.content, deferred: compiled.deferred };
        if (this.state.imageUrl !== undefined) {
            card.imageUrl = this.state.imageUrl;
        }
        return card;
    }
    async send(jid, options) {
        return sendVia(this.sender, jid, this.build(), options);
    }
}
exports.ButtonBuilder = ButtonBuilder;
/**
 * Fluent classic button builder, compiling to the legacy buttons
 * shape. That shape carries only body/footer/buttons, so the recorded
 * title, subtitle and thumbnail facets are deferred per facet.
 */
class ButtonV2Builder {
    sender;
    state = { buttons: [] };
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret;
    constructor(sender) {
        this.sender = sender;
    }
    setTitle(title) {
        this.state.title = reqText(title, 'title');
        return this;
    }
    setSubtitle(subtitle) {
        this.state.subtitle = reqText(subtitle, 'subtitle');
        return this;
    }
    setBody(body) {
        this.state.body = reqText(body, 'body');
        return this;
    }
    setFooter(footer) {
        this.state.footer = reqText(footer, 'footer');
        return this;
    }
    setThumbnail(url) {
        this.state.thumbnailUrl = reqUrl(url, 'thumbnail');
        return this;
    }
    addButton(label, id) {
        const buttonId = reqIdText(id, 'id');
        const displayText = reqLabel(label, 'label');
        // HB-982 addendum 161: the classic encoder dedupes
        // per buttonId (first copy wins) and its cap counts
        // unique ids — a duplicate add collapses here
        // instead of spending the builder cap.
        if (this.state.buttons.some((entry) => entry.buttonId === buttonId)) {
            return this;
        }
        if (this.state.buttons.length >= exports.MAX_BUILDER_BUTTONS) {
            fail('builder-invalid-input', `a classic button message carries at most ${exports.MAX_BUILDER_BUTTONS} buttons`, {
                what: 'buttons'
            });
        }
        this.state.buttons.push({ buttonId, displayText });
        return this;
    }
    build() {
        const bodyText = this.state.body;
        if (bodyText === undefined) {
            fail('builder-invalid-input', 'a classic button message needs a body (setBody) as its content text', { what: 'body' });
        }
        if (this.state.buttons.length === 0) {
            fail('builder-invalid-input', 'a classic button message needs at least one button', { what: 'buttons' });
        }
        const deferred = [];
        if (this.state.title !== undefined) {
            deferred.push({ index: -1, kind: 'title', reason: DEFERRED_REASON });
        }
        if (this.state.subtitle !== undefined) {
            deferred.push({ index: -1, kind: 'subtitle', reason: DEFERRED_REASON });
        }
        if (this.state.thumbnailUrl !== undefined) {
            deferred.push({ index: -1, kind: 'thumbnail', reason: DEFERRED_REASON });
        }
        const buttons = { contentText: bodyText, buttons: this.state.buttons.map((entry) => ({ ...entry })) };
        if (this.state.footer !== undefined) {
            buttons.footerText = this.state.footer;
        }
        const content = { buttons };
        return buildForBuilder(this, content, deferred);
    }
    async send(jid, options) {
        return sendVia(this.sender, jid, this.build(), options);
    }
}
exports.ButtonV2Builder = ButtonV2Builder;
/**
 * Fluent carousel builder, compiling to the interactive shape's
 * carousel field. Cards come from ButtonBuilder.toCard(); per the
 * recorded rule every card must carry an image (or video) header —
 * enforced here at builder level even though the media facet itself
 * is deferred on the wire.
 */
class CarouselBuilder {
    sender;
    state = { cards: [] };
    /** Secret pinned across build()/send() for byte parity (HB-616 addendum 2). */
    pinnedSecret;
    constructor(sender) {
        this.sender = sender;
    }
    setBody(body) {
        this.state.body = reqText(body, 'body');
        return this;
    }
    setFooter(footer) {
        this.state.footer = reqText(footer, 'footer');
        return this;
    }
    addCard(cards) {
        // HB-1004 addendum 31: snapshot the elements before
        // validating and store the snapshot — validating the
        // caller's array and then spreading it let a getter
        // element answer a real card at validation and null
        // at the spread, so build() died with a raw TypeError.
        if (!isArrayValue(cards)) {
            fail('builder-invalid-input', 'addCard needs a non-empty array of cards', { what: 'cards' });
        }
        // HB-1004 addendum 299: the snapshot and validation
        // walks run under one guard — a hostile card (a
        // throwing iterator, element getter or field getter)
        // used to escape raw from addCard. An unreadable
        // card set takes the structured refusal; the
        // builder state is untouched because validated
        // cards are only stored after the whole walk.
        try {
            // HB-982 addendum 14: bounded snapshot — the walk
            // refuses past an examined budget instead of
            // snapshotting, validating and deep-copying every
            // card first.
            // HB-982 addendum 161: the budget counts EXAMINED
            // cards, not the room left — the raw room check
            // refused a snapshot of [duplicate, new] at 31
            // held cards although the unique total is the
            // cap itself. The cap judges the deduplicated
            // additions below, like the encoder's card cap.
            const snapshot = [];
            for (const card of cards) {
                snapshot.push(card);
                if (snapshot.length > exports.MAX_CAROUSEL_CARDS * 64) {
                    fail('builder-invalid-input', `a carousel carries at most ${exports.MAX_CAROUSEL_CARDS} cards`, { what: 'cards' });
                }
            }
            if (snapshot.length === 0) {
                fail('builder-invalid-input', 'addCard needs a non-empty array of cards', { what: 'cards' });
            }
            // HB-1003: validating only `content` let a forged card
            // without `deferred` into the state, where build() spread
            // it into a raw TypeError, and a non-string imageUrl
            // satisfied build()'s media rule by merely being defined.
            // Validate the whole card shape here and store a snapshot
            // copy, so later mutation of the caller's object cannot
            // reintroduce either failure at build() time.
            const validated = [];
            for (const card of snapshot) {
                if (!isRecord(card)) {
                    fail('builder-invalid-input', 'carousel cards must come from ButtonBuilder.toCard()', { what: 'cards' });
                }
                const record = card;
                const rawContent = record['content'];
                if (!isRecord(rawContent)) {
                    fail('builder-invalid-input', 'carousel cards must come from ButtonBuilder.toCard()', { what: 'cards' });
                }
                const rawDeferred = record['deferred'];
                if (!isArrayValue(rawDeferred)) {
                    fail('builder-invalid-input', 'carousel cards must come from ButtonBuilder.toCard(): deferred must be an array', { what: 'cards.deferred' });
                }
                // HB-982 addendum 14: deferred facets per card are a
                // handful by construction; cap the snapshot at the
                // rich-submessage bound instead of accepting 100,000.
                // HB-1003 addendum 1: each entry is shape-validated and
                // snapshotted like the card content beside it — a null
                // or malformed entry used to ride into build() output
                // verbatim, and the caller's live entry object let a
                // post-addCard mutation rewrite the next build.
                const deferred = [];
                for (const entry of rawDeferred) {
                    if (!isRecord(entry)) {
                        fail('builder-invalid-input', 'carousel card deferred entries must be records from ButtonBuilder.toCard()', { what: 'cards.deferred' });
                    }
                    const entryRecord = entry;
                    const entryIndex = entryRecord['index'];
                    const entryKind = entryRecord['kind'];
                    const entryReason = entryRecord['reason'];
                    if (typeof entryIndex !== 'number' ||
                        !Number.isSafeInteger(entryIndex) ||
                        entryIndex < -1 ||
                        typeof entryKind !== 'string' ||
                        entryKind.trim().length === 0 ||
                        entryKind.length > MAX_BUILDER_LABEL_LENGTH ||
                        typeof entryReason !== 'string' ||
                        entryReason.trim().length === 0 ||
                        entryReason.length > MAX_BUILDER_TEXT_LENGTH) {
                        fail('builder-invalid-input', 'carousel card deferred entries need a safe-integer index and non-empty kind/reason strings', { what: 'cards.deferred' });
                    }
                    deferred.push({ index: entryIndex, kind: entryKind, reason: entryReason });
                    if (deferred.length > MAX_CARD_DEFERRED) {
                        fail('builder-invalid-input', `a carousel card carries at most ${MAX_CARD_DEFERRED} deferred facets`, { what: 'cards.deferred' });
                    }
                }
                const stored = {
                    // HB-1004 add. 55: a deep snapshot, not the
                    // caller's live content — mutating the card
                    // after addCard used to rewrite what the next
                    // build() encoded.
                    content: (0, content_js_1.snapshotPlainValue)(rawContent),
                    deferred
                };
                const imageUrl = record['imageUrl'];
                if (imageUrl !== undefined) {
                    stored.imageUrl = reqUrl(imageUrl, 'cards.imageUrl');
                }
                validated.push(stored);
            }
            // HB-795 add. 23: the same card added twice (in one
            // addCard call or across calls) rendered twice in the
            // built carousel. Cards dedupe by structural content
            // — first copy wins. An unkeyable card is never
            // merged with another.
            const cardKeyOf = (card) => {
                try {
                    return JSON.stringify([card.content, card.imageUrl ?? ''], (_key, val) => (val instanceof Uint8Array ? [...val] : val));
                }
                catch {
                    return undefined;
                }
            };
            const seenCards = new Set();
            for (const existing of this.state.cards) {
                const key = cardKeyOf(existing);
                if (key !== undefined) {
                    seenCards.add(key);
                }
            }
            // HB-982 addendum 161: judge the cap on the
            // deduplicated additions before any state
            // mutation — a refused addCard leaves the
            // builder exactly as it was.
            const additions = [];
            for (const card of validated) {
                const key = cardKeyOf(card);
                if (key !== undefined) {
                    if (seenCards.has(key)) {
                        continue;
                    }
                    seenCards.add(key);
                }
                additions.push(card);
            }
            if (this.state.cards.length + additions.length > exports.MAX_CAROUSEL_CARDS) {
                fail('builder-invalid-input', `a carousel carries at most ${exports.MAX_CAROUSEL_CARDS} cards`, { what: 'cards' });
            }
            this.state.cards.push(...additions);
        }
        catch (err) {
            if (isKernelErrorValue(err)) {
                throw err;
            }
            return fail('builder-invalid-input', 'cards could not be read (an accessor threw)', { what: 'cards' });
        }
        return this;
    }
    build() {
        if (this.state.cards.length === 0) {
            fail('builder-invalid-input', 'a carousel needs at least one card', { what: 'cards' });
        }
        const deferred = [];
        const cards = this.state.cards.map((card, index) => {
            if (card.imageUrl === undefined) {
                fail('builder-card-missing-media', 'every carousel card must carry an image or video header (setImage on the card builder)', {
                    cardIndex: index
                });
            }
            deferred.push(...card.deferred);
            // HB-1004 add. 55: hand out a snapshot per build —
            // returning the stored content itself let a caller
            // mutate the built result and rewrite the NEXT
            // build() of the same carousel.
            return (0, content_js_1.snapshotPlainValue)(card.content);
        });
        const interactive = { cards };
        if (this.state.body !== undefined) {
            interactive.bodyText = this.state.body;
        }
        if (this.state.footer !== undefined) {
            interactive.footerText = this.state.footer;
        }
        const content = { interactive };
        return buildForBuilder(this, content, deferred);
    }
    async send(jid, options) {
        return sendVia(this.sender, jid, this.build(), options);
    }
}
exports.CarouselBuilder = CarouselBuilder;
// ---- toolkit ---------------------------------------------------------------------------------
/**
 * Recorded toolkit surface. Its one recorded helper generates a video
 * frame preview with an external media tool that is not part of this
 * tree and whose input/output shape is not recorded in the catalog —
 * DEFERRED: the helper refuses structurally instead of pretending.
 */
exports.Toolkit = {
    getMp4Preview: (_input) => fail('builder-toolkit-deferred', 'video frame preview generation is deferred: it depends on an external media tool outside this tree and no shape for it is recorded in the catalog')
};
/** The recorded builder namespace: one group object over the four builders plus the toolkit. */
exports.MB = {
    AIRich: AIRichBuilder,
    Button: ButtonBuilder,
    ButtonV2: ButtonV2Builder,
    Carousel: CarouselBuilder,
    Toolkit: exports.Toolkit,
    VERSION: exports.MESSAGE_BUILDER_VERSION
};
//# sourceMappingURL=message-builder.js.map