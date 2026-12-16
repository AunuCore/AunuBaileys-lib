"use strict";
// JID parsing and construction.
//
// A JID is `user@server`, optionally with a device suffix on the user part
// (`user:device@server`). Four servers carry addressing-domain semantics
// for the compact AD_JID wire form; the domain type byte values below are
// wire constants (see spec/wire-codec.md).
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseServerAddress = exports.isJid = exports.formatJid = exports.parseJid = exports.serverForDomainType = exports.JID_DOMAIN = void 0;
const errors_js_1 = require("../errors.js");
/** Addressing domains for the compact JID wire form. */
// Frozen (HB-988 addendum 4): `as const` is type-level only, and the
// decoder reads these values live — one host mutation used to break
// AD_JID decoding for a whole domain process-wide.
exports.JID_DOMAIN = Object.freeze({
    WHATSAPP: 0,
    LID: 1,
    HOSTED: 128,
    HOSTED_LID: 129
});
const SERVER_TO_DOMAIN = {
    's.whatsapp.net': exports.JID_DOMAIN.WHATSAPP,
    lid: exports.JID_DOMAIN.LID,
    hosted: exports.JID_DOMAIN.HOSTED,
    'hosted.lid': exports.JID_DOMAIN.HOSTED_LID
};
const DOMAIN_TO_SERVER = {
    [exports.JID_DOMAIN.WHATSAPP]: 's.whatsapp.net',
    [exports.JID_DOMAIN.LID]: 'lid',
    [exports.JID_DOMAIN.HOSTED]: 'hosted',
    [exports.JID_DOMAIN.HOSTED_LID]: 'hosted.lid'
};
/** Server implied by a wire domain type byte; unknown types fall back to the default user server. */
const serverForDomainType = (domainType) => {
    return DOMAIN_TO_SERVER[domainType] ?? 's.whatsapp.net';
};
exports.serverForDomainType = serverForDomainType;
/** Parse a JID string. Returns undefined when the string is not JID-shaped. */
const parseJid = (value) => {
    if (typeof value !== 'string') {
        return undefined;
    }
    const at = value.lastIndexOf('@');
    if (at <= 0 || at === value.length - 1) {
        return undefined;
    }
    const userPart = value.slice(0, at);
    const server = value.slice(at + 1);
    // HB-1018: whitespace anywhere in either part is not an
    // address — a whitespace-only user part (' @s.whatsapp.net')
    // classified as a real user and became a ghost peer on the
    // receive path. No legitimate user or server part carries
    // whitespace, so every caller is safe under this rejection.
    // Addendum 19: the same for C0/DEL controls, which are not
    // whitespace — '628111\u0001@s.whatsapp.net' parsed as a real
    // user and every identifier guard downstream inherited it.
    if (!server || userPart.includes('@') || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(userPart) || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(server)) {
        return undefined;
    }
    let user = userPart;
    let device;
    const colon = userPart.lastIndexOf(':');
    if (colon > 0) {
        const deviceText = userPart.slice(colon + 1);
        if (/^\d+$/.test(deviceText)) {
            device = Number(deviceText);
            // A digit string long enough to lose integer precision is not a
            // device index this protocol can represent; reject the whole
            // string instead of leaking an unsanitised number downstream.
            if (!Number.isSafeInteger(device)) {
                return undefined;
            }
            user = userPart.slice(0, colon);
        }
    }
    if (!user && device === undefined) {
        return undefined;
    }
    const domainType = SERVER_TO_DOMAIN[server] ?? exports.JID_DOMAIN.WHATSAPP;
    const parsed = { user, server, domainType };
    if (device !== undefined) {
        parsed.device = device;
    }
    return parsed;
};
exports.parseJid = parseJid;
/** Build the canonical string form of a JID. */
const formatJid = (user, server, device) => {
    if (typeof user !== 'string' || typeof server !== 'string' || server.length === 0) {
        throw new errors_js_1.CodecError('invalid-jid', 'a JID requires a string user part and a non-empty string server part', {
            user: typeof user,
            server: typeof server
        });
    }
    // The widest wire device field is a uint16 (FB / interop forms); a
    // device outside that range cannot be represented and must not be
    // stringified into a corrupt address.
    if (device !== undefined && (!Number.isInteger(device) || device < 0 || device > 0xffff)) {
        // HB-1004 addendum 257: String(device) threw raw for a
        // revoked or null-prototype device value, replacing
        // this structured refusal; render defensively and
        // keep the unrenderable value out of the context.
        throw new errors_js_1.CodecError('invalid-jid-device', `JID device index ${(0, errors_js_1.safeStringify)(device)} is outside the representable range 0..65535`, {
            device: typeof device === 'number' ? device : (0, errors_js_1.safeStringify)(device)
        });
    }
    return device === undefined ? `${user}@${server}` : `${user}:${device}@${server}`;
};
exports.formatJid = formatJid;
/** True when the value parses as a JID. */
const isJid = (value) => (0, exports.parseJid)(value) !== undefined;
exports.isJid = isJid;
/**
 * Servers that carry a bare server address: the server domain
 * itself naming the server rather than any account on it. The
 * recorded wire form is a JID pair with an empty user
 * (fa 00 <server token>; spec/wire-codec.md) — HB-1035
 * addendum 32, correcting addendum 14's plain-token reading.
 * Inbound JID pairs with an empty user decode to the
 * '@'-prefixed spelling ('@s.whatsapp.net'), which this
 * predicate recognises so the encoder and the ack/address
 * bindings treat both spellings as the one server address.
 * parseJid deliberately keeps rejecting the empty user so
 * identity paths never classify a server address as a peer.
 */
const SERVER_ADDRESS_SERVERS = new Set(['s.whatsapp.net', 'g.us']);
/** The server named by a bare server address ('@s.whatsapp.net' → 's.whatsapp.net'), or undefined when the value is not one. */
const parseServerAddress = (value) => {
    if (typeof value !== 'string' || !value.startsWith('@')) {
        return undefined;
    }
    const server = value.slice(1);
    return SERVER_ADDRESS_SERVERS.has(server) ? server : undefined;
};
exports.parseServerAddress = parseServerAddress;
//# sourceMappingURL=jid.js.map