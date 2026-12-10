"use strict";
// ClientPayload composition for the final handshake flight.
//
// The composed layout is the wire layout recorded in
// spec/noise-session.md Bagian 6 (HB-715): username = 1, passive = 3,
// userAgent = 5, webInfo = 6 (webSubPlatform = 4), pushName = 7,
// connectType = 12, connectReason = 13, device = 18,
// devicePairingData = 19, pull = 33, lidDbMigrated = 41.
//
// Two composition modes, mirroring the reference client semantics:
//   - Registered identity (creds.me present): a LOGIN payload —
//     passive/pull default true, username and device come from the
//     identity id, lidDbMigrated is sent false, no pairing data.
//   - Unregistered identity: a REGISTRATION payload — passive/pull
//     default false and devicePairingData is composed from the
//     credentials plus the current signed pre-key, which the caller
//     (the client) supplies from the signal provider. Registration
//     without that material is impossible on the wire, so a missing or
//     malformed bundle fails with a structured error instead of
//     silently emitting a payload the server decodes as empty.
//
// The userAgent is always composed: the wire schema expects it, and a
// payload without it is another silent-empty failure mode. Values the
// caller does not pin fall back to the recorded wire defaults below —
// including the application version, which falls back to the bundled
// floor version (src/client/wa-version.ts); the client normally
// injects the freshly resolved latest version as appVersion before
// composing, and an explicit host pin always wins.
Object.defineProperty(exports, "__esModule", { value: true });
exports.composeClientPayload = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const wa_version_js_1 = require("./wa-version.js");
/** userAgent.platform default: the web client platform code on the wire. */
const DEFAULT_PLATFORM = 14;
/** userAgent.releaseChannel default: the release channel code on the wire. */
const DEFAULT_RELEASE_CHANNEL = 0;
/** webInfo.webSubPlatform default: the web browser code on the wire. */
const DEFAULT_WEB_SUB_PLATFORM = 0;
/** connectType default: WIFI_UNKNOWN on the wire. */
const DEFAULT_CONNECT_TYPE = 1;
/** connectReason default: USER_ACTIVATED on the wire. */
const DEFAULT_CONNECT_REASON = 1;
/** The signed pre-key type byte that prefixes every key bundle on the wire. */
const KEY_TYPE_BYTE = 5;
/** deviceProps.platformType default: the desktop browser code on the wire. */
const DEFAULT_DEVICE_PROPS_PLATFORM_TYPE = 1;
/** deviceProps.version: the companion device-props version on the wire. */
const DEVICE_PROPS_VERSION = { primary: 10, secondary: 15, tertiary: 7 };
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
 * Key material has exact wire lengths (HB-945): the identity public
 * key is 32 bytes, the signed pre-key public key is 32 bytes (33 with
 * its type prefix), and the signed pre-key signature is 64 bytes —
 * the same lengths the store-load boundary and the client's own
 * pre-key bundle validation enforce. A hand-assembled credentials
 * object with a wrong-length key used to compose a payload the
 * server rejected opaquely mid-handshake; refuse it here with a
 * structured error instead.
 */
const requireKeyBytes = (value, label, lengths) => {
    if (!(value instanceof Uint8Array) || !lengths.includes(value.length)) {
        throw new errors_js_1.SessionError('bad-credentials', `${label} must be a Uint8Array of ${lengths.join(' or ')} bytes, got ${value instanceof Uint8Array ? `${value.length} bytes` : typeof value}`);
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
/** The device part of an identity id ("user:device@domain"), when present and numeric. */
const numericDevice = (id) => {
    const match = /^\d+:(\d+)@/.exec(id);
    if (!match) {
        return undefined;
    }
    const value = Number(match[1]);
    return Number.isSafeInteger(value) ? value : undefined;
};
/** Big-endian fixed-width encoding of a non-negative id, as carried in the registration fields. */
const encodeBigEndian = (value, width, label) => {
    if (!Number.isInteger(value) || value < 0 || value >= 2 ** (8 * width)) {
        throw new errors_js_1.SessionError('bad-credentials', `${label} must be an integer in [0, ${2 ** (8 * width) - 1}], got ${String(value)}`);
    }
    const out = new Uint8Array(width);
    let remaining = value;
    for (let index = width - 1; index >= 0; index -= 1) {
        out[index] = remaining & 0xff;
        remaining = Math.floor(remaining / 256);
    }
    return out;
};
const resolveAppVersion = (options) => {
    if (options.appVersion === undefined) {
        return {
            primary: wa_version_js_1.BUNDLED_WA_VERSION[0] ?? 0,
            secondary: wa_version_js_1.BUNDLED_WA_VERSION[1] ?? 0,
            tertiary: wa_version_js_1.BUNDLED_WA_VERSION[2] ?? 0
        };
    }
    if (typeof options.appVersion !== 'object' || options.appVersion === null) {
        throw new errors_js_1.SessionError('bad-client-payload-options', 'appVersion must be an object with primary, secondary and tertiary parts');
    }
    const version = {
        primary: requireVersionPart(options.appVersion.primary, 'primary'),
        secondary: requireVersionPart(options.appVersion.secondary, 'secondary'),
        tertiary: requireVersionPart(options.appVersion.tertiary, 'tertiary')
    };
    if (options.appVersion.quaternary !== undefined) {
        version.quaternary = requireVersionPart(options.appVersion.quaternary, 'quaternary');
    }
    if (options.appVersion.quinary !== undefined) {
        version.quinary = requireVersionPart(options.appVersion.quinary, 'quinary');
    }
    return version;
};
const composeDeviceProps = (opts) => ({
    os: opts.devicePropsOs !== undefined ? requireStringField(opts.devicePropsOs, 'devicePropsOs') : 'Chrome',
    version: { ...DEVICE_PROPS_VERSION },
    platformType: opts.devicePropsPlatformType !== undefined
        ? requireNonNegativeInt(opts.devicePropsPlatformType, 'devicePropsPlatformType')
        : DEFAULT_DEVICE_PROPS_PLATFORM_TYPE,
    requireFullSync: opts.requireFullSync ?? false,
    historySyncConfig: {
        storageQuotaMb: 10240,
        inlineInitialPayloadInE2EeMsg: true,
        supportCallLogHistory: false,
        supportBotUserAgentChatHistory: true,
        supportCagReactionsAndPolls: true,
        supportBizHostedMsg: true,
        supportRecentSyncChunkMessageCountTuning: true,
        supportHostedGroupMsg: true,
        supportFbidBotChatHistory: true,
        supportMessageAssociation: true,
        supportGroupHistory: false
    }
});
/**
 * Compose the ClientPayload for the handshake from credentials plus
 * caller options. Pure: no I/O, no hidden state, same inputs → same
 * payload. `registration` is required when the credentials carry no
 * registered identity yet: without the signed pre-key material there
 * is no valid registration payload, and composing one anyway is the
 * HB-715 failure mode.
 */
const composeClientPayload = (creds, options = {}, registration) => {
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
    const me = creds.me ?? undefined;
    const appVersion = resolveAppVersion(opts);
    const userAgent = {
        platform: opts.platform !== undefined ? requireNonNegativeInt(opts.platform, 'platform') : DEFAULT_PLATFORM,
        appVersion,
        mcc: opts.mcc !== undefined ? requireStringField(opts.mcc, 'mcc') : '000',
        mnc: opts.mnc !== undefined ? requireStringField(opts.mnc, 'mnc') : '000',
        osVersion: opts.osVersion !== undefined ? requireStringField(opts.osVersion, 'osVersion') : '0.1',
        device: opts.device !== undefined ? requireStringField(opts.device, 'device') : 'Desktop',
        osBuildNumber: opts.osBuildNumber !== undefined ? requireStringField(opts.osBuildNumber, 'osBuildNumber') : '0.1',
        releaseChannel: opts.releaseChannel !== undefined ? requireNonNegativeInt(opts.releaseChannel, 'releaseChannel') : DEFAULT_RELEASE_CHANNEL,
        localeLanguageIso6391: opts.localeLanguageIso6391 !== undefined ? requireStringField(opts.localeLanguageIso6391, 'localeLanguageIso6391') : 'en',
        localeCountryIso31661Alpha2: opts.countryCode !== undefined ? requireStringField(opts.countryCode, 'countryCode') : 'ID'
    };
    if (opts.manufacturer !== undefined) {
        userAgent.manufacturer = requireStringField(opts.manufacturer, 'manufacturer');
    }
    if (opts.phoneId !== undefined) {
        userAgent.phoneId = requireStringField(opts.phoneId, 'phoneId');
    }
    const payload = {
        passive: opts.passive ?? me !== undefined,
        userAgent,
        webInfo: {
            webSubPlatform: opts.webSubPlatform !== undefined ? requireNonNegativeInt(opts.webSubPlatform, 'webSubPlatform') : DEFAULT_WEB_SUB_PLATFORM
        },
        connectType: opts.connectType !== undefined ? requireNonNegativeInt(opts.connectType, 'connectType') : DEFAULT_CONNECT_TYPE,
        connectReason: opts.connectReason !== undefined ? requireNonNegativeInt(opts.connectReason, 'connectReason') : DEFAULT_CONNECT_REASON
    };
    if (me) {
        const username = numericUsername(me.id);
        if (username !== undefined) {
            payload.username = username;
        }
        const device = numericDevice(me.id);
        if (device !== undefined) {
            payload.device = device;
        }
        const pushName = opts.pushName ?? me.name;
        if (pushName !== undefined) {
            payload.pushName = requireStringField(pushName, 'pushName');
        }
        payload.pull = true;
        payload.lidDbMigrated = false;
        return payload;
    }
    // Registration mode: the pairing material is mandatory. Composing
    // without it would emit a payload the server cannot pair against —
    // the exact silent failure HB-715 documented — so fail loudly.
    if (!registration || typeof registration !== 'object' || !registration.signedPreKey || typeof registration.signedPreKey !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', 'an unregistered payload requires the signed pre-key registration material (composeClientPayload third argument)');
    }
    const signedPreKey = registration.signedPreKey;
    const versionString = `${appVersion.primary}.${appVersion.secondary}.${appVersion.tertiary}`;
    payload.pull = false;
    payload.devicePairingData = {
        eRegid: encodeBigEndian(creds.registrationId, 4, 'registrationId'),
        eKeytype: Uint8Array.of(KEY_TYPE_BYTE),
        eIdent: requireKeyBytes(creds.identityKey?.publicKey, 'identityKey.publicKey', [32]),
        eSkeyId: encodeBigEndian(signedPreKey.keyId, 3, 'signedPreKey.keyId'),
        eSkeyVal: requireKeyBytes(signedPreKey.publicKey, 'signedPreKey.publicKey', [32, 33]),
        eSkeySig: requireKeyBytes(signedPreKey.signature, 'signedPreKey.signature', [64]),
        buildHash: (0, node_crypto_1.createHash)('md5').update(versionString).digest(),
        deviceProps: composeDeviceProps(opts)
    };
    return payload;
};
exports.composeClientPayload = composeClientPayload;
//# sourceMappingURL=payload.js.map