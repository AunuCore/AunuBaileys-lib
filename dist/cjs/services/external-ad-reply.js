"use strict";
// External ad reply builder (HB-978) — LOCAL object surface.
//
// Recorded fact this module implements: a builder that takes ad
// reply options (title, body, thumbnailUrl, sourceUrl, mediaType,
// renderLargerThumbnail, showAdAttribution) and returns the plain
// object `{ contextInfo: { externalAdReply: { ...options } } }`.
// That return shape is the recorded builder contract, and it is
// exactly what this module produces — validated at the boundary.
//
// NOT recorded, and therefore NOT invented here: the protobuf field
// numbers of the external ad reply sub-message inside a message
// context. No proto bytes are built from the returned object by
// this module; a host that carries the object into its own context
// construction owns that step until the numbers are recorded (see
// spec/content-catalog.md, entry HB-978).
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildExternalAdReplyContext = void 0;
const errors_js_1 = require("../kernel/errors.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`content/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const optText = (record, key) => {
    const value = record[key];
    if (value === undefined) {
        return undefined;
    }
    // HB-1018 addendum 16: whitespace-only is empty, and a url
    // field carrying whitespace anywhere is no locator.
    if (typeof value !== 'string' ||
        value.trim().length === 0 ||
        ((key === 'thumbnailUrl' || key === 'sourceUrl') && /\s/.test(value))) {
        fail('invalid-external-ad-reply', `externalAdReply.${key} must be a non-empty string when present`, { field: key });
    }
    return value;
};
const optBool = (record, key) => {
    const value = record[key];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'boolean') {
        fail('invalid-external-ad-reply', `externalAdReply.${key} must be a boolean when present`, { field: key });
    }
    return value;
};
/**
 * Build the recorded ad reply context object from caller options.
 * Only the fields the caller actually supplied are carried — the
 * builder never defaults a field the caller did not ask for — and
 * an options object with no field at all is refused, because an
 * empty ad reply card is a caller bug, not a card.
 */
const buildExternalAdReplyContext = (options) => {
    if (!isRecord(options)) {
        fail('invalid-external-ad-reply', 'externalAdReply options must be an object');
    }
    const record = options;
    const adReply = {};
    const title = optText(record, 'title');
    if (title !== undefined) {
        adReply.title = title;
    }
    const body = optText(record, 'body');
    if (body !== undefined) {
        adReply.body = body;
    }
    const thumbnailUrl = optText(record, 'thumbnailUrl');
    if (thumbnailUrl !== undefined) {
        adReply.thumbnailUrl = thumbnailUrl;
    }
    const sourceUrl = optText(record, 'sourceUrl');
    if (sourceUrl !== undefined) {
        adReply.sourceUrl = sourceUrl;
    }
    const mediaType = record['mediaType'];
    if (mediaType !== undefined) {
        if (typeof mediaType !== 'number' || !Number.isSafeInteger(mediaType) || mediaType < 0) {
            fail('invalid-external-ad-reply', 'externalAdReply.mediaType must be a non-negative integer when present', { field: 'mediaType' });
        }
        adReply.mediaType = mediaType;
    }
    const renderLargerThumbnail = optBool(record, 'renderLargerThumbnail');
    if (renderLargerThumbnail !== undefined) {
        adReply.renderLargerThumbnail = renderLargerThumbnail;
    }
    const showAdAttribution = optBool(record, 'showAdAttribution');
    if (showAdAttribution !== undefined) {
        adReply.showAdAttribution = showAdAttribution;
    }
    if (Object.keys(adReply).length === 0) {
        fail('invalid-external-ad-reply', 'externalAdReply needs at least one of title, body, thumbnailUrl, sourceUrl, mediaType, renderLargerThumbnail, showAdAttribution');
    }
    return { contextInfo: { externalAdReply: adReply } };
};
exports.buildExternalAdReplyContext = buildExternalAdReplyContext;
//# sourceMappingURL=external-ad-reply.js.map