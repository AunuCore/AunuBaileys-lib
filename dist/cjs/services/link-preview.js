"use strict";
// Social link preview builder + videoEndCard facet
// (spec/catalog-fragments/p2-nativeflow.md, entry B; D-1481-J).
//
// The link preview is a sub-feature of the extended-text shape that
// already lives in the catalog: text, matchedText (the previewed URL),
// title, description and jpegThumbnail ride the ONE shared encoder in
// message-proto.ts, so a built preview and a relayed one cannot
// diverge (invariant D).
//
// PARTIAL, written: the `videoEndCard` facet is recorded by name only
// — no wire field number or sub-shape for it is recorded anywhere in
// this tree's spec. It is therefore validated for presence and
// reported in the result's `deferred` list, never encoded with an
// invented field and never dropped silently.
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildSocialPreview = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const message_proto_js_1 = require("./message-proto.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`content/${code}`, message, context);
};
const VIDEO_END_CARD_DEFERRED_REASON = 'the videoEndCard facet is recorded by name only; no wire field or sub-shape for it is recorded in spec/content-catalog.md, so encoding it would require inventing wire fields';
const isRecord = (value) => {
    // HB-1004 addendum 175: Array.isArray on a revoked
    // proxy throws — an unreadable value is not a record.
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 282: the shape probes themselves
// throw on a revoked proxy — a value that cannot answer
// its own shape is simply not that shape, so the
// structured verdict speaks instead of the raw
// TypeError (the addendum 234/236 discipline this
// surface had not taken).
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// fix2292 (HB-729 addendum 63): bytes carrying a definitive
// refusal field — acknowledged:false or a present,
// non-empty error/errors — state their own failure, so a
// lawful thumbnail riding beside it must not build a
// preview as success. This is the ack judgement of
// fix2136/2137 applied to the thumbnail byte surface. A
// throwing accessor is unreadable, hence refused, never a
// raw escape.
const hasDefinitiveRefusal = (value) => {
    try {
        if (value === null || typeof value !== 'object') {
            return false;
        }
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        if (Boolean(error) && !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record['errors'];
        return Boolean(errors) && !(isArrayValue(errors) && errors.length === 0);
    }
    catch {
        return true;
    }
};
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
/**
 * HB-729 addendum 18: a typo'd input key (`titel`) was
 * silently dropped — keys outside the recorded set
 * refuse at the boundary, the rejectUnknownThemeKeys
 * discipline.
 */
const SOCIAL_PREVIEW_KEYS = new Set(['text', 'url', 'title', 'description', 'jpegThumbnail', 'videoEndCard']);
const rejectUnknownPreviewKeys = (record) => {
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail('social-preview-invalid-input', 'social preview input could not be read (an accessor threw)');
    }
    for (const key of keys) {
        if (!SOCIAL_PREVIEW_KEYS.has(key)) {
            // HB-982 addendum 180: the unrecognised key
            // echoes capped at 512 well-formed code
            // units, in the message and the context.
            const echoedKey = (0, safe_render_js_1.sliceWellFormed)(key, 512);
            fail('social-preview-invalid-input', `social preview input received an unrecognised key: ${echoedKey}`, { key: echoedKey });
        }
    }
};
// HB-1018 addenda 20/25: a locator carries no whitespace and no
// C0/DEL control anywhere — new URL silently strips tabs/newlines
// and trims padding, so a padded or control-bearing url used to
// pass parsing and ride verbatim into matchedText. Display text
// (text/title/description) keeps its spaces.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** HB-982 addendum 42: preview text/title/description and locator caps — 1.000.000-char fields built a 5 MB proto whole. */
const MAX_PREVIEW_TEXT_LENGTH = 65_536;
const MAX_PREVIEW_LOCATOR_LENGTH = 8192;
/** HB-982 addendum 42: largest preview thumbnail accepted (genuine thumbnails are a few kilobytes). */
const MAX_PREVIEW_THUMBNAIL_BYTES = 1024 * 1024;
// HB-1004 addendum 137: a throwing input getter takes the
// structured invalid-input refusal, never a raw escape.
const hostRead = (read, what) => {
    try {
        return read();
    }
    catch (error) {
        // HB-1004 addendum 282: the KernelError probe is
        // guarded — a getter throwing a revoked proxy
        // made the bare instanceof throw a fresh raw
        // TypeError in place of the structured verdict.
        if (isKernelError(error)) {
            throw error;
        }
        return fail('social-preview-invalid-input', `${what} could not be read (an accessor threw)`, { what });
    }
};
const reqText = (value, what, locator = false) => {
    // HB-1018 addendum 16: whitespace-only text/title/
    // description is empty, like '' already was.
    // HB-1018 addendum 39: display text refuses the
    // control/C1/bidi/zero-width class too; locators refuse
    // whitespace on top of it.
    if (typeof value !== 'string' ||
        value.length > (locator ? MAX_PREVIEW_LOCATOR_LENGTH : MAX_PREVIEW_TEXT_LENGTH) ||
        value.trim().length === 0 ||
        /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) ||
        (locator && CONTROL_OR_SPACE.test(value))) {
        fail('social-preview-invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
const optText = (value, what) => (value === undefined ? undefined : reqText(value, what));
/**
 * Build a social link preview as an extended-text content value: the
 * URL becomes the shape's matchedText, the recorded preview fields
 * map one to one, and a supplied videoEndCard is reported deferred.
 */
const buildSocialPreview = (input) => {
    if (!isRecord(input)) {
        return fail('social-preview-invalid-input', 'social preview input must be an object');
    }
    const record = input;
    rejectUnknownPreviewKeys(record);
    const text = reqText(hostRead(() => record['text'], 'socialPreview.text'), 'socialPreview.text');
    const url = reqText(hostRead(() => record['url'], 'socialPreview.url'), 'socialPreview.url', true);
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        return fail('social-preview-invalid-input', 'socialPreview.url must be a valid http(s) URL', { what: 'socialPreview.url' });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fail('social-preview-invalid-input', 'socialPreview.url must be a valid http(s) URL', { what: 'socialPreview.url' });
    }
    // HB-878 addendum 20: embedded credentials are refused
    // like the scheme — a userinfo url rode verbatim into
    // matchedText, publishing the credentials with the
    // preview.
    if (parsed.username.length > 0 || parsed.password.length > 0) {
        return fail('social-preview-invalid-input', 'socialPreview.url must not carry credentials', { what: 'socialPreview.url' });
    }
    const extended = { text, matchedText: url };
    const title = optText(hostRead(() => record['title'], 'socialPreview.title'), 'socialPreview.title');
    if (title !== undefined) {
        extended.title = title;
    }
    const description = optText(hostRead(() => record['description'], 'socialPreview.description'), 'socialPreview.description');
    if (description !== undefined) {
        extended.description = description;
    }
    // HB-1004 addendum 17: snapshot the thumbnail exactly once
    // (and copy it) — validating one read and assigning a later
    // one let a getter swap in an empty buffer that failed
    // downstream with a different code than the plain control.
    const jpegThumbnail = hostRead(() => record['jpegThumbnail'], 'socialPreview.jpegThumbnail');
    if (jpegThumbnail !== undefined) {
        if (!isBytes(jpegThumbnail)) {
            return fail('social-preview-invalid-input', 'socialPreview.jpegThumbnail must be a non-empty Uint8Array', {
                what: 'socialPreview.jpegThumbnail'
            });
        }
        // fix2292 (HB-729 addendum 63): thumbnail bytes
        // carrying a definitive refusal field state their
        // own failure — no preview is built from material
        // declared failed, the same invalid-input verdict an
        // error-only thumbnail already earns. The judgement
        // stands before the intrinsic copy would shed it.
        if (hasDefinitiveRefusal(jpegThumbnail)) {
            return fail('social-preview-invalid-input', 'socialPreview.jpegThumbnail carried a definitive refusal', {
                what: 'socialPreview.jpegThumbnail'
            });
        }
        // HB-982 addendum 124: the intrinsic length is
        // judged BEFORE the copy — a 64 MiB thumbnail
        // used to be copied whole ahead of its 1 MiB
        // verdict.
        const thumbnailLength = (0, safe_render_js_1.intrinsicByteLength)(jpegThumbnail);
        if (thumbnailLength <= 0) {
            return fail('social-preview-invalid-input', 'socialPreview.jpegThumbnail must be a non-empty Uint8Array', {
                what: 'socialPreview.jpegThumbnail'
            });
        }
        if (thumbnailLength > MAX_PREVIEW_THUMBNAIL_BYTES) {
            return fail('social-preview-invalid-input', 'socialPreview.jpegThumbnail exceeds the thumbnail byte cap', {
                what: 'socialPreview.jpegThumbnail'
            });
        }
        // HB-1004 addendum 177: snapshot through the
        // intrinsic copy, like the chats surface (addendum
        // 151) — a Proxy-wrapped thumbnail passed instanceof
        // and then threw a raw TypeError from the plain
        // length read.
        const thumbnailCopy = (0, safe_render_js_1.copyIntrinsicBytes)(jpegThumbnail);
        if (thumbnailCopy.length !== thumbnailLength) {
            return fail('social-preview-invalid-input', 'socialPreview.jpegThumbnail must be a non-empty Uint8Array', {
                what: 'socialPreview.jpegThumbnail'
            });
        }
        extended.jpegThumbnail = thumbnailCopy;
    }
    const deferred = [];
    const videoEndCard = hostRead(() => record['videoEndCard'], 'socialPreview.videoEndCard');
    if (videoEndCard !== undefined && videoEndCard !== null) {
        deferred.push({ kind: 'videoEndCard', reason: VIDEO_END_CARD_DEFERRED_REASON });
    }
    const content = { extendedText: extended };
    return { content, protoBytes: (0, message_proto_js_1.buildMessageProto)(content), deferred };
};
exports.buildSocialPreview = buildSocialPreview;
//# sourceMappingURL=link-preview.js.map