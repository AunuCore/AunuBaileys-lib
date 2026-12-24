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
exports.MemoryCredsStore = exports.isFarFuturePairingWindowStart = exports.PAIRING_WINDOW_MAX_FUTURE_SKEW_MS = exports.sameCredentialsSnapshot = exports.snapshotCredentials = exports.normalizeCredentials = exports.normalizeKeyMaterial = exports.MAX_PAIRING_ATTEMPTS = exports.MAX_EPOCH_SECONDS = exports.MAX_APP_STATE_INDEX_ENTRIES = exports.MAX_APP_STATE_COLLECTIONS = exports.MAX_APP_STATE_SYNC_KEYS = void 0;
const jid_js_1 = require("../codec/jid.js");
const errors_js_1 = require("../errors.js");
const safe_render_js_1 = require("../safe-render.js");
const crypto_js_1 = require("./crypto.js");
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * A registered identity id (HB-1018 addendum 32): a digit user
 * address in either user domain. A group, channel or foreign
 * domain id — or a bare word — is not an account this client
 * can be registered as; accepting one composed a login payload
 * with a harvested or missing username.
 */
const isRegisteredIdentityId = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    // HB-1027 addendum 6: the canonical spelling carries no
    // leading zero, matching the identity map's link boundary —
    // '00123@s.whatsapp.net' used to normalize as a registered
    // identity here while IdentityMap.link refused the same form,
    // so the account's own LID mapping was silently never recorded
    // and the ghost spelling rode verbatim into ack attributes.
    if (parsed === undefined || !/^(?:0|[1-9]\d*)$/.test(parsed.user)) {
        return false;
    }
    // HB-974 addendum 24: the written numeric domain binds
    // here too — the widest wire device field is a uint16
    // (formatJid refuses a device above 65535), and the
    // user part rides the login payload as a numeric
    // username, so a user that does not fit a safe integer
    // cannot be represented either. Both used to normalize
    // cleanly and surface only as a payload carrying an
    // unrepresentable device or a silently omitted
    // username.
    if (parsed.device !== undefined && parsed.device > 0xffff) {
        return false;
    }
    if (!Number.isSafeInteger(Number(parsed.user))) {
        return false;
    }
    // HB-974 addendum 60: a phone-domain user is a phone
    // number — 6–15 digits, never zero-led. `0@…` and
    // `5@…` used to normalize here and compose usernames
    // 0 and 5 at the payload boundary, burning pairing
    // budget on a login no server can accept. LID-domain
    // users keep their own domain (the payload boundary
    // refuses to compose a username from them).
    if ((parsed.server === 's.whatsapp.net' || parsed.server === 'hosted') && !/^[1-9]\d{5,14}$/.test(parsed.user)) {
        return false;
    }
    // fix1302: the zero sentinel is not an account in the LID
    // domain either — `0@lid` normalized as a registered
    // identity while `0@s.whatsapp.net` was refused above, so
    // a ghost LID rode into the identity map as this account.
    if ((parsed.server === 'lid' || parsed.server === 'hosted.lid') && !/^[1-9]\d*$/.test(parsed.user)) {
        return false;
    }
    return parsed.server === 's.whatsapp.net' || parsed.server === 'hosted' || parsed.server === 'lid' || parsed.server === 'hosted.lid';
};
// HB-1004 addendum 69: an own-property `length`/`byteLength` shadow
// on a host-supplied Uint8Array lies about the view size — a 1-byte
// array claiming 32 passed the exact-length guards below, and
// Buffer.from then copied bytes from outside the view. The intrinsic
// TypedArray getter reads the real view length; copies are taken
// through subarray clamped to that length for the same reason.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
// HB-1004 addendum 146: the intrinsic getter throws a raw
// TypeError on a Proxy-wrapped view (incompatible receiver);
// that is malformed key material, refused structurally.
const intrinsicByteLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        throw new errors_js_1.SessionError('bad-key-material', 'key material could not be measured (not a genuine byte view)');
    }
};
// HB-1004 addendum 274: the intrinsic subarray still builds
// its result through Symbol.species — a subclass whose species
// fabricates another buffer silently substituted foreign bytes
// for the measured view (a 100-byte account-details blob
// snapshot as 3 bytes of 9s), and the blob sites carry no
// length recheck to catch it. Allocate and copy per index
// instead: no species, no subarray member, no shadowed length
// is ever consulted — only the intrinsic byte length and the
// view's own elements.
const copyBytes = (bytes) => {
    const length = intrinsicByteLength(bytes);
    const out = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) {
        out[index] = bytes[index];
    }
    return out;
};
// HB-1004 addendum 219: shape probes must survive a revoked
// Proxy — `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once the
// proxy is revoked. A value that cannot answer its own shape
// is simply not that shape: false here lets every site's
// structured refusal speak instead of the raw throw.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isSessionError = (value) => {
    try {
        return value instanceof errors_js_1.SessionError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 146: read one host-supplied credentials field,
// converting a throwing getter into the structured refusal.
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isSessionError(error)) {
            throw error;
        }
        throw new errors_js_1.SessionError('bad-credentials', 'credentials could not be read (an accessor threw)');
    }
};
// fix2214 (HB-729 addendum 61): nested material carrying a
// definitive refusal field — acknowledged:false or a
// non-empty error — is a failed read in record form, however
// lawful the bytes or array beside it look; the closed-key
// records above already refuse such fields, but byte views
// and arrays carry them invisibly to that judgement, so
// this boundary normalized material declared failed. Only
// those definitive fields judge, matching the ack predicate
// elsewhere in the tree; a throwing field getter propagates
// to the caller's structured refusal.
const hasDefinitiveRefusalField = (value) => {
    const record = value;
    if (record['acknowledged'] === false) {
        return true;
    }
    // fix2513 (HB-729 addendum 65): the errors spelling
    // takes the same judgement as error at every layer this
    // helper guards (snapshot record, app-state array and
    // its entries included).
    const isDefinitiveValue = (field) => {
        if (field === undefined || field === null || field === false || field === '') {
            return false;
        }
        if (typeof field === 'object') {
            return !(isArrayValue(field) && field.length === 0);
        }
        return field !== 0;
    };
    return isDefinitiveValue(record['error']) || isDefinitiveValue(record['errors']);
};
const isDefinitiveMaterial = (value) => value !== null && typeof value === 'object' && hasDefinitiveRefusalField(value);
/** Upper bound for the opaque account-details blob; anything larger is corrupt or hostile input, not a credential. */
const MAX_ACCOUNT_DETAILS_BYTES = 1024 * 1024;
// HB-982 addendum 27: the string credential fields take written
// caps like the byte fields above — an address, a display name and
// a pairing code are short by construction, and a multi-MiB value
// is a corrupt or foreign record, not a credential.
const MAX_ME_ID_LENGTH = 256;
const MAX_ME_NAME_LENGTH = 1024;
const MAX_PAIRING_CODE_LENGTH = 64;
const MAX_PROP_HASH_LENGTH = 256;
// HB-906 addendum 2: a stored pairing code takes the same
// alphabet domain the generate/custom boundary enforces —
// the Crockford Base32 symbols the server decodes (digits
// 1-9, letters except I/O/U, case-folded ASCII). A code
// spelled with excluded symbols (OOOOOOOO) normalized
// cleanly here and persisted as a provisional set the
// server can never decode. The length cap above stays
// this boundary's own; membership is judged per symbol.
const PAIRING_CODE_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTVWXYZ';
const isPairingCodeAlphabet = (code) => {
    for (const ch of code) {
        const folded = ch >= 'a' && ch <= 'z' ? String.fromCharCode(ch.charCodeAt(0) - 32) : ch;
        if (!PAIRING_CODE_ALPHABET.includes(folded)) {
            return false;
        }
    }
    return true;
};
// HB-1035 addendum 14: written caps for the app-state records.
// Key rotation keeps a handful of live keys; the collection
// set and the per-collection index map take the same ceilings
// the patcher state enforces, so a persisted record can never
// describe state the sync engine would refuse to adopt.
exports.MAX_APP_STATE_SYNC_KEYS = 16;
const MAX_APP_STATE_KEY_ID_BYTES = 1024;
const APP_STATE_KEY_DATA_BYTES = 32;
const MAX_APP_STATE_FINGERPRINT_BYTES = 1024;
exports.MAX_APP_STATE_COLLECTIONS = 16;
exports.MAX_APP_STATE_INDEX_ENTRIES = 16_384;
// HB-1035 addendum 31: the per-collection caps carry no
// aggregate budget — 16 collections at the 16.384-entry
// cap encode to roughly 9.3 MB of JSON per six full
// collections, past the adapter's 8 MiB stored-value cap,
// so creds the memory store round-tripped whole were
// refused by every production backend. The total index
// entries across collections are capped so the worst-case
// encoding stays under that value cap: one entry encodes
// to 94 JSON characters (two 44-char base64 MACs plus
// punctuation), and the rest of the creds record (two
// 1 MiB byte fields in base64, the sync keys, identity
// material) stays under 2.9 MB — 56.000 entries ≈ 5.3 MB
// leaves the whole record inside 8 MiB.
const MAX_APP_STATE_INDEX_ENTRIES_TOTAL = 56_000;
const MAX_APP_STATE_COLLECTION_VERSION = 0xff_ff_ff_fe;
const APP_STATE_HASH_BYTES = 128;
const APP_STATE_MAC_BYTES = 32;
const MAX_COMPANION_ENC_STATIC_LENGTH = 4096;
const APP_STATE_COLLECTION_NAME = /^[a-z][a-z0-9_]{0,63}$/;
// HB-974 addenda 7 + 19: epoch-millisecond fields in the
// credential record take the epoch domain — a safe integer
// no later than the year-2100 wire ceiling. A fractional or
// astronomical timestamp (1e308) used to be stored verbatim
// and poison every later age computation.
const MAX_EPOCH_MS = 4_102_444_800_000;
const isEpochMs = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;
// HB-974 addendum 30: the account-sync mark is an epoch-SECONDS
// field echoed back to the server in the dirty clean — it takes
// the same year-2100 ceiling in seconds. Without it a mark of
// 2^53-1 normalized, snapshotted and round-tripped, then rode
// the clean verbatim.
exports.MAX_EPOCH_SECONDS = 4_102_444_800;
const isEpochSeconds = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= exports.MAX_EPOCH_SECONDS;
// HB-974 addendum 47: a far-future account-sync mark is
// corrupt, not fresh — the pairing-window rule (HB-907
// addendum 1) applied to the sync mark. A mark stamped in
// 2100 passed the year-2100 ceiling, after which the sync
// handler persisted only marks NEWER than the stored one:
// no real mark ever landed again and every dirty clean
// vouched the future mark forever. A mark ahead of the
// local clock by more than the pairing-window skew is
// dropped at this boundary (treated as absent, the
// HB-860 recovery shape), so the next real mark persists
// and the clean stops vouching a future that never came.
const isFarFutureEpochSeconds = (value) => value > Math.floor(Date.now() / 1000) + exports.PAIRING_WINDOW_MAX_FUTURE_SKEW_MS / 1000;
/**
 * HB-1035 addendum 14: judge one canonical-base64 record field.
 * The stored form is the canonical encoding (padded, no
 * whitespace) of a byte string within the written range — a
 * non-canonical spelling (missing padding, embedded spaces,
 * url-safe alphabet) would decode differently across stores,
 * so it is refused here instead of being silently rewritten.
 * Returns the value unchanged once judged.
 */
const requireCanonicalBase64 = (value, label, minBytes, maxBytes) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxBytes / 3) * 4 + 4 || !BASE64_SHAPE.test(value)) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} must be canonical base64 within the size cap`);
    }
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length < minBytes || decoded.length > maxBytes || decoded.toString('base64') !== value) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} must be canonical base64 of ${minBytes === maxBytes ? `exactly ${minBytes}` : `${minBytes}..${maxBytes}`} bytes`);
    }
    return value;
};
// HB-974 addendum 58: all-zero key material is a public
// constant, not a secret — an app-state keyData of 32 zero
// bytes derives its five working keys from a value anyone
// can compute, a zero adv secret is a known pairing secret,
// and a zero X25519 private key clamps to a public scalar
// whose shared secrets a passive observer derives. Length
// and pair consistency alone let all three cross this
// boundary and persist; zero material is refused as the
// corruption it is. Compared by index over the intrinsic
// view, like sameKeyBytes below.
// HB-974 addendum 71: the symmetric-secret guard
// refused only the all-zero fill, but a uniform fill of
// ANY byte (0x07 × 32, say) is the same public constant
// — an advSecretKey or app-state keyData of one repeated
// byte derives its working keys from a value anyone can
// compute, exactly like the zero fill. Symmetric secrets
// at this boundary refuse every all-same-byte fill, in
// normalize and snapshot alike (the signal boundary's
// addendum 68 family, closed there for signal material
// only).
const assertSymmetricSecretNotUniformFill = (bytes, label) => {
    const length = intrinsicByteLength(bytes);
    if (length === 0) {
        return;
    }
    const first = bytes[0];
    for (let index = 1; index < length; index += 1) {
        if (bytes[index] !== first) {
            return;
        }
    }
    throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} must not be uniform-fill key material`);
};
// HB-974 addendum 70: the all-zero refusal above judges
// private keys by exact zeros, but X25519 clamps before
// it derives — the zero key's clamp twins (byte 0 in
// 1..7, byte 31 in {0x40, 0x80, 0xc0}) derive the zero
// key's own public key, and a uniform-fill private key
// derives a public key from a public constant. Both
// passed pair consistency and persisted as identities
// anyone can impersonate. Private keys at this boundary
// take the kernel's publicly-derivable verdict (the
// signal boundary's addendum 67/72 family), in
// normalizePair and requirePairShape alike.
const assertPrivateKeyNotPubliclyDerivable = (bytes, label) => {
    if ((0, crypto_js_1.isPubliclyDerivableX25519PrivateKey)(bytes)) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} is publicly derivable key material, not a private key`);
    }
};
/** HB-1035 addendum 14: validate and copy the app-state sync key records. */
const normalizeAppStateSyncKeys = (raw) => {
    if (!isArrayValue(raw)) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateSyncKeys must be an array of at most ${exports.MAX_APP_STATE_SYNC_KEYS} key records`);
    }
    // fix2214 (HB-729 addendum 61): the array itself takes
    // the definitive judgement its entries already take
    // through their closed key set.
    if (hostRead(() => hasDefinitiveRefusalField(raw))) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.appStateSyncKeys carries a definitive refusal field');
    }
    // HB-1004 addendum 265: the length claim is snapshotted
    // once and judged as a count. Reading `raw.length` again
    // in the loop condition let a length getter answer 16 to
    // the cap check and 20 to the loop — the normalized creds
    // then violated their own cap and were refused at save,
    // breaking normalize→save round-trips; a non-number
    // length silently normalized to an empty list.
    const count = hostRead(() => raw.length);
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > exports.MAX_APP_STATE_SYNC_KEYS) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateSyncKeys must be an array of at most ${exports.MAX_APP_STATE_SYNC_KEYS} key records`);
    }
    const seenKeyIds = new Set();
    const keys = [];
    for (let index = 0; index < count; index += 1) {
        const entry = hostRead(() => raw[index]);
        if (!entry || typeof entry !== 'object' || isArrayValue(entry)) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateSyncKeys[${index}] must be a key record`);
        }
        // HB-729 addendum 19 / HB-1015 addendum 29: the key
        // record's key set is closed, like the collection
        // record's above.
        for (const recordKey of hostRead(() => Object.keys(entry))) {
            if (recordKey !== 'keyId' && recordKey !== 'keyData' && recordKey !== 'fingerprint' && recordKey !== 'timestamp') {
                throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateSyncKeys[${index}] carries an unknown key`);
            }
        }
        const keyId = requireCanonicalBase64(hostRead(() => entry.keyId), `appStateSyncKeys[${index}].keyId`, 1, MAX_APP_STATE_KEY_ID_BYTES);
        const keyData = requireCanonicalBase64(hostRead(() => entry.keyData), `appStateSyncKeys[${index}].keyData`, APP_STATE_KEY_DATA_BYTES, APP_STATE_KEY_DATA_BYTES);
        // HB-974 addendum 58: canonical length is not
        // secrecy — a zero keyData derives public working
        // keys (see assertSymmetricSecretNotUniformFill).
        assertSymmetricSecretNotUniformFill(Buffer.from(keyData, 'base64'), `appStateSyncKeys[${index}].keyData`);
        const fingerprintRaw = hostRead(() => entry.fingerprint);
        const timestampRaw = hostRead(() => entry.timestamp);
        if (seenKeyIds.has(keyId)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.appStateSyncKeys carries a duplicate keyId');
        }
        seenKeyIds.add(keyId);
        const record = { keyId, keyData };
        if (fingerprintRaw !== undefined) {
            record.fingerprint = requireCanonicalBase64(fingerprintRaw, `appStateSyncKeys[${index}].fingerprint`, 1, MAX_APP_STATE_FINGERPRINT_BYTES);
        }
        if (timestampRaw !== undefined) {
            if (!isEpochSeconds(timestampRaw)) {
                throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateSyncKeys[${index}].timestamp must be an epoch-second safe integer within the year-2100 ceiling`);
            }
            record.timestamp = timestampRaw;
        }
        keys.push(record);
    }
    return keys;
};
/**
 * HB-593 addendum 8: the LT-hash fold over one collection's
 * indexValueMap — each value MAC expanded with HMAC-SHA256
 * blocks and added limb-wise (uint16, mod 2^16), mirroring
 * the patcher's expandMac/mixHash. The fold is unkeyed (the
 * HMAC key is the value MAC itself), so hash↔map coherence
 * is decidable at this boundary without key material.
 */
const LT_EXPAND_INFO = new TextEncoder().encode('WhatsApp Patch Integrity');
const foldAppStateIndexValueMap = (mapEntries) => {
    // HB-1035 addendum 49: the wire LT fold — HKDF-SHA256
    // expansion under the recorded info string, summed
    // limb-wise little-endian (mirrors expandMac/mixHash in
    // the app-state patcher).
    const hash = new Uint8Array(APP_STATE_HASH_BYTES);
    const hashView = new DataView(hash.buffer);
    for (const [, valueMac] of mapEntries) {
        const expanded = (0, crypto_js_1.hkdfSha256)(Buffer.from(valueMac, 'base64'), new Uint8Array(0), LT_EXPAND_INFO, APP_STATE_HASH_BYTES);
        const expandedView = new DataView(expanded.buffer, expanded.byteOffset, expanded.byteLength);
        for (let limb = 0; limb < APP_STATE_HASH_BYTES / 2; limb += 1) {
            hashView.setUint16(limb * 2, (hashView.getUint16(limb * 2, true) + expandedView.getUint16(limb * 2, true)) & 0xffff, true);
        }
    }
    return Buffer.from(hash);
};
/** HB-1035 addendum 14: validate and copy the app-state collection records. */
const normalizeAppStateCollections = (raw) => {
    if (!raw || typeof raw !== 'object' || isArrayValue(raw)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.appStateCollections must be a record of collection states');
    }
    // fix2214 (HB-729 addendum 61): the collections map
    // takes the definitive judgement too — its keys are
    // collection names, so no closed-key set covers it.
    if (hostRead(() => hasDefinitiveRefusalField(raw))) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.appStateCollections carries a definitive refusal field');
    }
    const names = hostRead(() => Object.keys(raw));
    if (names.length > exports.MAX_APP_STATE_COLLECTIONS) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateCollections carries more than ${exports.MAX_APP_STATE_COLLECTIONS} collections`);
    }
    const entries = [];
    let totalIndexEntries = 0;
    for (const name of names) {
        if (!APP_STATE_COLLECTION_NAME.test(name)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.appStateCollections keys must be collection names');
        }
        const value = hostRead(() => raw[name]);
        if (!value || typeof value !== 'object' || isArrayValue(value)) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateCollections.${name} must be a collection record`);
        }
        // HB-729 addendum 19 / HB-1015 addendum 29: the
        // collection record's key set is closed — a typo'd
        // or foreign key was dropped in silence while the
        // record read as a different (older) state.
        for (const recordKey of hostRead(() => Object.keys(value))) {
            if (recordKey !== 'version' && recordKey !== 'hash' && recordKey !== 'indexValueMap') {
                throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateCollections.${name} carries an unknown key`);
            }
        }
        const version = hostRead(() => value.version);
        if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version > MAX_APP_STATE_COLLECTION_VERSION) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateCollections.${name}.version must be an integer within the sync version domain`);
        }
        // HB-593 addendum 6: a base at the adoption ceiling
        // can never build a patch — computePatch refuses a
        // base at the ceiling because the patch it would
        // build sits past the version domain our own reader
        // accepts. Adopting the ceiling base wedged the
        // collection; heal by dropping the entry so the
        // next sync resyncs the collection from the server
        // instead of persisting an unpatchable base.
        if (version === MAX_APP_STATE_COLLECTION_VERSION) {
            continue;
        }
        const hash = requireCanonicalBase64(hostRead(() => value.hash), `appStateCollections.${name}.hash`, APP_STATE_HASH_BYTES, APP_STATE_HASH_BYTES);
        const mapRaw = hostRead(() => value.indexValueMap);
        if (!mapRaw || typeof mapRaw !== 'object' || isArrayValue(mapRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateCollections.${name}.indexValueMap must be a record`);
        }
        const mapKeys = hostRead(() => Object.keys(mapRaw));
        if (mapKeys.length > exports.MAX_APP_STATE_INDEX_ENTRIES) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.appStateCollections.${name}.indexValueMap exceeds the entry cap`);
        }
        // HB-1035 addendum 31: the aggregate budget binds
        // across collections (see
        // MAX_APP_STATE_INDEX_ENTRIES_TOTAL).
        totalIndexEntries += mapKeys.length;
        if (totalIndexEntries > MAX_APP_STATE_INDEX_ENTRIES_TOTAL) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.appStateCollections exceeds the aggregate index-entry budget');
        }
        const mapEntries = [];
        for (const mapKey of mapKeys) {
            const indexMac = requireCanonicalBase64(mapKey, `appStateCollections.${name}.indexValueMap key`, APP_STATE_MAC_BYTES, APP_STATE_MAC_BYTES);
            const valueMac = requireCanonicalBase64(hostRead(() => mapRaw[mapKey]), `appStateCollections.${name}.indexValueMap value`, APP_STATE_MAC_BYTES, APP_STATE_MAC_BYTES);
            mapEntries.push([indexMac, valueMac]);
        }
        // HB-593 addendum 8: shape is not coherence. A hash
        // that is not the fold of its own indexValueMap
        // (store corruption, a migration artefact, a
        // host-assembled record) seeded the patcher, whose
        // next patch folded over the poisoned hash — and
        // the same-version server snapshot that could heal
        // it fork-refused against that hash, wedging the
        // collection until another device advanced the
        // server version. A version-0 record with entries
        // is incoherent the same way (entries only exist
        // after a patch). Heal like the ceiling base
        // above: drop the entry so the next sync resyncs
        // the collection from the server.
        if ((version === 0 && mapEntries.length > 0) || !foldAppStateIndexValueMap(mapEntries).equals(Buffer.from(hash, 'base64'))) {
            continue;
        }
        entries.push([name, { version, hash, indexValueMap: Object.fromEntries(mapEntries) }]);
    }
    return Object.fromEntries(entries);
};
/**
 * HB-974 addenda 7 + 21 + 23: written ceiling on a pairing
 * attempt count, shared by the machine's budget cap and
 * every store that persists the window — a count past it
 * is a corrupt record, not a spent budget.
 */
exports.MAX_PAIRING_ATTEMPTS = 1000;
/**
 * Normalize one piece of key material to a Buffer of exactly
 * `expectedLength` bytes. Accepts Buffer/Uint8Array or a base64 string;
 * anything else — or a wrong length after decoding — is a descriptive
 * SessionError, never a silent coercion.
 */
const normalizeKeyMaterial = (input, expectedLength, label) => {
    // HB-1004 addendum 125: the label rides into template
    // literals below — a Symbol label from a JS host threw a raw
    // TypeError there instead of this function's structured
    // verdict. Render it defensively once.
    // HB-982 addendum 112: a rejected value echoed into an
    // error message or context is capped at 512 characters —
    // an oversize label or id rode whole into every log line
    // printing the refusal.
    const safeLabel = typeof label === 'string' ? (0, safe_render_js_1.sliceWellFormed)(label, 512) : (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(label), 512);
    label = safeLabel;
    // HB-1004 addendum 183: expectedLength rides into Math.ceil
    // and the same templates — a Symbol length from a JS host
    // threw a raw TypeError instead of the structured verdict.
    // A key-material length is a positive safe integer; anything
    // else is refused before either use.
    if (!Number.isSafeInteger(expectedLength) || expectedLength <= 0) {
        throw new errors_js_1.SessionError('bad-key-material', `${label} has an invalid expected length — key material lengths are positive integers`, {
            label,
            expected: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(expectedLength), 512)
        });
    }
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
        // HB-636 addendum 22: only the canonical encoding is
        // key material — a padding-bits variant or
        // whitespace-bearing spelling decodes to the same
        // bytes here yet names a different string everywhere
        // the material is compared or re-encoded, so the
        // boundary refuses it instead of silently accepting
        // two spellings of one key.
        if (bytes.toString('base64') !== input) {
            throw new errors_js_1.SessionError('bad-key-material', `${label} is not canonical base64 — key material must be raw bytes or canonical base64`, {
                label
            });
        }
    }
    else if (isByteArray(input)) {
        // fix2214 (HB-729 addendum 61): byte material carrying
        // a definitive refusal field is a failed read, not
        // key material — judged before the length verdict so
        // every pair half and adv secret refuses alike.
        let refused;
        try {
            refused = hasDefinitiveRefusalField(input);
        }
        catch {
            throw new errors_js_1.SessionError('bad-key-material', `${label} could not be read (an accessor threw)`, { label });
        }
        if (refused) {
            throw new errors_js_1.SessionError('bad-key-material', `${label} carries a definitive refusal field`, { label });
        }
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
    // HB-975 addendum 32: an array is not a record — a
    // property-carrying array used to pass the typeof guard and
    // normalize as a key pair.
    if (!pair || typeof pair !== 'object' || isArrayValue(pair)) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials are missing the ${label} key pair`);
    }
    // HB-729 addendum 19: the pair record's key set is
    // closed — a foreign key beside public/private was
    // dropped in silence.
    for (const pairKey of hostRead(() => Object.keys(pair))) {
        if (pairKey !== 'public' && pairKey !== 'private') {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} carries an unknown key`);
        }
    }
    // HB-1004 add. 18: read each field once; a getter changing
    // between a validation read and a use read must not substitute
    // unvalidated material for the value that was checked.
    const publicMaterial = hostRead(() => pair.public);
    const privateMaterial = hostRead(() => pair.private);
    const normalized = {
        publicKey: (0, exports.normalizeKeyMaterial)(publicMaterial, 32, `${label}.public`),
        privateKey: (0, exports.normalizeKeyMaterial)(privateMaterial, 32, `${label}.private`)
    };
    // HB-974 addendum 58: a consistent pair can still be a
    // public one — the zero private key derives its own
    // matching public key, so consistency alone accepts it.
    // Addendum 70 widens the refusal to the whole
    // publicly derivable family (clamp twins, uniform
    // fill), which subsumes the exact-zero case.
    assertPrivateKeyNotPubliclyDerivable(normalized.privateKey, `${label}.private`);
    assertPairConsistent(normalized, label);
    return normalized;
};
// HB-795 addendum 43 / HB-625 addendum 22: length is not
// consistency. A public key from one pair beside the private
// key of another (or an all-zero public key) used to pass this
// boundary, persist over healthy creds, and surface only as a
// handshake dh-failed blaming the peer's curve point. The
// public key must be the one the private key derives; every
// role at this boundary (identity, noise, pairing ephemeral)
// is an X25519 pair, so one derivation judges all three. The
// comparison runs by index over the normalized buffers, like
// samePublicKey below.
const assertPairConsistent = (pair, label) => {
    const derived = (0, crypto_js_1.deriveX25519PublicKey)(pair.privateKey);
    let consistent = derived.length === pair.publicKey.length;
    for (let index = 0; consistent && index < derived.length; index += 1) {
        if (derived[index] !== pair.publicKey[index]) {
            consistent = false;
        }
    }
    if (!consistent) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} private key is not the pair of its public key`);
    }
};
// HB-795 addenda 24 + 30: two roles share a key pair exactly
// when their public keys are byte-equal. Compared by index
// over the intrinsic view, never through a host member
// (every/subarray) a shadow could divert.
const samePublicKey = (a, b) => {
    const length = intrinsicByteLength(a.publicKey);
    if (length !== intrinsicByteLength(b.publicKey)) {
        return false;
    }
    for (let index = 0; index < length; index += 1) {
        if (a.publicKey[index] !== b.publicKey[index]) {
            return false;
        }
    }
    return true;
};
// HB-795 addendum 58: the adv secret is published — the
// pairing QR carries it base64 as its fourth segment, and
// the qr event hands that payload to every host listener.
// An adv secret byte-equal to a private key therefore
// publishes the private key itself. Compared by index
// over the intrinsic view, like samePublicKey above.
const sameKeyBytes = (a, b) => {
    const length = intrinsicByteLength(a);
    if (length !== intrinsicByteLength(b)) {
        return false;
    }
    for (let index = 0; index < length; index += 1) {
        if (a[index] !== b[index]) {
            return false;
        }
    }
    return true;
};
const assertAdvSecretNotPrivateKey = (advSecretKey, pairs) => {
    if (advSecretKey === undefined) {
        return;
    }
    for (const pair of pairs) {
        if (pair !== undefined && sameKeyBytes(advSecretKey, pair.privateKey)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.advSecretKey must differ from every private key');
        }
    }
};
/**
 * THE normalization boundary. Converts host-supplied raw credentials into
 * validated Credentials, or throws a descriptive SessionError naming the
 * offending field. Partial restores fail here, loudly, instead of deep
 * inside the handshake.
 */
/**
 * HB-795 addendum 112: the provisional pairing markers
 * cohere or the record refuses — the manager stages them
 * as one set (code + ephemeral first, ref + generatedAt
 * once the server answers), so a partial subset (a ref
 * with no code to finish, a code with no ephemeral to
 * finish with, a generation stamp with no ref) is a
 * shape no writer produces. Accepted, it read as
 * provisional forever: the placeholder `me` never counts
 * as registered, yet no pending state exists to expire
 * or complete it.
 * HB-974 addendum 79: the generation stamp also takes
 * the far-future bound — a stamp at the year-2100
 * ceiling passed the epoch domain, round-tripped the
 * stores, and validated no ref (its age is negative
 * for every real clock), stranding the provisional set
 * the same way.
 */
const assertProvisionalPairingCoherence = (fields) => {
    // HB-974 addendum 85: a `me` beside provisional
    // markers is the provisional placeholder itself
    // (HB-611), never proof of registration — the
    // pairing-code staging writes exactly that pair.
    // The registered bypass therefore holds only when
    // NO marker stands beside the `me`: a registered
    // record carrying markers carries a provisional
    // set, and an incomplete one (a code with no
    // ephemeral to finish with) strands the client in
    // awaiting-code with a finish that can never run.
    // A complete, coherent set passes the checks below
    // on its own merits.
    const hasMarkers = fields.pairingCode || fields.pairingEphemeralKeyPair || fields.pairingCodeRef || fields.pairingCodeGeneratedAt !== undefined;
    if (fields.registered && !hasMarkers) {
        return;
    }
    if (fields.pairingCode !== fields.pairingEphemeralKeyPair) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCode and credentials.pairingEphemeralKeyPair must be present together');
    }
    if (fields.pairingCodeRef && (!fields.pairingCode || fields.pairingCodeGeneratedAt === undefined)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeRef requires credentials.pairingCode and credentials.pairingCodeGeneratedAt');
    }
    if (fields.pairingCodeGeneratedAt !== undefined && !fields.pairingCodeRef) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt requires credentials.pairingCodeRef');
    }
    if (fields.pairingCodeGeneratedAt !== undefined && fields.pairingCodeGeneratedAt > Date.now() + exports.PAIRING_WINDOW_MAX_FUTURE_SKEW_MS) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must not be far in the future');
    }
};
const normalizeCredentials = (raw) => {
    if (!raw || typeof raw !== 'object' || isArrayValue(raw)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials are missing or not an object');
    }
    // HB-729 addendum 19: an unknown credential key is a
    // typo that silently dropped what it named — a `mee`
    // saved as an unregistered identity, an `advSecretKy`
    // vanished, a `pairingCod` promoted a placeholder me
    // to a registration. The record's key set is closed
    // at this one normalization boundary.
    const RAW_CREDENTIAL_KEYS = new Set([
        'identityKey',
        'noiseKey',
        'registrationId',
        'me',
        'advSecretKey',
        'accountDetails',
        'pairingCode',
        'pairingEphemeralKeyPair',
        'pairingCodeRef',
        'pairingCodeGeneratedAt',
        'lastAccountSyncTimestamp',
        'lastPropHash',
        'appStateSyncKeys',
        'appStateCollections',
        'companionEncStatic'
    ]);
    for (const rawKey of hostRead(() => Object.keys(raw))) {
        if (!RAW_CREDENTIAL_KEYS.has(rawKey)) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(rawKey, 512)}"`);
        }
    }
    // HB-1004 add. 18: snapshot every field exactly once into a
    // local, then validate and store that local. The previous shape
    // validated one read of a field and stored a later read, so a
    // getter that changed between reads smuggled an out-of-range
    // registrationId, an empty me.id, or string key material past
    // this boundary.
    const identityKeyRaw = hostRead(() => raw.identityKey);
    const noiseKeyRaw = hostRead(() => raw.noiseKey);
    const registrationId = hostRead(() => raw.registrationId);
    const meRaw = hostRead(() => raw.me);
    const advSecretKeyRaw = hostRead(() => raw.advSecretKey);
    const accountDetailsRaw = hostRead(() => raw.accountDetails);
    const pairingCodeRaw = hostRead(() => raw.pairingCode);
    const pairingEphemeralRaw = hostRead(() => raw.pairingEphemeralKeyPair);
    const pairingCodeRefRaw = hostRead(() => raw.pairingCodeRef);
    const pairingCodeGeneratedAtRaw = hostRead(() => raw.pairingCodeGeneratedAt);
    const lastAccountSyncTimestampRaw = hostRead(() => raw.lastAccountSyncTimestamp);
    const lastPropHashRaw = hostRead(() => raw.lastPropHash);
    const appStateSyncKeysRaw = hostRead(() => raw.appStateSyncKeys);
    const appStateCollectionsRaw = hostRead(() => raw.appStateCollections);
    const companionEncStaticRaw = hostRead(() => raw.companionEncStatic);
    const identityKey = normalizePair(identityKeyRaw, 'identityKey');
    const noiseKey = normalizePair(noiseKeyRaw, 'noiseKey');
    // HB-795 add. 24: one keypair serving two roles
    // (identity, noise, pairing ephemeral) collapses the
    // separation the roles exist for — the long-term
    // identity key must never double as the transport or
    // pairing key. Equal public keys across roles are
    // refused at this one normalization boundary.
    if (samePublicKey(identityKey, noiseKey)) {
        throw new errors_js_1.SessionError('bad-credentials', 'identityKey and noiseKey must be different key pairs');
    }
    if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 16383) {
        throw new errors_js_1.SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(registrationId), 512)}`);
    }
    const creds = { identityKey, noiseKey, registrationId };
    if (meRaw !== undefined) {
        // HB-975 addenda 15/32: a present me must be a record — a
        // falsy non-object (or a property-carrying array) used to
        // be skipped or read as an identity.
        if (!meRaw || typeof meRaw !== 'object' || isArrayValue(meRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a user JID with a digit user part');
        }
        // HB-729 addendum 19: the me record's key set is
        // closed too — a `me.nme` typo dropped the name in
        // silence.
        for (const meKey of hostRead(() => Object.keys(meRaw))) {
            if (meKey !== 'id' && meKey !== 'name') {
                throw new errors_js_1.SessionError('bad-credentials', 'credentials.me carries an unknown key');
            }
        }
        const meId = hostRead(() => meRaw.id);
        const meName = hostRead(() => meRaw.name);
        // HB-1018 addendum 4: whitespace is not an identity.
        // HB-982 addendum 27: length caps bind here too (see above).
        // HB-1018 addendum 32: the domain binds too — only a
        // digit user address is a registered identity.
        if (typeof meId !== 'string' ||
            meId.trim().length === 0 ||
            meId.length > MAX_ME_ID_LENGTH ||
            /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(meId) ||
            !isRegisteredIdentityId(meId)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a user JID with a digit user part');
        }
        if (meName !== undefined && (typeof meName !== 'string' || meName.length > MAX_ME_NAME_LENGTH || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(meName))) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.me.name must be a string within the length cap, got ${typeof meName}`);
        }
        creds.me = { id: meId, ...(meName !== undefined ? { name: meName } : {}) };
    }
    if (advSecretKeyRaw !== undefined) {
        creds.advSecretKey = (0, exports.normalizeKeyMaterial)(advSecretKeyRaw, 32, 'advSecretKey');
        // HB-974 addendum 58: a zero adv secret is a public
        // pairing secret (see assertSymmetricSecretNotUniformFill).
        assertSymmetricSecretNotUniformFill(creds.advSecretKey, 'advSecretKey');
    }
    if (accountDetailsRaw !== undefined) {
        // fix2214 (HB-729 addendum 61): blob bytes take the
        // definitive judgement key material takes above.
        if (hostRead(() => isDefinitiveMaterial(accountDetailsRaw))) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.accountDetails carries a definitive refusal field');
        }
        // HB-717 add. 2: a 0-byte blob encoded to an empty base64
        // string the adapter load path refuses as corrupt, so a
        // save here could never be read back. Reject it at this
        // boundary, like pairingCodeRef below.
        if (!isByteArray(accountDetailsRaw) || intrinsicByteLength(accountDetailsRaw) === 0) {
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
        // HB-982 addendum 27: a pairing code is a short code, not a blob.
        if (typeof pairingCodeRaw !== 'string' || pairingCodeRaw.trim().length === 0 || pairingCodeRaw.length > MAX_PAIRING_CODE_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(pairingCodeRaw) || !isPairingCodeAlphabet(pairingCodeRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string within the length cap, spelled from the pairing alphabet');
        }
        creds.pairingCode = pairingCodeRaw;
    }
    if (pairingEphemeralRaw !== undefined) {
        const pairingEphemeralKeyPair = normalizePair(pairingEphemeralRaw, 'pairingEphemeralKeyPair');
        // HB-795 add. 24: the pairing ephemeral must be its
        // own key pair too (see the identity/noise check).
        if (samePublicKey(pairingEphemeralKeyPair, identityKey) || samePublicKey(pairingEphemeralKeyPair, noiseKey)) {
            throw new errors_js_1.SessionError('bad-credentials', 'pairingEphemeralKeyPair must differ from identityKey and noiseKey');
        }
        creds.pairingEphemeralKeyPair = pairingEphemeralKeyPair;
    }
    // HB-795 addendum 58: the adv secret rides the pairing
    // QR in base64 — byte-equality with any private key
    // (identity, noise, pairing ephemeral) would publish
    // that key to anyone who sees the QR.
    assertAdvSecretNotPrivateKey(creds.advSecretKey, [identityKey, noiseKey, creds.pairingEphemeralKeyPair]);
    if (pairingCodeRefRaw !== undefined) {
        // fix2214 (HB-729 addendum 61): as accountDetails.
        if (hostRead(() => isDefinitiveMaterial(pairingCodeRefRaw))) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeRef carries a definitive refusal field');
        }
        if (!isByteArray(pairingCodeRefRaw) ||
            intrinsicByteLength(pairingCodeRefRaw) === 0 ||
            intrinsicByteLength(pairingCodeRefRaw) > MAX_ACCOUNT_DETAILS_BYTES) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap');
        }
        creds.pairingCodeRef = copyBytes(pairingCodeRefRaw);
    }
    if (pairingCodeGeneratedAtRaw !== undefined) {
        if (!isEpochMs(pairingCodeGeneratedAtRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be an epoch-millisecond safe integer');
        }
        creds.pairingCodeGeneratedAt = pairingCodeGeneratedAtRaw;
    }
    // HB-795 addendum 112 / HB-974 addendum 79: the
    // provisional set coheres and its stamp is not
    // far-future (see assertProvisionalPairingCoherence).
    assertProvisionalPairingCoherence({
        pairingCode: creds.pairingCode !== undefined,
        pairingEphemeralKeyPair: creds.pairingEphemeralKeyPair !== undefined,
        pairingCodeRef: creds.pairingCodeRef !== undefined,
        pairingCodeGeneratedAt: creds.pairingCodeGeneratedAt,
        registered: creds.me !== undefined && isRegisteredIdentityId(creds.me.id)
    });
    if (lastAccountSyncTimestampRaw !== undefined) {
        if (!isEpochSeconds(lastAccountSyncTimestampRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.lastAccountSyncTimestamp must be an epoch-second safe integer within the year-2100 ceiling');
        }
        // HB-974 addendum 47: heal a far-future mark by
        // dropping it (see isFarFutureEpochSeconds).
        if (!isFarFutureEpochSeconds(lastAccountSyncTimestampRaw)) {
            creds.lastAccountSyncTimestamp = lastAccountSyncTimestampRaw;
        }
    }
    if (lastPropHashRaw !== undefined) {
        if (typeof lastPropHashRaw !== 'string' || lastPropHashRaw.trim().length === 0 || lastPropHashRaw.length > MAX_PROP_HASH_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(lastPropHashRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.lastPropHash must be a non-empty string within the length cap');
        }
        creds.lastPropHash = lastPropHashRaw;
    }
    if (appStateSyncKeysRaw !== undefined) {
        creds.appStateSyncKeys = normalizeAppStateSyncKeys(appStateSyncKeysRaw);
    }
    if (appStateCollectionsRaw !== undefined) {
        creds.appStateCollections = normalizeAppStateCollections(appStateCollectionsRaw);
    }
    if (companionEncStaticRaw !== undefined) {
        if (typeof companionEncStaticRaw !== 'string' || companionEncStaticRaw.trim().length === 0 || companionEncStaticRaw.length > MAX_COMPANION_ENC_STATIC_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(companionEncStaticRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.companionEncStatic must be a non-empty string within the length cap');
        }
        creds.companionEncStatic = companionEncStaticRaw;
    }
    return creds;
};
exports.normalizeCredentials = normalizeCredentials;
const requirePairShape = (pair, label) => {
    // HB-1004 add. 18/27: read publicKey/privateKey once and hand
    // the validated locals back, so the copy is made from the same
    // values that passed the shape check.
    // HB-975 addendum 32: an array carrying the fields is not a pair.
    // HB-1004 addendum 149: the half reads are guarded like
    // normalizePair's — a throwing key getter escaped raw
    // from snapshotCredentials instead of the structured
    // bad-credentials refusal.
    // HB-729 addendum 28: the snapshot pair record takes the
    // closed key set normalizePair applies — a foreign key
    // beside publicKey/privateKey was dropped in silence.
    if (pair && typeof pair === 'object' && !isArrayValue(pair)) {
        for (const pairKey of hostRead(() => Object.keys(pair))) {
            if (pairKey !== 'publicKey' && pairKey !== 'privateKey') {
                throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} carries an unknown key`);
            }
        }
    }
    const publicKey = hostRead(() => (pair && typeof pair === 'object' && !isArrayValue(pair) ? pair.publicKey : undefined));
    const privateKey = hostRead(() => (pair && typeof pair === 'object' && !isArrayValue(pair) ? pair.privateKey : undefined));
    // HB-975 add. 4: length is part of the shape — a 1-byte key
    // used to snapshot cleanly and only fail deep in the handshake.
    if (!isByteArray(publicKey) ||
        intrinsicByteLength(publicKey) !== 32 ||
        !isByteArray(privateKey) ||
        intrinsicByteLength(privateKey) !== 32) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} must be a key pair of 32-byte arrays`);
    }
    // fix2214 (HB-729 addendum 61): the snapshot pair record
    // is closed-key, but its byte halves are not — they take
    // the definitive judgement normalizeKeyMaterial applies
    // on the normalize path, so a rollback snapshot cannot
    // carry material declared failed.
    if (hostRead(() => isDefinitiveMaterial(publicKey) || isDefinitiveMaterial(privateKey))) {
        throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} carries a definitive refusal field`);
    }
    // HB-625 addendum 22: the snapshot boundary takes the
    // within-pair consistency refusal normalizePair applies —
    // a snapshot is the pairing rollback source and the stores'
    // save path, so a mismatched pair must not enter through
    // it either. Judged on copies, never the host views.
    // HB-1004 addendum 273: the copies the assert judged are
    // the values handed back. Returning the host views let a
    // later field getter (me, read after the pairs) mutate the
    // host bytes between the assert and the snapshot's own
    // copy — the snapshot then carried a pair no assert had
    // ever judged, and re-snapshotting it refused.
    const pairCopy = { publicKey: copyBytes(publicKey), privateKey: copyBytes(privateKey) };
    // HB-974 addendum 58: the snapshot boundary refuses the
    // zero private key normalizePair refuses — a rollback
    // snapshot must not carry material the normalization
    // boundary rejects (the addendum 30 shape). Addendum
    // 70: the same publicly-derivable family, judged on
    // the copies handed back.
    assertPrivateKeyNotPubliclyDerivable(pairCopy.privateKey, `${label}.private`);
    assertPairConsistent(pairCopy, label);
    return pairCopy;
};
/** Deep-copies validated credentials so snapshots cannot be mutated through the original. */
const snapshotCredentials = (creds) => {
    // The input claims to be validated Credentials, but a hand-assembled
    // object from a JS host may not be: dereferencing it blindly would
    // leak a raw TypeError, and Buffer.from on a string field would
    // silently re-encode it as UTF-8 key material.
    if (!creds || typeof creds !== 'object' || isArrayValue(creds)) {
        throw new errors_js_1.SessionError('bad-credentials', 'cannot snapshot missing or non-object credentials');
    }
    // HB-729 addendum 28: the snapshot record takes the
    // closed top-level key set normalizeCredentials applies
    // — a typo'd `mee`/`advSecretKy` snapshotted cleanly
    // with the field it named silently gone, and the
    // snapshot (rollback source + save path) persisted the
    // amputated set without a refusal.
    const SNAPSHOT_CREDENTIAL_KEYS = new Set([
        'identityKey',
        'noiseKey',
        'registrationId',
        'me',
        'advSecretKey',
        'accountDetails',
        'pairingCode',
        'pairingEphemeralKeyPair',
        'pairingCodeRef',
        'pairingCodeGeneratedAt',
        'lastAccountSyncTimestamp',
        'lastPropHash',
        'appStateSyncKeys',
        'appStateCollections',
        'companionEncStatic'
    ]);
    for (const credsKey of hostRead(() => Object.keys(creds))) {
        if (!SNAPSHOT_CREDENTIAL_KEYS.has(credsKey)) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(credsKey, 512)}"`);
        }
    }
    // HB-1004 add. 18/27: snapshot every field exactly once, then
    // validate and copy that local — a getter changing between the
    // check and the copy used to store string bytes as key material.
    // HB-1004 addendum 149: the snapshot reads are guarded
    // like normalizeCredentials' — a throwing top-level
    // getter (identityKey, me, …) escaped raw from here
    // instead of the structured bad-credentials refusal.
    const identityPair = requirePairShape(hostRead(() => creds.identityKey), 'identityKey');
    const noisePair = requirePairShape(hostRead(() => creds.noiseKey), 'noiseKey');
    // HB-795 addendum 30: the snapshot boundary takes the
    // cross-role refusal normalizeCredentials applies — a
    // snapshot is the pairing rollback source, so material
    // the normalization boundary rejects must not enter
    // through it either.
    if (samePublicKey(identityPair, noisePair)) {
        throw new errors_js_1.SessionError('bad-credentials', 'identityKey and noiseKey must be different key pairs');
    }
    const registrationId = hostRead(() => creds.registrationId);
    const meRaw = hostRead(() => creds.me);
    const advSecretKeyRaw = hostRead(() => creds.advSecretKey);
    const accountDetailsRaw = hostRead(() => creds.accountDetails);
    const pairingCodeRaw = hostRead(() => creds.pairingCode);
    const pairingEphemeralRaw = hostRead(() => creds.pairingEphemeralKeyPair);
    const pairingCodeRefRaw = hostRead(() => creds.pairingCodeRef);
    const pairingCodeGeneratedAtRaw = hostRead(() => creds.pairingCodeGeneratedAt);
    const lastAccountSyncTimestampRaw = hostRead(() => creds.lastAccountSyncTimestamp);
    const lastPropHashRaw = hostRead(() => creds.lastPropHash);
    const appStateSyncKeysRaw = hostRead(() => creds.appStateSyncKeys);
    const appStateCollectionsRaw = hostRead(() => creds.appStateCollections);
    const companionEncStaticRaw = hostRead(() => creds.companionEncStatic);
    // HB-975 add. 4: snapshot validation matches normalizeCredentials
    // — registrationId range, me shape, and the byte-field lengths
    // were previously unchecked here, so a hand-assembled object
    // with a string registrationId or numeric me.id snapshotted
    // cleanly and poisoned every later consumer.
    if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 16383) {
        throw new errors_js_1.SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(registrationId), 512)}`);
    }
    // fix2214 (HB-729 addendum 61): the snapshot byte fields
    // take the definitive judgement before any copy is made,
    // matching normalizeCredentials field for field.
    if (hostRead(() => isDefinitiveMaterial(advSecretKeyRaw) ||
        isDefinitiveMaterial(accountDetailsRaw) ||
        isDefinitiveMaterial(pairingCodeRefRaw))) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials byte fields carry a definitive refusal field');
    }
    if (advSecretKeyRaw !== undefined && (!isByteArray(advSecretKeyRaw) || intrinsicByteLength(advSecretKeyRaw) !== 32)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.advSecretKey must be 32 bytes');
    }
    if (accountDetailsRaw !== undefined &&
        (!isByteArray(accountDetailsRaw) ||
            intrinsicByteLength(accountDetailsRaw) === 0 ||
            intrinsicByteLength(accountDetailsRaw) > MAX_ACCOUNT_DETAILS_BYTES)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.accountDetails must be non-empty bytes within the size cap');
    }
    if (pairingCodeRefRaw !== undefined &&
        (!isByteArray(pairingCodeRefRaw) ||
            intrinsicByteLength(pairingCodeRefRaw) === 0 ||
            intrinsicByteLength(pairingCodeRefRaw) > MAX_ACCOUNT_DETAILS_BYTES)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap');
    }
    // HB-1004 addendum 339: the byte fields are copied at
    // validation time, before the me getters below run —
    // a host getter shrinking a resizable buffer between
    // the length verdict above and the copy further down
    // made the snapshot return a field its own boundary
    // refuses (a 32-byte advSecretKey validating, then
    // copying as 16). The copies are judged, never the
    // live views again.
    const advSecretKeyCopy = advSecretKeyRaw !== undefined ? copyBytes(advSecretKeyRaw) : undefined;
    if (advSecretKeyCopy !== undefined && intrinsicByteLength(advSecretKeyCopy) !== 32) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.advSecretKey must be 32 bytes');
    }
    const accountDetailsCopy = accountDetailsRaw !== undefined ? copyBytes(accountDetailsRaw) : undefined;
    if (accountDetailsCopy !== undefined &&
        (intrinsicByteLength(accountDetailsCopy) === 0 || intrinsicByteLength(accountDetailsCopy) > MAX_ACCOUNT_DETAILS_BYTES)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.accountDetails must be non-empty bytes within the size cap');
    }
    const pairingCodeRefCopy = pairingCodeRefRaw !== undefined ? copyBytes(pairingCodeRefRaw) : undefined;
    if (pairingCodeRefCopy !== undefined &&
        (intrinsicByteLength(pairingCodeRefCopy) === 0 || intrinsicByteLength(pairingCodeRefCopy) > MAX_ACCOUNT_DETAILS_BYTES)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap');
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
    if (meRaw !== undefined) {
        if (!meRaw || typeof meRaw !== 'object' || isArrayValue(meRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a non-empty string');
        }
        // HB-729 addendum 19: the snapshot boundary takes
        // the same closed me key set as normalizeCredentials.
        for (const meKey of hostRead(() => Object.keys(meRaw))) {
            if (meKey !== 'id' && meKey !== 'name') {
                throw new errors_js_1.SessionError('bad-credentials', 'credentials.me carries an unknown key');
            }
        }
        const meId = hostRead(() => meRaw.id);
        const meName = hostRead(() => meRaw.name);
        // HB-1018 addendum 4: whitespace is not an identity.
        // HB-982 addendum 27: the snapshot boundary takes the same
        // length caps as normalizeCredentials.
        // HB-1018 addendum 32: and the same domain binding.
        if (typeof meId !== 'string' ||
            meId.trim().length === 0 ||
            meId.length > MAX_ME_ID_LENGTH ||
            /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(meId) ||
            !isRegisteredIdentityId(meId)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.me.id must be a user JID with a digit user part');
        }
        if (meName !== undefined && (typeof meName !== 'string' || meName.length > MAX_ME_NAME_LENGTH || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(meName))) {
            throw new errors_js_1.SessionError('bad-credentials', `credentials.me.name must be a string within the length cap, got ${typeof meName}`);
        }
        copy.me = { id: meId, ...(meName !== undefined ? { name: meName } : {}) };
    }
    if (advSecretKeyCopy !== undefined) {
        copy.advSecretKey = advSecretKeyCopy;
        // HB-974 addenda 58/71: the snapshot boundary refuses
        // the uniform-fill adv secret normalize refuses.
        assertSymmetricSecretNotUniformFill(copy.advSecretKey, 'advSecretKey');
    }
    if (accountDetailsCopy !== undefined) {
        copy.accountDetails = accountDetailsCopy;
    }
    if (pairingCodeRaw !== undefined) {
        // HB-982 addendum 27: a pairing code is a short code, not a blob.
        if (typeof pairingCodeRaw !== 'string' || pairingCodeRaw.trim().length === 0 || pairingCodeRaw.length > MAX_PAIRING_CODE_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(pairingCodeRaw) || !isPairingCodeAlphabet(pairingCodeRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string within the length cap, spelled from the pairing alphabet');
        }
        copy.pairingCode = pairingCodeRaw;
    }
    if (pairingEphemeralRaw !== undefined) {
        const ephemeralPair = requirePairShape(pairingEphemeralRaw, 'pairingEphemeralKeyPair');
        // HB-795 addendum 30: the pairing ephemeral is its
        // own key pair at this boundary too (see above).
        if (samePublicKey(ephemeralPair, identityPair) || samePublicKey(ephemeralPair, noisePair)) {
            throw new errors_js_1.SessionError('bad-credentials', 'pairingEphemeralKeyPair must differ from identityKey and noiseKey');
        }
        copy.pairingEphemeralKeyPair = {
            publicKey: copyBytes(ephemeralPair.publicKey),
            privateKey: copyBytes(ephemeralPair.privateKey)
        };
    }
    // HB-795 addendum 58: the snapshot boundary refuses
    // the same adv/private equality normalize refuses —
    // a rollback snapshot must not carry material the
    // normalization boundary rejects (the addendum 30
    // shape).
    assertAdvSecretNotPrivateKey(copy.advSecretKey, [identityPair, noisePair, copy.pairingEphemeralKeyPair]);
    if (pairingCodeRefCopy !== undefined) {
        copy.pairingCodeRef = pairingCodeRefCopy;
    }
    if (pairingCodeGeneratedAtRaw !== undefined) {
        if (!isEpochMs(pairingCodeGeneratedAtRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be an epoch-millisecond safe integer');
        }
        copy.pairingCodeGeneratedAt = pairingCodeGeneratedAtRaw;
    }
    // HB-795 addendum 112 / HB-974 addendum 79: the
    // snapshot boundary takes the same provisional
    // coherence and far-future bound as normalize.
    assertProvisionalPairingCoherence({
        pairingCode: copy.pairingCode !== undefined,
        pairingEphemeralKeyPair: copy.pairingEphemeralKeyPair !== undefined,
        pairingCodeRef: copy.pairingCodeRef !== undefined,
        pairingCodeGeneratedAt: copy.pairingCodeGeneratedAt,
        registered: copy.me !== undefined && isRegisteredIdentityId(copy.me.id)
    });
    if (lastAccountSyncTimestampRaw !== undefined) {
        if (!isEpochSeconds(lastAccountSyncTimestampRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.lastAccountSyncTimestamp must be an epoch-second safe integer within the year-2100 ceiling');
        }
        // HB-974 addendum 47: the snapshot boundary heals a
        // far-future mark the same way (see
        // isFarFutureEpochSeconds).
        if (!isFarFutureEpochSeconds(lastAccountSyncTimestampRaw)) {
            copy.lastAccountSyncTimestamp = lastAccountSyncTimestampRaw;
        }
    }
    if (lastPropHashRaw !== undefined) {
        if (typeof lastPropHashRaw !== 'string' || lastPropHashRaw.trim().length === 0 || lastPropHashRaw.length > MAX_PROP_HASH_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(lastPropHashRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.lastPropHash must be a non-empty string within the length cap');
        }
        copy.lastPropHash = lastPropHashRaw;
    }
    // HB-1035 addendum 14: the snapshot boundary takes the same
    // app-state record verdicts as normalizeCredentials — the
    // helpers validate and copy, so a snapshot never aliases
    // the host's record objects.
    if (appStateSyncKeysRaw !== undefined) {
        copy.appStateSyncKeys = normalizeAppStateSyncKeys(appStateSyncKeysRaw);
    }
    if (appStateCollectionsRaw !== undefined) {
        copy.appStateCollections = normalizeAppStateCollections(appStateCollectionsRaw);
    }
    if (companionEncStaticRaw !== undefined) {
        if (typeof companionEncStaticRaw !== 'string' || companionEncStaticRaw.trim().length === 0 || companionEncStaticRaw.length > MAX_COMPANION_ENC_STATIC_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(companionEncStaticRaw)) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.companionEncStatic must be a non-empty string within the length cap');
        }
        copy.companionEncStatic = companionEncStaticRaw;
    }
    return copy;
};
exports.snapshotCredentials = snapshotCredentials;
const sameByteField = (a, b) => {
    if (a === undefined || b === undefined) {
        return a === b;
    }
    // fix2379 (HB-729 addendum 64): lawful bytes carrying a
    // definitive field are a failed read, equal to nothing —
    // not even to identical lawful bytes.
    if (isDefinitiveMaterial(a) || isDefinitiveMaterial(b)) {
        return false;
    }
    if (!isByteArray(a) || !isByteArray(b)) {
        return false;
    }
    const length = intrinsicByteLength(a);
    if (length !== intrinsicByteLength(b)) {
        return false;
    }
    for (let index = 0; index < length; index += 1) {
        if (a[index] !== b[index]) {
            return false;
        }
    }
    return true;
};
const sameKeyPair = (a, b) => 
// fix2379 (HB-729 addendum 64): a lawful pair record
// carrying a definitive field is equal to nothing; its
// key bytes take the same judgement in sameByteField.
a !== undefined &&
    b !== undefined &&
    !isDefinitiveMaterial(a) &&
    !isDefinitiveMaterial(b) &&
    sameByteField(a.publicKey, b.publicKey) &&
    sameByteField(a.privateKey, b.privateKey);
/** HB-1035 addendum 14: content equality over the app-state key records (order is part of the record). */
const sameAppStateSyncKeys = (a, b) => {
    if (a === undefined || b === undefined) {
        return a === b;
    }
    if (!isArrayValue(a) || !isArrayValue(b)) {
        return false;
    }
    // fix2379 (HB-729 addendum 64): see sameByteField.
    if (isDefinitiveMaterial(a) || isDefinitiveMaterial(b)) {
        return false;
    }
    // HB-924 addendum 4: pin both lengths once — reading
    // a.length again in the loop condition let a Proxy
    // length flip (2 → 1) forge equality over records
    // whose second key differed, skipping the late-save
    // repair the comparison gates.
    const aLength = a.length;
    if (aLength !== b.length) {
        return false;
    }
    for (let index = 0; index < aLength; index += 1) {
        const left = a[index];
        const right = b[index];
        if (!left ||
            !right ||
            isDefinitiveMaterial(left) ||
            isDefinitiveMaterial(right) ||
            left.keyId !== right.keyId ||
            left.keyData !== right.keyData ||
            left.fingerprint !== right.fingerprint ||
            left.timestamp !== right.timestamp) {
            return false;
        }
    }
    return true;
};
/** HB-1035 addendum 14: content equality over the app-state collection records. */
const sameAppStateCollections = (a, b) => {
    if (a === undefined || b === undefined) {
        return a === b;
    }
    if (!a || typeof a !== 'object' || isArrayValue(a) || !b || typeof b !== 'object' || isArrayValue(b)) {
        return false;
    }
    // fix2379 (HB-729 addendum 64): see sameByteField.
    if (isDefinitiveMaterial(a) || isDefinitiveMaterial(b)) {
        return false;
    }
    const aNames = Object.keys(a);
    if (aNames.length !== Object.keys(b).length) {
        return false;
    }
    for (const name of aNames) {
        const left = a[name];
        const right = b[name];
        if (!left ||
            !right ||
            isDefinitiveMaterial(left) ||
            isDefinitiveMaterial(right) ||
            left.version !== right.version ||
            left.hash !== right.hash) {
            return false;
        }
        const leftMap = left.indexValueMap;
        const rightMap = right.indexValueMap;
        if (!leftMap ||
            typeof leftMap !== 'object' ||
            !rightMap ||
            typeof rightMap !== 'object' ||
            isDefinitiveMaterial(leftMap) ||
            isDefinitiveMaterial(rightMap)) {
            return false;
        }
        const leftKeys = Object.keys(leftMap);
        if (leftKeys.length !== Object.keys(rightMap).length) {
            return false;
        }
        for (const key of leftKeys) {
            if (leftMap[key] !== rightMap[key]) {
                return false;
            }
        }
    }
    return true;
};
/**
 * HB-924 addendum 2: full content equality over every field
 * snapshotCredentials carries — identity fields, key material,
 * provisional pairing fields, and the session-sync marks
 * (lastAccountSyncTimestamp, lastPropHash) alike. The late-save
 * repair used to judge a timed-out save by identity alone, so a
 * stale snapshot that differed from live only in a mark was
 * treated as already persisted and the store silently regressed
 * to it. Compared by content because snapshots are copies. A
 * side that cannot be read (a throwing accessor, an
 * unmeasurable byte view) is equal to nothing: the repair then
 * runs, and its save re-validates through snapshotCredentials
 * and fails structured, best-effort, instead of the divergence
 * being skipped in silence.
 */
const sameCredentialsSnapshot = (a, b) => {
    try {
        if (!a || typeof a !== 'object' || isArrayValue(a) || !b || typeof b !== 'object' || isArrayValue(b)) {
            return false;
        }
        // fix2379 (HB-729 addendum 64): a lawful snapshot record
        // carrying a definitive field is a failed read, equal
        // to nothing; the nested me/pair/byte judgements below
        // take the same verdict.
        if (isDefinitiveMaterial(a) || isDefinitiveMaterial(b)) {
            return false;
        }
        // HB-924 addendum 3: pin every compared field exactly
        // once — a.me was read three times (undefined check,
        // id, name), so a getter flipping between reads forged
        // equality for credentials whose me never matched in
        // one reading, and the HB-924 repair gate was skipped.
        // The ephemeral pair had the same multi-read shape.
        const aMe = a.me;
        const bMe = b.me;
        const aEphemeral = a.pairingEphemeralKeyPair;
        const bEphemeral = b.pairingEphemeralKeyPair;
        const aIdentityKey = a.identityKey;
        const bIdentityKey = b.identityKey;
        const aNoiseKey = a.noiseKey;
        const bNoiseKey = b.noiseKey;
        const aAdvSecretKey = a.advSecretKey;
        const bAdvSecretKey = b.advSecretKey;
        const aAccountDetails = a.accountDetails;
        const bAccountDetails = b.accountDetails;
        const aPairingCodeRef = a.pairingCodeRef;
        const bPairingCodeRef = b.pairingCodeRef;
        if (a.registrationId !== b.registrationId ||
            a.pairingCode !== b.pairingCode ||
            a.pairingCodeGeneratedAt !== b.pairingCodeGeneratedAt ||
            a.lastAccountSyncTimestamp !== b.lastAccountSyncTimestamp ||
            a.lastPropHash !== b.lastPropHash ||
            a.companionEncStatic !== b.companionEncStatic) {
            return false;
        }
        // HB-1035 addendum 14: the app-state records are compared
        // by content like every other field — a stale snapshot
        // differing only in a shared key or a collection version
        // must not pass as already persisted.
        if (!sameAppStateSyncKeys(a.appStateSyncKeys, b.appStateSyncKeys) || !sameAppStateCollections(a.appStateCollections, b.appStateCollections)) {
            return false;
        }
        if ((aMe === undefined) !== (bMe === undefined) ||
            isDefinitiveMaterial(aMe) ||
            isDefinitiveMaterial(bMe) ||
            aMe?.id !== bMe?.id ||
            aMe?.name !== bMe?.name) {
            return false;
        }
        if (!sameKeyPair(aIdentityKey, bIdentityKey) || !sameKeyPair(aNoiseKey, bNoiseKey)) {
            return false;
        }
        const ephemeralEqual = aEphemeral === undefined || bEphemeral === undefined ? aEphemeral === bEphemeral : sameKeyPair(aEphemeral, bEphemeral);
        return (ephemeralEqual &&
            sameByteField(aAdvSecretKey, bAdvSecretKey) &&
            sameByteField(aAccountDetails, bAccountDetails) &&
            sameByteField(aPairingCodeRef, bPairingCodeRef));
    }
    catch {
        return false;
    }
};
exports.sameCredentialsSnapshot = sameCredentialsSnapshot;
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
    // HB-1004 addendum 125: a throwing window getter is the
    // bad-pairing-window verdict, never a raw escape.
    // HB-729 addendum 29: the closed key set binds the
    // window too — an unknown key was silently dropped by
    // the snapshot rebuild while the save resolved.
    if (window && typeof window === 'object' && !isArrayValue(window)) {
        for (const windowKey of hostRead(() => Object.keys(window))) {
            if (windowKey !== 'attempts' && windowKey !== 'windowStartedAt') {
                throw new errors_js_1.SessionError('bad-pairing-window', `a pairing attempt window carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(windowKey, 512)}"`);
            }
        }
    }
    let attempts;
    let windowStartedAt;
    try {
        attempts = window && typeof window === 'object' && !isArrayValue(window) ? window.attempts : undefined;
        windowStartedAt = window && typeof window === 'object' && !isArrayValue(window) ? window.windowStartedAt : undefined;
    }
    catch {
        throw new errors_js_1.SessionError('bad-pairing-window', 'a pairing attempt window could not be read');
    }
    if (typeof attempts !== 'number' ||
        !Number.isSafeInteger(attempts) ||
        attempts < 0 ||
        attempts > exports.MAX_PAIRING_ATTEMPTS ||
        !isEpochMs(windowStartedAt) ||
        // HB-732 addendum 4: a window start without attempts
        // exempts itself from the monotonic guard below,
        // overwrites a live spent window, and refunds the
        // pairing budget — that mirror shape stays refused.
        // HB-907 addendum 5: attempts beside a zero start
        // are a window that began at the epoch, not an
        // incoherence — a machine whose clock reads
        // exactly 0 stamps that shape, and refusing it
        // left its budget unpersistable (every restart
        // refunded it). The monotonic guard below judges
        // the epoch start as the oldest real start, so
        // the refund the addendum-3 refusal guarded
        // against stays guarded. The cleared state is
        // {0, 0}.
        (attempts === 0 && windowStartedAt > 0) ||
        (0, exports.isFarFuturePairingWindowStart)(windowStartedAt)) {
        throw new errors_js_1.SessionError('bad-pairing-window', 'a pairing attempt window needs an attempts count within the written cap and an epoch-millisecond windowStartedAt that is not far in the future');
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
        if (!this.pairingWindow) {
            return undefined;
        }
        // HB-907 addendum 4: the load domain mirrors the save
        // domain — a window stored lawfully becomes far-future
        // when the clock rolls back past the skew bound, and
        // returning it verbatim handed the machine a start the
        // save boundary refuses as corrupt. The adapter load
        // already refuses it (addendum 3); this store does too.
        return assertPairingWindowShape({ ...this.pairingWindow });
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
        if (
        // HB-907 addendum 5: only the cleared state
        // {0, 0} is never stale — an epoch-start
        // window ({attempts > 0, 0}) is the oldest
        // real start and loses to any later window.
        !(snapshot.attempts === 0 && snapshot.windowStartedAt === 0) &&
            current !== undefined &&
            !(current.attempts === 0 && current.windowStartedAt === 0) &&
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
        // HB-729 addendum 19: an unknown key on the
        // credentials object is refused before the raw view
        // below rebuilds the record from known fields — a
        // typo'd optional field (`mee`, `advSecretKy`) used
        // to vanish in that rebuild while the save resolved
        // as if the identity had landed whole. Pair records
        // take the same closed key set.
        if (creds && typeof creds === 'object' && !isArrayValue(creds)) {
            const CREDENTIAL_KEYS = new Set([
                'identityKey',
                'noiseKey',
                'registrationId',
                'me',
                'advSecretKey',
                'accountDetails',
                'pairingCode',
                'pairingEphemeralKeyPair',
                'pairingCodeRef',
                'pairingCodeGeneratedAt',
                'lastAccountSyncTimestamp',
                'lastPropHash',
                'appStateSyncKeys',
                'appStateCollections',
                'companionEncStatic'
            ]);
            for (const credsKey of hostRead(() => Object.keys(creds))) {
                if (!CREDENTIAL_KEYS.has(credsKey)) {
                    throw new errors_js_1.SessionError('bad-credentials', `credentials carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(credsKey, 512)}"`);
                }
            }
        }
        // HB-1004 add. 22/39: read each pair and field exactly once
        // into locals. The previous shape guarded one read of
        // identityKey/noiseKey/pairingEphemeralKeyPair and dereferenced
        // a later read, so a getter returning a pair then null threw
        // a raw TypeError past the structured guard.
        // HB-1004 addendum 153: every snapshot read below is
        // guarded like normalizeCredentials' — a throwing
        // identityKey/me/ephemeral getter escaped raw from
        // this save instead of the bad-credentials refusal.
        const identityKey = hostRead(() => (creds && typeof creds === 'object' && !isArrayValue(creds) ? creds.identityKey : undefined));
        const noiseKey = hostRead(() => (creds && typeof creds === 'object' && !isArrayValue(creds) ? creds.noiseKey : undefined));
        if (!identityKey ||
            typeof identityKey !== 'object' ||
            isArrayValue(identityKey) ||
            !noiseKey ||
            typeof noiseKey !== 'object' ||
            isArrayValue(noiseKey)) {
            throw new errors_js_1.SessionError('bad-credentials', 'cannot save credentials without identityKey and noiseKey pairs');
        }
        // HB-729 addendum 19: the pair records' key sets
        // are closed, like the record's above.
        for (const pairValue of [identityKey, noiseKey]) {
            for (const pairKey of hostRead(() => Object.keys(pairValue))) {
                if (pairKey !== 'publicKey' && pairKey !== 'privateKey') {
                    throw new errors_js_1.SessionError('bad-credentials', 'a credentials key pair carries an unknown key');
                }
            }
        }
        const identityPublic = hostRead(() => identityKey.publicKey);
        const identityPrivate = hostRead(() => identityKey.privateKey);
        const noisePublic = hostRead(() => noiseKey.publicKey);
        const noisePrivate = hostRead(() => noiseKey.privateKey);
        const registrationId = hostRead(() => creds.registrationId);
        const me = hostRead(() => creds.me);
        const advSecretKey = hostRead(() => creds.advSecretKey);
        const accountDetails = hostRead(() => creds.accountDetails);
        const pairingCode = hostRead(() => creds.pairingCode);
        const pairingEphemeralKeyPair = hostRead(() => creds.pairingEphemeralKeyPair);
        const pairingCodeRef = hostRead(() => creds.pairingCodeRef);
        const pairingCodeGeneratedAt = hostRead(() => creds.pairingCodeGeneratedAt);
        // HB-1035 addendum 7: the session-sync marks travel with
        // the creds — this raw view dropped them, so the add. 6
        // dirty-clean saw a perpetually first-seen mark after
        // every save/load round-trip.
        const lastAccountSyncTimestamp = hostRead(() => creds.lastAccountSyncTimestamp);
        const lastPropHash = hostRead(() => creds.lastPropHash);
        // HB-1035 addendum 14: the app-state records travel with
        // the creds like the marks above — dropping them here
        // would lose every shared key on the first save.
        const appStateSyncKeys = hostRead(() => creds.appStateSyncKeys);
        const appStateCollections = hostRead(() => creds.appStateCollections);
        const companionEncStatic = hostRead(() => creds.companionEncStatic);
        // HB-975 addendum 52: an array is not a pair at this
        // boundary either. Reading publicKey/privateKey off a
        // property-carrying array and rebuilding a plain
        // object laundered exactly the shape
        // snapshotCredentials refuses into a persisted valid
        // pair — the two invariant-B boundaries must give
        // the same verdict on the same input, so refuse any
        // present non-record ephemeral before its fields are
        // read, with snapshotCredentials' own verdict.
        if (pairingEphemeralKeyPair !== undefined &&
            (!pairingEphemeralKeyPair || typeof pairingEphemeralKeyPair !== 'object' || isArrayValue(pairingEphemeralKeyPair))) {
            throw new errors_js_1.SessionError('bad-credentials', 'credentials.pairingEphemeralKeyPair must be a key pair of 32-byte arrays');
        }
        // HB-975 addendum 72: the ephemeral pair takes the
        // same closed key set as identity/noise above — its
        // fields were read and rebuilt into the raw view, so
        // an unknown key vanished here while
        // snapshotCredentials and the adapter store refused
        // the same object (invariant B verdict divergence).
        if (pairingEphemeralKeyPair !== undefined) {
            for (const pairKey of hostRead(() => Object.keys(pairingEphemeralKeyPair))) {
                if (pairKey !== 'publicKey' && pairKey !== 'privateKey') {
                    throw new errors_js_1.SessionError('bad-credentials', 'a credentials key pair carries an unknown key');
                }
            }
        }
        const ephemeralPublic = hostRead(() => (pairingEphemeralKeyPair ? pairingEphemeralKeyPair.publicKey : undefined));
        const ephemeralPrivate = hostRead(() => (pairingEphemeralKeyPair ? pairingEphemeralKeyPair.privateKey : undefined));
        // HB-975 addendum 91: the raw view below feeds the
        // normalization boundary, which accepts base64
        // strings as key material — but this store's input
        // claims to be validated Credentials, whose byte
        // fields are bytes, and snapshotCredentials refuses
        // a string half outright. Saving through the raw
        // view laundered exactly the string material the
        // snapshot boundary rejects into a persisted valid
        // pair, so the two invariant-B boundaries gave
        // opposite verdicts on one object. Present byte
        // fields must be byte arrays here, with the
        // snapshot boundary's verdict, before the raw view
        // is built.
        for (const [label, material] of [
            ['identityKey.publicKey', identityPublic],
            ['identityKey.privateKey', identityPrivate],
            ['noiseKey.publicKey', noisePublic],
            ['noiseKey.privateKey', noisePrivate],
            ['pairingEphemeralKeyPair.publicKey', ephemeralPublic],
            ['pairingEphemeralKeyPair.privateKey', ephemeralPrivate],
            ['advSecretKey', advSecretKey],
            ['accountDetails', accountDetails],
            ['pairingCodeRef', pairingCodeRef]
        ]) {
            if (material !== undefined && !isByteArray(material)) {
                throw new errors_js_1.SessionError('bad-credentials', `credentials.${label} must be bytes, not ${typeof material}`);
            }
        }
        // Re-run the normalization boundary on the way in: a Credentials
        // object assembled by hand is validated exactly like raw input.
        // HB-975 addendum 15: presence is `!== undefined`, never
        // truthiness — a falsy-but-present optional field (an empty
        // advSecretKey string, a null me) used to vanish silently
        // here while the adapter store refused the same object, so
        // the two stores diverged on identical input. Present
        // values now reach the normalization boundary and fail
        // there, identically everywhere.
        const rawView = {
            identityKey: { public: identityPublic, private: identityPrivate },
            noiseKey: { public: noisePublic, private: noisePrivate },
            registrationId,
            ...(me !== undefined ? { me } : {}),
            ...(advSecretKey !== undefined ? { advSecretKey } : {}),
            ...(accountDetails !== undefined ? { accountDetails } : {}),
            ...(pairingCode !== undefined ? { pairingCode } : {}),
            ...(pairingEphemeralKeyPair !== undefined
                ? {
                    pairingEphemeralKeyPair: {
                        public: ephemeralPublic,
                        private: ephemeralPrivate
                    }
                }
                : {}),
            ...(pairingCodeRef !== undefined ? { pairingCodeRef } : {}),
            ...(pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt } : {}),
            ...(lastAccountSyncTimestamp !== undefined ? { lastAccountSyncTimestamp } : {}),
            ...(lastPropHash !== undefined ? { lastPropHash } : {}),
            ...(appStateSyncKeys !== undefined ? { appStateSyncKeys } : {}),
            ...(appStateCollections !== undefined ? { appStateCollections } : {}),
            ...(companionEncStatic !== undefined ? { companionEncStatic } : {})
        };
        this.stored = (0, exports.snapshotCredentials)((0, exports.normalizeCredentials)(rawView));
    }
    async clear() {
        this.stored = undefined;
        // HB-732 addendum 5: the pairing budget is per
        // creds identity — clearing the credentials clears
        // the window with them, or the next identity
        // paired on this store inherits a spent budget and
        // its machine starts in `failed`.
        this.pairingWindow = undefined;
    }
}
exports.MemoryCredsStore = MemoryCredsStore;
//# sourceMappingURL=creds.js.map