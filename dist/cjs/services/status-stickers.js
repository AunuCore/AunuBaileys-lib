"use strict";
// Status/music stickers and the music host allowlist (D-1481-E).
//
// Recorded facts (spec fragment spec/catalog-fragments/p2-stickers.md,
// written before this code): the constructor names buildMusicMessage,
// musicSticker, channelSticker, link/location/messageSticker, and an
// isMusicHostAllowed host-allowlist check exist on the recorded
// surface. NOT recorded: any carrier field, sub-message layout, cap,
// or vector for the constructors, and the CONTENTS of the default
// host allowlist.
//
// Consequences, per constructor, individually:
//   - caller input is validated at the boundary with structured
//     errors (bounded text, sanitized numbers, complete message keys,
//     earth-range coordinates), then the constructor refuses with
//     'content/sticker-constructor-deferred' naming that one
//     constructor — no bytes are ever produced from invented fields;
//   - the allowlist check itself is pure local logic and IS built:
//     the url is parsed first and only the parsed hostname is matched
//     (the parseMediaHost discipline from services/media.ts). The
//     default allowlist contents are unrecorded, so the check is
//     fail-closed: without a caller-supplied allowlist no host passes.
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildMessageSticker = exports.buildLocationSticker = exports.buildLinkSticker = exports.buildChannelSticker = exports.buildMusicSticker = exports.buildMusicMessage = exports.isMusicHostAllowed = exports.parseMusicUrlHost = exports.buildMusicAllowlist = exports.isDeferredStickerConstructor = exports.listDeferredStickerConstructors = exports.MAX_MUSIC_ALLOWED_HOSTS = exports.MUSIC_ALLOWLIST_DEFERRED_REASON = exports.STICKER_CONSTRUCTOR_DEFERRED_REASON = void 0;
const errors_js_1 = require("../kernel/errors.js");
// ---- errors and bounds -------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`content/${code}`, message, context);
};
exports.STICKER_CONSTRUCTOR_DEFERRED_REASON = 'wire shape not recorded in recon-1481 (family D-1481-E); encoding would require inventing wire fields';
exports.MUSIC_ALLOWLIST_DEFERRED_REASON = 'default music host allowlist contents not recorded in recon-1481 (family D-1481-E); the check is fail-closed without a caller-supplied allowlist';
const MAX_STICKER_TEXT_LENGTH = 65536;
/** Bounded collections (invariant A): a caller-supplied allowlist carries an explicit cap like every other list in the tree. */
exports.MAX_MUSIC_ALLOWED_HOSTS = 64;
const STICKER_CONSTRUCTOR_KINDS = [
    'music-message',
    'music-sticker',
    'channel-sticker',
    'link-sticker',
    'location-sticker',
    'message-sticker'
];
/** Every deferred constructor in this family, one entry per constructor — never lumped into a single family-wide entry. */
const listDeferredStickerConstructors = () => STICKER_CONSTRUCTOR_KINDS.map((kind) => ({ kind, status: 'deferred', reason: exports.STICKER_CONSTRUCTOR_DEFERRED_REASON }));
exports.listDeferredStickerConstructors = listDeferredStickerConstructors;
const isDeferredStickerConstructor = (kind) => STICKER_CONSTRUCTOR_KINDS.includes(kind);
exports.isDeferredStickerConstructor = isDeferredStickerConstructor;
const deferred = (kind) => {
    return fail('sticker-constructor-deferred', `the "${kind}" constructor is deferred: ${exports.STICKER_CONSTRUCTOR_DEFERRED_REASON}`, {
        constructor: kind,
        reason: exports.STICKER_CONSTRUCTOR_DEFERRED_REASON
    });
};
// ---- input guards ----------------------------------------------------------------
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const reqRecord = (value, kind, what) => {
    if (!isRecord(value)) {
        fail('sticker-invalid-input', `${what} must be an object`, { constructor: kind, what });
    }
    return value;
};
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// trim check alone let them ride into identifiers, locators and
// text fields verbatim. Identifier/locator fields additionally
// carry no whitespace; display text keeps its spaces.
const CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const reqText = (value, kind, what, identifier = false) => {
    // HB-1018 addendum 15: whitespace-only is empty, so a blank
    // input earns invalid-input instead of the deferred verdict.
    if (typeof value !== 'string' ||
        value.trim().length === 0 ||
        CONTROL.test(value) ||
        (identifier && CONTROL_OR_SPACE.test(value))) {
        fail('sticker-invalid-input', `${what} must be a non-empty string`, { constructor: kind, what });
    }
    if (value.length > MAX_STICKER_TEXT_LENGTH) {
        fail('sticker-invalid-input', `${what} exceeds the ${MAX_STICKER_TEXT_LENGTH}-character cap`, {
            constructor: kind,
            what,
            length: value.length
        });
    }
    return value;
};
const optText = (value, kind, what) => {
    if (value === undefined) {
        return;
    }
    reqText(value, kind, what);
};
const optNonNegativeInt = (value, kind, what) => {
    if (value === undefined) {
        return;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('sticker-invalid-input', `${what} must be a finite non-negative safe integer when present`, { constructor: kind, what });
    }
};
const reqCoordinate = (value, kind, what, min, max) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        fail('sticker-invalid-input', `${what} must be a finite number in ${min}..${max}`, { constructor: kind, what });
    }
};
const reqMessageKey = (value, kind, what) => {
    const record = reqRecord(value, kind, what);
    // HB-1004 addendum 68: pin every field exactly once —
    // re-reading chat/id/participant for each check let a getter
    // answer a clean identifier first and a control-bearing one
    // (HB-1018 addendum 25) at the next read.
    const chat = record['chat'];
    const id = record['id'];
    const fromMe = record['fromMe'];
    const participant = record['participant'];
    const isIdentifier = (field) => typeof field === 'string' && field.length > 0 && !CONTROL_OR_SPACE.test(field);
    if (!isIdentifier(chat) || !isIdentifier(id)) {
        fail('sticker-invalid-input', `${what} needs a complete key: non-empty chat and id strings`, { constructor: kind, what });
    }
    if (fromMe !== undefined && typeof fromMe !== 'boolean') {
        fail('sticker-invalid-input', `${what}.fromMe must be a boolean when present`, { constructor: kind, what });
    }
    if (participant !== undefined && !isIdentifier(participant)) {
        fail('sticker-invalid-input', `${what}.participant must be a non-empty string when present`, { constructor: kind, what });
    }
};
// ---- music host allowlist ----------------------------------------------------------
/**
 * Parse a bare allowlist hostname entry exactly the way the media
 * layer parses a caller-supplied host: build the URL first and
 * require the parsed hostname to be the input itself, so an entry
 * carrying URL metacharacters ('#', '@', a port, a path) is rejected
 * instead of being string-matched as a hostname it is not.
 */
const parseAllowlistHost = (raw) => {
    if (typeof raw !== 'string' || raw.length === 0) {
        fail('music-invalid-allowlist', 'allowlist entries must be plain hostnames', { host: String(raw) });
    }
    let parsed;
    try {
        parsed = new URL(`https://${raw}`);
    }
    catch {
        return fail('music-invalid-allowlist', 'allowlist entries must be plain hostnames', { host: raw });
    }
    if (parsed.hostname !== raw.toLowerCase() ||
        parsed.username.length > 0 ||
        parsed.password.length > 0 ||
        parsed.port.length > 0 ||
        parsed.search.length > 0 ||
        parsed.hash.length > 0 ||
        parsed.pathname !== '/') {
        fail('music-invalid-allowlist', 'allowlist entries must be plain hostnames without URL metacharacters', { host: raw });
    }
    return parsed.hostname;
};
/** Validate and normalise a caller-supplied allowlist: 1..MAX entries of plain hostnames, deduplicated. */
const buildMusicAllowlist = (hosts) => {
    // HB-982 addendum 18: the cap is checked on the pinned length
    // before any element is read, and the snapshot is taken by
    // index under that cap — spreading first materialised a
    // caller-sized array whole (HB-1004 addendum 45's Proxy
    // concern is met by the index bound: at most the pinned,
    // in-cap count is ever read, however the iterator answers).
    const count = Array.isArray(hosts) ? hosts.length : -1;
    if (count < 1 || count > exports.MAX_MUSIC_ALLOWED_HOSTS) {
        fail('music-invalid-allowlist', `a music allowlist must hold 1..${exports.MAX_MUSIC_ALLOWED_HOSTS} hostnames`, { count });
    }
    const snapshot = [];
    for (let index = 0; index < count; index += 1) {
        snapshot.push(hosts[index]);
    }
    const seen = new Set();
    for (const entry of snapshot) {
        seen.add(parseAllowlistHost(entry));
    }
    return [...seen];
};
exports.buildMusicAllowlist = buildMusicAllowlist;
/**
 * Parse a music url first and return the hostname a fetch/render
 * would actually reach. Only https, no embedded credentials: the
 * allowlist decision is made on this parsed hostname, never on the
 * raw string (a string can end in an allowlisted suffix while its
 * parse reaches a different host entirely).
 */
const parseMusicUrlHost = (rawUrl) => {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
        fail('music-invalid-url', 'a music url must be a non-empty string', {});
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        return fail('music-invalid-url', 'a music url must be a valid URL', { url: rawUrl });
    }
    if (parsed.protocol !== 'https:') {
        fail('music-invalid-url', 'a music url must use https', { scheme: parsed.protocol });
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
        fail('music-invalid-url', 'a music url must not carry credentials', {});
    }
    // HB-878 addendum 7: an explicit non-default port is refused
    // too — the allowlist decision is hostname-only, so an
    // allowlisted host on an arbitrary port passed verbatim, while
    // parseAllowlistHost above already refuses a ported allowlist
    // ENTRY in this same file. (The URL parser normalises the
    // default https port away, so any surviving port is
    // non-default.)
    if (parsed.port.length > 0) {
        fail('music-invalid-url', 'a music url must not carry a non-default port', { port: parsed.port });
    }
    if (parsed.hostname.length === 0) {
        fail('music-invalid-url', 'a music url must carry a hostname', {});
    }
    return parsed.hostname;
};
exports.parseMusicUrlHost = parseMusicUrlHost;
/**
 * The recorded allowlist check. Fail-closed: the default allowlist
 * contents are not recorded, so with no caller-supplied allowlist no
 * host is allowed. A malformed url is simply not allowed (this is a
 * predicate); callers that need the reason use parseMusicUrlHost.
 * Matching is exact hostname or a subdomain of an allowlist entry —
 * 'evil-example.test' does not match the entry 'example.test'.
 */
const isMusicHostAllowed = (rawUrl, allowedHosts) => {
    // HB-836: a null allowlist reads as "no allowlist" (fail
    // closed, per the contract above) — it used to throw a raw
    // TypeError reading .length.
    if (!allowedHosts || allowedHosts.length === 0) {
        return false;
    }
    let allowlist;
    try {
        allowlist = (0, exports.buildMusicAllowlist)(allowedHosts);
    }
    catch {
        return false;
    }
    let hostname;
    try {
        hostname = (0, exports.parseMusicUrlHost)(rawUrl);
    }
    catch {
        return false;
    }
    return allowlist.some((entry) => hostname === entry || hostname.endsWith(`.${entry}`));
};
exports.isMusicHostAllowed = isMusicHostAllowed;
/** Structured variant of the allowlist check for builders: a disallowed host is a rejection, not a silent drop. */
const requireMusicHostAllowed = (rawUrl, kind, allowedHosts) => {
    const hostname = (0, exports.parseMusicUrlHost)(rawUrl);
    if (allowedHosts !== undefined && !(0, exports.isMusicHostAllowed)(rawUrl, allowedHosts)) {
        fail('music-host-not-allowed', `music host "${hostname}" is outside the caller-supplied allowlist`, { constructor: kind, host: hostname });
    }
};
const validateMusicTrack = (value, kind, what, allowedHosts) => {
    const record = reqRecord(value, kind, what);
    reqText(record['title'], kind, `${what}.title`);
    optText(record['artist'], kind, `${what}.artist`);
    reqText(record['url'], kind, `${what}.url`);
    requireMusicHostAllowed(record['url'], kind, allowedHosts);
    optNonNegativeInt(record['durationSeconds'], kind, `${what}.durationSeconds`);
};
// ---- builders: validate, then deferred refusal, per constructor ---------------------
const buildMusicMessage = (input, options = {}) => {
    const kind = 'music-message';
    // HB-817: the options argument is validated at the boundary —
    // null used to throw a raw TypeError reading .allowedHosts
    // (the default only covers undefined).
    if (options === null || typeof options !== 'object') {
        fail('sticker-invalid-input', 'music options must be an object when present', { constructor: kind, what: 'options' });
    }
    validateMusicTrack(input, kind, 'music', options.allowedHosts);
    return deferred(kind);
};
exports.buildMusicMessage = buildMusicMessage;
const buildMusicSticker = (input, options = {}) => {
    const kind = 'music-sticker';
    // HB-817: same options guard as buildMusicMessage.
    if (options === null || typeof options !== 'object') {
        fail('sticker-invalid-input', 'music options must be an object when present', { constructor: kind, what: 'options' });
    }
    const record = reqRecord(input, kind, 'musicSticker');
    reqText(record['stickerRef'], kind, 'musicSticker.stickerRef', true);
    validateMusicTrack(record['music'], kind, 'musicSticker.music', options.allowedHosts);
    return deferred(kind);
};
exports.buildMusicSticker = buildMusicSticker;
const buildChannelSticker = (input) => {
    const kind = 'channel-sticker';
    const record = reqRecord(input, kind, 'channelSticker');
    reqText(record['stickerRef'], kind, 'channelSticker.stickerRef', true);
    reqText(record['channelId'], kind, 'channelSticker.channelId', true);
    return deferred(kind);
};
exports.buildChannelSticker = buildChannelSticker;
const buildLinkSticker = (input) => {
    const kind = 'link-sticker';
    const record = reqRecord(input, kind, 'linkSticker');
    reqText(record['stickerRef'], kind, 'linkSticker.stickerRef', true);
    reqText(record['url'], kind, 'linkSticker.url');
    (0, exports.parseMusicUrlHost)(record['url']);
    return deferred(kind);
};
exports.buildLinkSticker = buildLinkSticker;
const buildLocationSticker = (input) => {
    const kind = 'location-sticker';
    const record = reqRecord(input, kind, 'locationSticker');
    reqText(record['stickerRef'], kind, 'locationSticker.stickerRef', true);
    reqCoordinate(record['latitude'], kind, 'locationSticker.latitude', -90, 90);
    reqCoordinate(record['longitude'], kind, 'locationSticker.longitude', -180, 180);
    optText(record['name'], kind, 'locationSticker.name');
    return deferred(kind);
};
exports.buildLocationSticker = buildLocationSticker;
const buildMessageSticker = (input) => {
    const kind = 'message-sticker';
    const record = reqRecord(input, kind, 'messageSticker');
    reqText(record['stickerRef'], kind, 'messageSticker.stickerRef', true);
    reqMessageKey(record['messageKey'], kind, 'messageSticker.messageKey');
    return deferred(kind);
};
exports.buildMessageSticker = buildMessageSticker;
//# sourceMappingURL=status-stickers.js.map