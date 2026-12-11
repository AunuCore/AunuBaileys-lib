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
const message_proto_js_1 = require("./message-proto.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`content/${code}`, message, context);
};
const VIDEO_END_CARD_DEFERRED_REASON = 'the videoEndCard facet is recorded by name only; no wire field or sub-shape for it is recorded in spec/content-catalog.md, so encoding it would require inventing wire fields';
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
// HB-1018 addenda 20/25: a locator carries no whitespace and no
// C0/DEL control anywhere — new URL silently strips tabs/newlines
// and trims padding, so a padded or control-bearing url used to
// pass parsing and ride verbatim into matchedText. Display text
// (text/title/description) keeps its spaces.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const reqText = (value, what, locator = false) => {
    // HB-1018 addendum 16: whitespace-only text/title/
    // description is empty, like '' already was.
    if (typeof value !== 'string' ||
        value.trim().length === 0 ||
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
    const text = reqText(record['text'], 'socialPreview.text');
    const url = reqText(record['url'], 'socialPreview.url', true);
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
    const extended = { text, matchedText: url };
    const title = optText(record['title'], 'socialPreview.title');
    if (title !== undefined) {
        extended.title = title;
    }
    const description = optText(record['description'], 'socialPreview.description');
    if (description !== undefined) {
        extended.description = description;
    }
    // HB-1004 addendum 17: snapshot the thumbnail exactly once
    // (and copy it) — validating one read and assigning a later
    // one let a getter swap in an empty buffer that failed
    // downstream with a different code than the plain control.
    const jpegThumbnail = record['jpegThumbnail'];
    if (jpegThumbnail !== undefined) {
        if (!(jpegThumbnail instanceof Uint8Array) || jpegThumbnail.length === 0) {
            return fail('social-preview-invalid-input', 'socialPreview.jpegThumbnail must be a non-empty Uint8Array', {
                what: 'socialPreview.jpegThumbnail'
            });
        }
        extended.jpegThumbnail = new Uint8Array(jpegThumbnail);
    }
    const deferred = [];
    const videoEndCard = record['videoEndCard'];
    if (videoEndCard !== undefined && videoEndCard !== null) {
        deferred.push({ kind: 'videoEndCard', reason: VIDEO_END_CARD_DEFERRED_REASON });
    }
    const content = { extendedText: extended };
    return { content, protoBytes: (0, message_proto_js_1.buildMessageProto)(content), deferred };
};
exports.buildSocialPreview = buildSocialPreview;
//# sourceMappingURL=link-preview.js.map