"use strict";
// ClientPayload composition for the final handshake flight.
//
// Only the fields recorded in spec/noise-session.md Bagian 6 are composed
// here: username = 1, passive = 2, userAgent = 3, webInfo = 5. Inside
// userAgent, the subfields recorded by the proto inventory
// (UserAgentData in src/kernel/session/proto.ts) are composed:
// platform = 1, appVersion = 2, mcc = 3, mnc = 4, osVersion = 5,
// manufacturer = 6, device = 7, osBuildNumber = 8; inside webInfo,
// webSubPlatform = 1. The full payload layout beyond those recorded
// fields is a verification debt in that spec, so this composer invents
// nothing: every value comes from the caller's options or from the
// loaded credentials, and anything not supplied is omitted from the
// wire form entirely rather than filled with a made-up default.
Object.defineProperty(exports, "__esModule", { value: true });
exports.composeClientPayload = void 0;
const errors_js_1 = require("../kernel/errors.js");
const requireVersionPart = (value, label) => {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
        throw new errors_js_1.SessionError('bad-client-payload-options', `appVersion.${label} must be an integer in [0, 4294967295], got ${String(value)}`);
    }
    return value;
};
const requireNonNegativeInt = (value, label) => {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
        throw new errors_js_1.SessionError('bad-client-payload-options', `${label} must be an integer in [0, 4294967295], got ${String(value)}`);
    }
    return value;
};
const requireStringField = (value, label) => {
    if (typeof value !== 'string') {
        throw new errors_js_1.SessionError('bad-client-payload-options', `${label} must be a string, got ${typeof value}`);
    }
    return value;
};
/**
 * The numeric user part of an identity id: the substring before the first
 * ':' (device separator) or '@' (domain separator), but only when it is
 * purely digits and fits a safe integer. Anything else yields undefined —
 * the username field is then omitted, never fabricated.
 */
const numericUsername = (id) => {
    const local = id.split(/[:@]/, 1)[0] ?? '';
    if (!/^\d+$/.test(local)) {
        return undefined;
    }
    const value = Number(local);
    return Number.isSafeInteger(value) ? value : undefined;
};
/**
 * Compose the ClientPayload for the handshake from credentials plus
 * caller options. Pure: no I/O, no hidden state, same inputs → same
 * payload.
 */
const composeClientPayload = (creds, options = {}) => {
    // A null options object from an untyped caller counts as no options;
    // dereferencing it would leak a raw TypeError across the boundary.
    const opts = options ?? {};
    // The credentials claim to be normalized, but a hand-assembled
    // object from a JS host may not be: validate the shape this
    // composer actually reads — exactly like the store-load boundary
    // (normalizeLoadedCreds) — so malformed input fails with a
    // structured SessionError here instead of a raw TypeError from a
    // dereference or a silently coerced field on the wire.
    if (!creds || typeof creds !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', 'cannot compose a client payload without credentials');
    }
    if (creds.me !== undefined && creds.me !== null) {
        if (typeof creds.me !== 'object' || typeof creds.me.id !== 'string') {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a string');
        }
        if (creds.me.name !== undefined && typeof creds.me.name !== 'string') {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof creds.me.name}`);
        }
    }
    if (opts.passive !== undefined && typeof opts.passive !== 'boolean') {
        throw new errors_js_1.SessionError('bad-client-payload-options', `passive must be a boolean, got ${typeof opts.passive}`);
    }
    const payload = { passive: opts.passive ?? false };
    if (creds.me) {
        const username = numericUsername(creds.me.id);
        if (username !== undefined) {
            payload.username = username;
        }
    }
    const userAgent = {};
    if (opts.platform !== undefined) {
        userAgent.platform = requireNonNegativeInt(opts.platform, 'platform');
    }
    if (opts.appVersion !== undefined) {
        if (typeof opts.appVersion !== 'object' || opts.appVersion === null) {
            throw new errors_js_1.SessionError('bad-client-payload-options', 'appVersion must be an object with primary, secondary and tertiary parts');
        }
        const version = {
            primary: requireVersionPart(opts.appVersion.primary, 'primary'),
            secondary: requireVersionPart(opts.appVersion.secondary, 'secondary'),
            tertiary: requireVersionPart(opts.appVersion.tertiary, 'tertiary')
        };
        if (opts.appVersion.quaternary !== undefined) {
            version.quaternary = requireVersionPart(opts.appVersion.quaternary, 'quaternary');
        }
        userAgent.appVersion = version;
    }
    if (opts.mcc !== undefined) {
        userAgent.mcc = requireStringField(opts.mcc, 'mcc');
    }
    if (opts.mnc !== undefined) {
        userAgent.mnc = requireStringField(opts.mnc, 'mnc');
    }
    if (opts.osVersion !== undefined) {
        userAgent.osVersion = requireStringField(opts.osVersion, 'osVersion');
    }
    if (opts.manufacturer !== undefined) {
        userAgent.manufacturer = requireStringField(opts.manufacturer, 'manufacturer');
    }
    if (opts.device !== undefined) {
        userAgent.device = requireStringField(opts.device, 'device');
    }
    if (opts.osBuildNumber !== undefined) {
        userAgent.osBuildNumber = requireStringField(opts.osBuildNumber, 'osBuildNumber');
    }
    if (Object.keys(userAgent).length > 0) {
        payload.userAgent = userAgent;
    }
    if (opts.webSubPlatform !== undefined) {
        payload.webInfo = { webSubPlatform: requireNonNegativeInt(opts.webSubPlatform, 'webSubPlatform') };
    }
    return payload;
};
exports.composeClientPayload = composeClientPayload;
//# sourceMappingURL=payload.js.map