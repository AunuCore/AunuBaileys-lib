"use strict";
// Credentials: schema, the single key-material normalization point, and
// the store contract. Written from spec/pairing-state-machine.md (Bagian B).
//
// Invariant: raw key material is normalized exactly once, here, when
// credentials enter the process. Every other layer receives validated
// 32-byte Buffers and never re-interprets encodings — the 2.x failure
// class where a base64 string flowed into a key schedule as UTF-8 bytes
// is designed out by this boundary.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MemoryCredsStore = exports.isFarFuturePairingWindowStart = exports.PAIRING_WINDOW_MAX_FUTURE_SKEW_MS = exports.snapshotCredentials = exports.normalizeCredentials = exports.normalizeKeyMaterial = void 0;
const errors_js_1 = require("../errors.js");
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;
// HB-1004 addendum 69: an own-property `length`/`byteLength` shadow
// on a host-supplied Uint8Array lies about the view size — a 1-byte
// array claiming 32 passed the exact-length guards below, and
// Buffer.from then copied bytes from outside the view. The intrinsic
// TypedArray getter reads the real view length; copies are taken
// through subarray clamped to that length for the same reason.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const intrinsicByteLength = (bytes) => typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
const copyBytes = (bytes) => Buffer.from(bytes.subarray(0, intrinsicByteLength(bytes)));
/** Upper bound for the opaque account-details blob; anything larger is corrupt or hostile input, not a credential. */
const MAX_ACCOUNT_DETAILS_BYTES = 1024 * 1024;
/**
 * Normalize one piece of key material to a Buffer of exactly
 * `expectedLength` bytes. Accepts Buffer/Uint8Array or a base64 string;
 * anything else — or a wrong length after decoding — is a descriptive
 * SessionError, never a silent coercion.
 */
const normalizeKeyMaterial = (input, expectedLength, label) => {
    let bytes;
    if (typeof input === 'string') {
        // HB-982 addendum 15: judge the encoded length before the
        // whitespace strip / base64 decode materialize copies of an
        // arbitrarily large string. The cap allows generous
        // whitespace padding around the canonical encoding.
        const maxEncodedChars = Math.ceil(expectedLength / 3) * 4 * 4 + 64;
        if (input.length > maxEncodedChars) {
            throw new errors_js_1.SessionError('bad-key-material', `${label} exceeds the maximum encoded length for ${expectedLength} bytes of key material`, {
                label,
                expected: expectedLength,
                actual: input.length
            });
        }
        const compact = input.replace(/\s+/g, '');
        if (!BASE64_SHAPE.test(compact) || compact.length % 4 !== 0) {
            throw new errors_js_1.SessionError('bad-key-material', `${label} is a string but not valid base64 — key material must be raw bytes or base64`, {
                label
            });
        }
        bytes = Buffer.from(compact, 'base64');
    }
    else if (input instanceof Uint8Array) {
        // HB-982 addendum 15: exact-length verdict before the copy.
        // HB-1004 addendum 69: judged on the intrinsic length, never
        // a shadowed own-property claim.
        const actual = intrinsicByteLength(input);
        if (actual !== expectedLength) {
            throw new errors_js_1.SessionError('bad-key-material', `${label} must be ${expectedLength} bytes after decoding, got ${actual}`, {
                label,
                expected: expectedLength,
                actual
            });
        }
        bytes = copyBytes(input);
    }
    else {
        throw new errors_js_1.SessionError('bad-key-material', `${label} has unsupported type ${typeof input} — expected bytes or a base64 string`, {
            label
        });
    }
    if (bytes.length !== expectedLength) {
        throw new errors_js_1.SessionError('bad-key-material', `${label} must be ${expectedLength} bytes after decoding, got ${bytes.length}`, {
            label,
            expected: expectedLength,
            actual: bytes.length
        });
    }
    return bytes;
};
exports.normalizeKeyMaterial = normalizeKeyMaterial;
const normalizePair = (pair, label) => {
    if (!pair || typeof pair !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', `credentials are missing the ${label} key pair`);
    }
    // HB-1004 add. 18: read each field once; a getter changing
    // between a validation read and a use read must not substitute
    // unvalidated material for the value that was checked.
    const publicMaterial = pair.public;
    const privateMaterial = pair.private;
    return {
        publicKey: (0, exports.normalizeKeyMaterial)(publicMaterial, 32, `${label}.public`),
        privateKey: (0, exports.normalizeKeyMaterial)(privateMaterial, 32, `${label}.private`)
    };
};
/**
 * THE normalization boundary. Converts host-supplied raw credentials into
 * validated Credentials, or throws a descriptive SessionError naming the
 * offending field. Partial restores fail here, loudly, instead of deep
 * inside the handshake.
 */
const normalizeCredentials = (raw) => {
    if (!raw || typeof raw !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials are missing or not an object');
    }
    // HB-1004 add. 18: snapshot every field exactly once into a
    // local, then validate and store that local. The previous shape
    // validated one read of a field and stored a later read, so a
    // getter that changed between reads smuggled an out-of-range
    // registrationId, an empty me.id, or string key material past
    // this boundary.
    const identityKeyRaw = raw.identityKey;
    const noiseKeyRaw = raw.noiseKey;
    const registrationId = raw.registrationId;
    const meRaw = raw.me;
    const advSecretKeyRaw = raw.advSecretKey;
    const accountDetailsRaw = raw.accountDetails;
    const pairingCodeRaw = raw.pairingCode;
    const pairingEphemeralRaw = raw.pairingEphemeralKeyPair;
    const pairingCodeRefRaw = raw.pairingCodeRef;
    const pairingCodeGeneratedAtRaw = raw.pairingCodeGeneratedAt;
    const identityKey = normalizePair(identityKeyRaw, 'identityKey');
    const noiseKey = normalizePair(noiseKeyRaw, 'noiseKey');
    if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 16383) {
        throw new errors_js_1.SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${String(registrationId)}`);
    }
    const creds = { identityKey, noiseKey, registrationId };
    if (meRaw) {
        const meId = meRaw.id;
        const meName = meRaw.name;
        // HB-1018 addendum 4: whitespace is not an identity.
        if (typeof meId !== 'string' || meId.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(meId)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a non-empty string');
        }
        if (meName !== undefined && typeof meName !== 'string') {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof meName}`);
        }
        creds.me = { id: meId, ...(meName !== undefined ? { name: meName } : {}) };
    }
    if (advSecretKeyRaw !== undefined) {
        creds.advSecretKey = (0, exports.normalizeKeyMaterial)(advSecretKeyRaw, 32, 'advSecretKey');
    }
    if (accountDetailsRaw !== undefined) {
        // HB-717 add. 2: a 0-byte blob encoded to an empty base64
        // string the adapter load path refuses as corrupt, so a
        // save here could never be read back. Reject it at this
        // boundary, like pairingCodeRef below.
        if (!(accountDetailsRaw instanceof Uint8Array) || intrinsicByteLength(accountDetailsRaw) === 0) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.accountDetails must be non-empty bytes');
        }
        // HB-1004 addendum 69: intrinsic length — a shadowed claim
        // under the cap used to reach Buffer.from with a multi-MiB
        // view and escape as a raw RangeError.
        if (intrinsicByteLength(accountDetailsRaw) > MAX_ACCOUNT_DETAILS_BYTES) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.accountDetails is ${intrinsicByteLength(accountDetailsRaw)} bytes, above the ${MAX_ACCOUNT_DETAILS_BYTES}-byte cap`);
        }
        creds.accountDetails = copyBytes(accountDetailsRaw);
    }
    if (pairingCodeRaw !== undefined) {
        if (typeof pairingCodeRaw !== 'string' || pairingCodeRaw.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(pairingCodeRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string');
        }
        creds.pairingCode = pairingCodeRaw;
    }
    if (pairingEphemeralRaw !== undefined) {
        creds.pairingEphemeralKeyPair = normalizePair(pairingEphemeralRaw, 'pairingEphemeralKeyPair');
    }
    if (pairingCodeRefRaw !== undefined) {
        if (!(pairingCodeRefRaw instanceof Uint8Array) ||
            intrinsicByteLength(pairingCodeRefRaw) === 0 ||
            intrinsicByteLength(pairingCodeRefRaw) > MAX_ACCOUNT_DETAILS_BYTES) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap');
        }
        creds.pairingCodeRef = copyBytes(pairingCodeRefRaw);
    }
    if (pairingCodeGeneratedAtRaw !== undefined) {
        if (!Number.isFinite(pairingCodeGeneratedAtRaw) || pairingCodeGeneratedAtRaw < 0) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be a finite non-negative timestamp');
        }
        creds.pairingCodeGeneratedAt = pairingCodeGeneratedAtRaw;
    }
    return creds;
};
exports.normalizeCredentials = normalizeCredentials;
const requirePairShape = (pair, label) => {
    // HB-1004 add. 18/27: read publicKey/privateKey once and hand
    // the validated locals back, so the copy is made from the same
    // values that passed the shape check.
    const publicKey = pair && typeof pair === 'object' ? pair.publicKey : undefined;
    const privateKey = pair && typeof pair === 'object' ? pair.privateKey : undefined;
    // HB-975 add. 4: length is part of the shape — a 1-byte key
    // used to snapshot cleanly and only fail deep in the handshake.
    if (!(publicKey instanceof Uint8Array) ||
        intrinsicByteLength(publicKey) !== 32 ||
        !(privateKey instanceof Uint8Array) ||
        intrinsicByteLength(privateKey) !== 32) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} must be a key pair of 32-byte arrays`);
    }
    return { publicKey, privateKey };
};
/** Deep-copies validated credentials so snapshots cannot be mutated through the original. */
const snapshotCredentials = (creds) => {
    // The input claims to be validated Credentials, but a hand-assembled
    // object from a JS host may not be: dereferencing it blindly would
    // leak a raw TypeError, and Buffer.from on a string field would
    // silently re-encode it as UTF-8 key material.
    if (!creds || typeof creds !== 'object') {
        throw new errors_js_1.SessionError('bad-credentials', 'cannot snapshot missing or non-object credentials');
    }
    // HB-1004 add. 18/27: snapshot every field exactly once, then
    // validate and copy that local — a getter changing between the
    // check and the copy used to store string bytes as key material.
    const identityPair = requirePairShape(creds.identityKey, 'identityKey');
    const noisePair = requirePairShape(creds.noiseKey, 'noiseKey');
    const registrationId = creds.registrationId;
    const meRaw = creds.me;
    const advSecretKeyRaw = creds.advSecretKey;
    const accountDetailsRaw = creds.accountDetails;
    const pairingCodeRaw = creds.pairingCode;
    const pairingEphemeralRaw = creds.pairingEphemeralKeyPair;
    const pairingCodeRefRaw = creds.pairingCodeRef;
    const pairingCodeGeneratedAtRaw = creds.pairingCodeGeneratedAt;
    // HB-975 add. 4: snapshot validation matches normalizeCredentials
    // — registrationId range, me shape, and the byte-field lengths
    // were previously unchecked here, so a hand-assembled object
    // with a string registrationId or numeric me.id snapshotted
    // cleanly and poisoned every later consumer.
    if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 16383) {
        throw new errors_js_1.SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${String(registrationId)}`);
    }
    if (advSecretKeyRaw !== undefined && (!(advSecretKeyRaw instanceof Uint8Array) || intrinsicByteLength(advSecretKeyRaw) !== 32)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.advSecretKey must be 32 bytes');
    }
    if (accountDetailsRaw !== undefined &&
        (!(accountDetailsRaw instanceof Uint8Array) ||
            intrinsicByteLength(accountDetailsRaw) === 0 ||
            intrinsicByteLength(accountDetailsRaw) > MAX_ACCOUNT_DETAILS_BYTES)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.accountDetails must be non-empty bytes within the size cap');
    }
    const copy = {
        identityKey: {
            publicKey: copyBytes(identityPair.publicKey),
            privateKey: copyBytes(identityPair.privateKey)
        },
        noiseKey: {
            publicKey: copyBytes(noisePair.publicKey),
            privateKey: copyBytes(noisePair.privateKey)
        },
        registrationId
    };
    if (meRaw) {
        if (typeof meRaw !== 'object') {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a non-empty string');
        }
        const meId = meRaw.id;
        const meName = meRaw.name;
        // HB-1018 addendum 4: whitespace is not an identity.
        if (typeof meId !== 'string' || meId.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(meId)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a non-empty string');
        }
        if (meName !== undefined && typeof meName !== 'string') {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof meName}`);
        }
        copy.me = { id: meId, ...(meName !== undefined ? { name: meName } : {}) };
    }
    if (advSecretKeyRaw) {
        copy.advSecretKey = copyBytes(advSecretKeyRaw);
    }
    if (accountDetailsRaw) {
        copy.accountDetails = copyBytes(accountDetailsRaw);
    }
    if (pairingCodeRaw !== undefined) {
        if (typeof pairingCodeRaw !== 'string' || pairingCodeRaw.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(pairingCodeRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string');
        }
        copy.pairingCode = pairingCodeRaw;
    }
    if (pairingEphemeralRaw !== undefined) {
        const ephemeralPair = requirePairShape(pairingEphemeralRaw, 'pairingEphemeralKeyPair');
        copy.pairingEphemeralKeyPair = {
            publicKey: copyBytes(ephemeralPair.publicKey),
            privateKey: copyBytes(ephemeralPair.privateKey)
        };
    }
    if (pairingCodeRefRaw !== undefined) {
        if (!(pairingCodeRefRaw instanceof Uint8Array) ||
            intrinsicByteLength(pairingCodeRefRaw) === 0 ||
            intrinsicByteLength(pairingCodeRefRaw) > MAX_ACCOUNT_DETAILS_BYTES) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap');
        }
        copy.pairingCodeRef = copyBytes(pairingCodeRefRaw);
    }
    if (pairingCodeGeneratedAtRaw !== undefined) {
        if (!Number.isFinite(pairingCodeGeneratedAtRaw) || pairingCodeGeneratedAtRaw < 0) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be a finite non-negative timestamp');
        }
        copy.pairingCodeGeneratedAt = pairingCodeGeneratedAtRaw;
    }
    return copy;
};
exports.snapshotCredentials = snapshotCredentials;
/**
 * HB-907 addendum 1: how far ahead of the local clock a pairing
 * window start may sit before it counts as corrupt rather than
 * clock skew. A start years in the future (persisted under a skewed
 * clock that was later corrected, a hand-written or corrupt record)
 * used to be accepted by both bundled stores, after which the
 * HB-732 monotonic guard silently dropped every real save — and
 * the clamped snapshot a restarted machine persists — as stale,
 * re-latching `failed` on every restart forever. Saves carrying a
 * far-future start are refused, and a stored far-future start is
 * treated as absent by the monotonic guard (the HB-860 pattern:
 * overwriting is the recovery), so a real or clamped save lands.
 */
exports.PAIRING_WINDOW_MAX_FUTURE_SKEW_MS = 5 * 60_000;
const isFarFuturePairingWindowStart = (windowStartedAt, now = Date.now()) => windowStartedAt > now + exports.PAIRING_WINDOW_MAX_FUTURE_SKEW_MS;
exports.isFarFuturePairingWindowStart = isFarFuturePairingWindowStart;
const assertPairingWindowShape = (window) => {
    // HB-1004 add. 22: read attempts/windowStartedAt once and return
    // the validated snapshot; storing a later read let a changing
    // getter persist a window this same store then refused to load.
    const attempts = window && typeof window === 'object' ? window.attempts : undefined;
    const windowStartedAt = window && typeof window === 'object' ? window.windowStartedAt : undefined;
    if (typeof attempts !== 'number' ||
        !Number.isSafeInteger(attempts) ||
        attempts < 0 ||
        typeof windowStartedAt !== 'number' ||
        !Number.isFinite(windowStartedAt) ||
        windowStartedAt < 0 ||
        (0, exports.isFarFuturePairingWindowStart)(windowStartedAt)) {
        throw new errors_js_1.SessionError('bad-pairing-window', 'a pairing attempt window needs a non-negative integer attempts count and a finite windowStartedAt that is not far in the future');
    }
    return { attempts, windowStartedAt };
};
/**
 * In-memory CredsStore. Saves and loads pass through snapshot copies, so a
 * caller mutating its own object can never corrupt the stored state, and
 * rollback is always "save the previous snapshot again".
 */
class MemoryCredsStore {
    stored;
    pairingWindow;
    async loadPairingWindow() {
        return this.pairingWindow ? { ...this.pairingWindow } : undefined;
    }
    async savePairingWindow(window) {
        const snapshot = assertPairingWindowShape(window);
        // Monotonic guard (HB-732), mirroring the auth-state adapter:
        // window writes are issued fire-and-forget and can land out of
        // order on an async backend, so a stale write — an earlier
        // window start, or a lower attempt count within the same
        // window — must not overwrite a newer stored window and refund
        // pairing attempts after a restart. The cleared state
        // (windowStartedAt 0, written by reset/validation) is never
        // stale: it carries no window to be older than.
        const current = this.pairingWindow;
        if (snapshot.windowStartedAt !== 0 &&
            current !== undefined &&
            current.windowStartedAt !== 0 &&
            // HB-907 addendum 1: a stored far-future start is corrupt,
            // not newer — it must not veto the real/clamped save that
            // recovers the budget (see PAIRING_WINDOW_MAX_FUTURE_SKEW_MS).
            !(0, exports.isFarFuturePairingWindowStart)(current.windowStartedAt) &&
            (snapshot.windowStartedAt < current.windowStartedAt ||
                (snapshot.windowStartedAt === current.windowStartedAt && snapshot.attempts < current.attempts))) {
            return;
        }
        this.pairingWindow = snapshot;
    }
    async clearPairingWindow() {
        this.pairingWindow = undefined;
    }
    async load() {
        return this.stored ? (0, exports.snapshotCredentials)(this.stored) : undefined;
    }
    async save(creds) {
        // HB-1004 add. 22/39: read each pair and field exactly once
        // into locals. The previous shape guarded one read of
        // identityKey/noiseKey/pairingEphemeralKeyPair and dereferenced
        // a later read, so a getter returning a pair then null threw
        // a raw TypeError past the structured guard.
        const identityKey = creds && typeof creds === 'object' ? creds.identityKey : undefined;
        const noiseKey = creds && typeof creds === 'object' ? creds.noiseKey : undefined;
        if (!identityKey || typeof identityKey !== 'object' || !noiseKey || typeof noiseKey !== 'object') {
            throw new errors_js_1.SessionError('bad-credentials', 'cannot save credentials without identityKey and noiseKey pairs');
        }
        const identityPublic = identityKey.publicKey;
        const identityPrivate = identityKey.privateKey;
        const noisePublic = noiseKey.publicKey;
        const noisePrivate = noiseKey.privateKey;
        const registrationId = creds.registrationId;
        const me = creds.me;
        const advSecretKey = creds.advSecretKey;
        const accountDetails = creds.accountDetails;
        const pairingCode = creds.pairingCode;
        const pairingEphemeralKeyPair = creds.pairingEphemeralKeyPair;
        const pairingCodeRef = creds.pairingCodeRef;
        const pairingCodeGeneratedAt = creds.pairingCodeGeneratedAt;
        const ephemeralPublic = pairingEphemeralKeyPair ? pairingEphemeralKeyPair.publicKey : undefined;
        const ephemeralPrivate = pairingEphemeralKeyPair ? pairingEphemeralKeyPair.privateKey : undefined;
        // Re-run the normalization boundary on the way in: a Credentials
        // object assembled by hand is validated exactly like raw input.
        const rawView = {
            identityKey: { public: identityPublic, private: identityPrivate },
            noiseKey: { public: noisePublic, private: noisePrivate },
            registrationId,
            ...(me ? { me } : {}),
            ...(advSecretKey ? { advSecretKey } : {}),
            ...(accountDetails ? { accountDetails } : {}),
            ...(pairingCode !== undefined ? { pairingCode } : {}),
            ...(pairingEphemeralKeyPair
                ? {
                    pairingEphemeralKeyPair: {
                        public: ephemeralPublic,
                        private: ephemeralPrivate
                    }
                }
                : {}),
            ...(pairingCodeRef ? { pairingCodeRef } : {}),
            ...(pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt } : {})
        };
        this.stored = (0, exports.snapshotCredentials)((0, exports.normalizeCredentials)(rawView));
    }
    async clear() {
        this.stored = undefined;
    }
}
exports.MemoryCredsStore = MemoryCredsStore;
//# sourceMappingURL=creds.js.map