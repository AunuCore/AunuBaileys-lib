"use strict";
// App-state patch builder and resync fetcher (SyncData subset).
//
// A patch is one mutation against a named collection: the action is
// encoded as a SyncActionData protobuf (index JSON + SyncActionValue),
// encrypted with the value encryption key (AES-256-CBC, IV prefixed),
// MACed, folded into the collection's LT-hash state, and sent as a
// SyncdPatch protobuf inside a 'w:sync:app:state' iq.
//
// HB-1035 addendum 14 added the receive half: fetchCollections
// issues the recorded resync fetch (one iq naming every collection
// with its persisted version, return_snapshot at version 0), and
// applies the returned SyncdSnapshot/SyncdPatch payloads through
// the same MAC chain and LT fold the send path builds with —
// every record's value MAC, the snapshot MAC and the patch MAC
// verify before any state is adopted, and a verification failure
// adopts nothing. Applied actions surface in the fetch result for
// host derivation; state application itself is core-side and
// never depends on a host patch derivation.
//
// Key material arrives through the keys provider: the client
// core backs it with the credentials' app-state key store
// (keys shared by the phone via appStateSyncKeyShare, derived
// with deriveAppStateKeyMaterial below), and a host may still
// inject its own provider. Without keys, sends throw
// 'service/requires-app-state-keys' — an honest recorded debt,
// never a silently dropped or fabricated patch.
//
// The LT-hash update here is the v3 subset the design brief fixes:
// each value MAC is expanded to the 128-byte hash width with
// HMAC-SHA256 and added/subtracted limb-wise (uint16, mod 2^16). Byte
// compatibility of this expansion with the server-side LT hash is
// verification debt; the MAC chain (index/value/snapshot/patch) follows
// the recorded construction facts exactly.
Object.defineProperty(exports, "__esModule", { value: true });
exports.labelScheduleFromAction = exports.decodeLabelScheduleAction = exports.encodeLabelScheduleAction = exports.MAX_LABEL_SCHEDULE_WINDOWS = exports.broadcastListEventFromAction = exports.broadcastListRemoveSpec = exports.broadcastListSetSpec = exports.validateBroadcastListRecord = exports.validateBroadcastListId = exports.MAX_BROADCAST_LIST_PARTICIPANTS = exports.BUSINESS_BROADCAST_LIST_API_VERSION = exports.BUSINESS_BROADCAST_LIST_COLLECTION = exports.BUSINESS_BROADCAST_LIST_SCHEMA = exports.boolAction = exports.AppStatePatcher = exports.deriveAppStateKeyMaterial = exports.APP_STATE_COLLECTIONS = exports.SYNC_ACTION_FIELD = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const crypto_js_1 = require("../kernel/session/crypto.js");
const proto_js_1 = require("../kernel/session/proto.js");
const media_js_1 = require("./media.js");
const iq_js_1 = require("./iq.js");
// HB-1004 addenda 219/231/233: shape probes and catch-block
// classifications must survive a revoked Proxy —
// `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once
// the proxy is revoked. A value that cannot answer its
// own shape is simply not that shape: false here lets
// every site's structured refusal speak instead of the
// raw throw.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// A provider answer is lawful only as undefined (absent) or
// a non-array object; a primitive or array answer is a
// provider verdict, never an absent value.
// fix2127 (HB-1015 addendum 111): a definitive record —
// { acknowledged: false } or a non-empty error field — is
// that same verdict, not present material; it used to read
// as hasKeys=true and misdiagnose as requires-app-state-keys.
// A throwing definitive-field getter is guarded and reads
// as the refusal (fail-closed), never a raw escape.
// fix2486/fix2487 (HB-1035 addenda 65/66): the judgement
// takes the canonical form — a non-empty errors field
// refuses too, and array/bytes carriers are judged like
// records (key material, schedule bytes, windows/days).
// The one prior caller, isProviderRefusal, already refused
// arrays outright, so only its errors verdict widens.
const isDefinitiveRefusalRecord = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const isRefusal = (field) => field !== undefined &&
            field !== null &&
            field !== '' &&
            field !== false &&
            field !== 0 &&
            !(isArrayValue(field) && field.length === 0);
        return isRefusal(record['error']) || isRefusal(record['errors']);
    }
    catch {
        return true;
    }
};
const isProviderRefusal = (value) => value !== undefined && (typeof value !== 'object' || value === null || isArrayValue(value) || isDefinitiveRefusalRecord(value));
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isMapValue = (value) => {
    try {
        return value instanceof Map;
    }
    catch {
        return false;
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
// HB-1004 addendum 220: typeof answers 'function' for a
// revoked callable, yet every call throws — a dead port
// slot must fail the construction verdict, not first use.
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
/** SyncActionValue field numbers (wire facts from the generated schema). */
// HB-988 add. 2: frozen — `as const` is type-level only, and the
// live reads in chats/contacts meant one host mutation of this
// export (archive: 17 -> 2) silently retargeted every later patch
// in the process at the wrong action field.
exports.SYNC_ACTION_FIELD = Object.freeze({
    star: 2,
    contact: 3,
    mute: 4,
    pin: 5,
    archive: 17,
    markRead: 20,
    clearChat: 21,
    deleteChat: 22,
    favorites: 56,
    // D-2945-A: label notification schedule (field 105).
    labelSchedule: 105
});
const OPERATION_VALUE = { SET: 0, REMOVE: 1 };
/** MAC operation byte (construction fact): SET = 0x01, REMOVE = 0x02. */
const OPERATION_MAC_BYTE = { SET: 0x01, REMOVE: 0x02 };
/**
 * HB-1035 addendum 14: the collections the recorded resync
 * fetch names, in wire order.
 */
exports.APP_STATE_COLLECTIONS = Object.freeze([
    'critical_block',
    'critical_unblock_low',
    'regular_high',
    'regular_low',
    'regular'
]);
/**
 * HB-1035 addendum 14: derive the five working keys from one
 * shared key's 32-byte keyData — HKDF-SHA256 with the
 * recorded info string, 160 bytes split into the
 * AppStateKeyMaterial fields in declaration order (the same
 * construction family the media key derivation records;
 * spec/protocol-strings-audit.md carries the string). The
 * salt is the RFC 5869 default (HashLen zero bytes), which
 * hkdfSync takes explicitly.
 */
const deriveAppStateKeyMaterial = (keyId, keyData) => {
    // HB-1004 addendum 219: judged on the intrinsic length,
    // never a shadowed own-property claim — a 16-byte view
    // claiming 32 passed the plain length gate and hkdfSync
    // threw a raw Node TypeError. An unmeasurable view
    // reports -1 and takes this structured refusal; the
    // intrinsic copy is what HKDF consumes.
    // fix2486 (HB-1035 addendum 65): key bytes carrying
    // definitive failure fields are a key read marked
    // failed — deriving working keys from them planted
    // refused material. Same verdict as error-only key
    // material, per field.
    if (isDefinitiveRefusalRecord(keyId) || !isByteArray(keyId) || (0, safe_render_js_1.intrinsicByteLength)(keyId) === 0 || (0, safe_render_js_1.intrinsicByteLength)(keyId) > MAX_KEY_ID_BYTES) {
        throw new errors_js_1.KernelError('service/requires-app-state-keys', 'app-state key derivation needs a keyId within the written cap', { field: 'keyId' });
    }
    if (isDefinitiveRefusalRecord(keyData) || !isByteArray(keyData) || (0, safe_render_js_1.intrinsicByteLength)(keyData) !== 32) {
        throw new errors_js_1.KernelError('service/requires-app-state-keys', 'app-state key derivation needs exactly 32 bytes of keyData', { field: 'keyData' });
    }
    const derived = new Uint8Array((0, node_crypto_1.hkdfSync)('sha256', (0, safe_render_js_1.copyIntrinsicBytes)(keyData), new Uint8Array(32), 'WhatsApp Mutation Keys', 160));
    const part = (index) => derived.subarray(index * 32, index * 32 + 32);
    return {
        keyId: (0, safe_render_js_1.copyIntrinsicBytes)(keyId),
        indexKey: part(0),
        valueEncryptionKey: part(1),
        valueMacKey: part(2),
        snapshotMacKey: part(3),
        patchMacKey: part(4)
    };
};
exports.deriveAppStateKeyMaterial = deriveAppStateKeyMaterial;
const APP_STATE_PATCH_SPEC_KEYS = new Set([
    'collection',
    'index',
    'apiVersion',
    'operation',
    'actionField',
    'actionInner',
    'timestampMs',
    'deviceIndex'
]);
const HASH_WIDTH = 128;
const MAX_COLLECTIONS = 16;
/** HB-982 addendum 80: ceiling on live index entries per collection — adoption past it refuses, and a SET that would grow the map past it refuses instead of evicting silently (invariant A). */
const MAX_INDEX_VALUE_ENTRIES = 16_384;
/** HB-982 addendum 80: most parts one patch index may carry (the recorded indexes name at most five). */
const MAX_INDEX_PARTS = 16;
/** HB-593 addendum 5: largest keyId the key gate accepts — a server-issued key id is a short opaque byte string, and an unbounded one fed an unbounded HMAC input on every patch. The bound sits well past the 255-byte trailer-wrap point so the full-width trailer encoding stays load-bearing. */
const MAX_KEY_ID_BYTES = 1024;
/** HB-982 addendum 90: largest encoded inner action one patch may carry — genuine inner actions are tens of bytes (a bool, a contact name); past this bound the patch is bulk data wearing an action's clothes, and building it materialises megabytes of ciphertext for one mutation. */
const MAX_ACTION_INNER_BYTES = 65_536;
/** Largest field number the protobuf wire format allows (2^29 - 1), mirrored for the actionField boundary check. */
const MAX_ACTION_FIELD = 536_870_911;
/** HB-974 addendum 42: the tree's epoch-millisecond ceiling (year 2100) — a patch timestamp past it names a moment no store in this tree can write. */
const MAX_EPOCH_MS = 4_102_444_800_000;
/** HB-974 addendum 45: the widest wire device field is a uint16 (jid.ts formatJid) — a patch deviceIndex past it names a device no JID in this tree can represent. */
const MAX_DEVICE_INDEX = 65_535;
/** HB-982 addendum 99: most patches one collection may hold unsettled (running plus queued) — the apply chain used to accept every patch behind a stuck query, each link retaining its spec snapshot with no refusal or backpressure (invariant A). Sized like the send queue's default bound. */
const MAX_APPLY_QUEUE_DEPTH = 500;
const hmacSha256 = (key, data) => {
    return new Uint8Array((0, node_crypto_1.createHmac)('sha256', key).update(data).digest());
};
const hmacSha512Truncated = (key, data) => {
    return new Uint8Array((0, node_crypto_1.createHmac)('sha512', key).update(data).digest()).subarray(0, 32);
};
const concatBytes = (parts) => {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
};
/** 8-byte network-order rendering of a version (construction fact: value in the low word). */
const versionBytes = (version) => {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setUint32(4, version >>> 0, false);
    return out;
};
const aesEncryptPrefixed = (plaintext, key) => {
    const iv = (0, node_crypto_1.randomBytes)(16);
    const cipher = (0, node_crypto_1.createCipheriv)('aes-256-cbc', key, iv);
    return concatBytes([new Uint8Array(iv), new Uint8Array(cipher.update(plaintext)), new Uint8Array(cipher.final())]);
};
/** HB-1035 addendum 14: receive-side caps — a hostile or corrupt sync payload refuses structured instead of folding unbounded records. */
const MAX_PATCHES_PER_FETCH = 1024;
const MAX_MUTATIONS_PER_PATCH = 1024;
const MAX_FETCH_ROUNDS = 8;
const MAX_SYNC_PAYLOAD_BYTES = 8 * 1024 * 1024;
// fix1748 (HB-1035 addendum 63): one fetchCollections downloads at
// most one snapshot blob per collection slot in total bytes —
// duplicate candidates naming the same blob resolve from the
// per-fetch cache below instead of re-downloading per candidate
// and per snapshot-retry round.
const MAX_FETCH_SNAPSHOT_DOWNLOAD_BYTES = MAX_COLLECTIONS * MAX_SYNC_PAYLOAD_BYTES;
const VALUE_MAC_BYTES = 32;
/** HB-1035 addendum 14: structured resync refusal — the collection adopts nothing. */
const syncFailed = (collection, reason) => new errors_js_1.KernelError('service/app-state-sync-failed', `app-state resync for collection ${collection} failed verification: ${reason}`, {
    collection,
    reason
});
/** HB-1035 addendum 14: constant-time MAC comparison; unequal lengths never compare equal. */
const macEquals = (a, b) => a.length === b.length && (0, node_crypto_1.timingSafeEqual)(a, b);
const aesDecryptPrefixed = (encValue, key, collection) => {
    // IV (16) + at least one padded block (16): anything shorter
    // is not an AES-256-CBC payload this construction produced.
    if (encValue.length < 32 || (encValue.length - 16) % 16 !== 0) {
        throw syncFailed(collection, 'record value is not a well-formed encrypted payload');
    }
    try {
        const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-cbc', key, encValue.subarray(0, 16));
        return concatBytes([new Uint8Array(decipher.update(encValue.subarray(16))), new Uint8Array(decipher.final())]);
    }
    catch {
        throw syncFailed(collection, 'record value did not decrypt');
    }
};
/** HB-1035 addendum 14: guarded protobuf field readers over readProtoFields output. */
const fieldsBytes = (fields, field) => {
    const out = [];
    for (const entry of fields) {
        if (entry.field === field && entry.wire === 2 && entry.bytes !== undefined) {
            out.push(entry.bytes);
        }
    }
    return out;
};
const fieldBytesOne = (fields, field) => fieldsBytes(fields, field)[0];
const fieldVarintNum = (fields, field) => {
    for (const entry of fields) {
        if (entry.field === field && entry.wire === 0 && entry.varint !== undefined) {
            return entry.varint <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(entry.varint) : undefined;
        }
    }
    return undefined;
};
const readSyncFields = (bytes, collection, what) => {
    if (bytes.length > MAX_SYNC_PAYLOAD_BYTES) {
        throw syncFailed(collection, `${what} exceeds the payload cap`);
    }
    try {
        return (0, proto_js_1.readProtoFields)(bytes);
    }
    catch {
        throw syncFailed(collection, `${what} is not well-formed protobuf`);
    }
};
/** HB-1035 addendum 14: the keyId a Syncd* keyId message ({keyId: bytes}) names. */
const keyIdOfMessage = (bytes, collection, what) => {
    if (bytes === undefined) {
        throw syncFailed(collection, `${what} carries no keyId`);
    }
    const keyId = fieldBytesOne(readSyncFields(bytes, collection, what), 1);
    if (keyId === undefined || keyId.length === 0 || keyId.length > MAX_KEY_ID_BYTES) {
        throw syncFailed(collection, `${what} carries an unusable keyId`);
    }
    return keyId;
};
/** HB-1035 addendum 14: the version a Syncd* version message ({version: varint}) names. */
const versionOfMessage = (bytes, collection, what) => {
    if (bytes === undefined) {
        throw syncFailed(collection, `${what} carries no version`);
    }
    const version = fieldVarintNum(readSyncFields(bytes, collection, what), 1);
    if (version === undefined || version > 0xfffffffe) {
        throw syncFailed(collection, `${what} carries an unusable version`);
    }
    return version;
};
// fix1311: the snapshot locator judges by the downloader's
// own predicate — the looser local copy admitted paths
// ('/v/../secret', '/v/%2e%2e/x', queries, C1 controls)
// the media boundary then refused, and the refusal landed
// as a snapshot failure with no retry instead of the
// reference being judged unusable here.
// HB-1035 addendum 50: server-issued snapshot directPaths carry
// their auth query; the plain media predicate refused every
// genuine external reference before any download (diag.15b).
// HB-1035 addendum 52: the addendum-50 predicate still refused
// the genuine server shape on the live server (diag.16). The
// snapshot validator now uses the server-issued variant
// (base64 query values, full-URL form normalized) and a
// rejection names the locator's shape — lengths, segment and
// charset flags, query key names only, never values — so the
// next field capture identifies the exact clause instead of
// repeating the same opaque refusal.
const snapshotDirectPathShape = (value) => {
    const queryStart = value.indexOf('?');
    const pathname = queryStart === -1 ? value : value.slice(0, queryStart);
    const query = queryStart === -1 ? '' : value.slice(queryStart + 1);
    const segments = pathname.split('/').slice(1);
    const pairs = query.length === 0 ? [] : query.split('&');
    const keys = pairs.map((pair) => pair.slice(0, Math.max(pair.indexOf('='), 0))).filter((key) => /^[A-Za-z0-9_-]+$/.test(key)).slice(0, 8);
    return [
        `len=${value.length}`,
        `http=${/^https?:\/\//.test(value) ? 1 : 0}`,
        `segs=${segments.length}`,
        `emptySeg=${segments.some((segment) => segment.length === 0) ? 1 : 0}`,
        `dotSeg=${segments.some((segment) => segment === '.' || segment === '..') ? 1 : 0}`,
        `encSep=${/%(?:2e|2f|5c)/i.test(pathname) ? 1 : 0}`,
        `qkeys=${keys.join(',')}`,
        `vEq=${pairs.some((pair) => pair.slice(pair.indexOf('=') + 1).includes('=')) ? 1 : 0}`,
        `vSlash=${pairs.some((pair) => pair.slice(pair.indexOf('=') + 1).includes('/')) ? 1 : 0}`,
        `secondQ=${query.includes('?') ? 1 : 0}`,
        `frag=${value.includes('#') ? 1 : 0}`,
        `bslash=${value.includes('\\') ? 1 : 0}`
    ].join(' ');
};
const normalizeSnapshotDirectPath = (value) => (0, media_js_1.normalizeServerIssuedDirectPath)(value);
/**
 * HB-1035 addendum 45: classify a snapshot node's bytes.
 * An inline SyncdSnapshot carries version(1) + records(2)
 * + MAC(3) + keyId(4) and no field 5; an
 * ExternalBlobReference carries mediaKey(1) +
 * directPath(2) + fileSha256(5). Field 5 is the
 * discriminator the two shapes never share. Returns the
 * parsed reference for the external shape, undefined for
 * anything else (the inline fold then judges it, and
 * refuses malformed bytes structured).
 */
const parseExternalSnapshotRef = (fields, collection) => {
    const fileSha256 = fieldBytesOne(fields, 5);
    if (fileSha256 === undefined) {
        return undefined;
    }
    const mediaKey = fieldBytesOne(fields, 1);
    const directPathBytes = fieldBytesOne(fields, 2);
    const fileEncSha256 = fieldBytesOne(fields, 6);
    const fileSizeBytes = fieldVarintNum(fields, 4);
    if (mediaKey === undefined || mediaKey.length !== 32 || fileSha256.length !== 32 || directPathBytes === undefined) {
        throw syncFailed(collection, 'the external snapshot reference is malformed');
    }
    if (fileEncSha256 !== undefined && fileEncSha256.length !== 32) {
        throw syncFailed(collection, 'the external snapshot reference carries an unusable encrypted-blob hash');
    }
    if (fileSizeBytes !== undefined && fileSizeBytes > MAX_SYNC_PAYLOAD_BYTES) {
        throw syncFailed(collection, 'the external snapshot reference names a blob past the payload cap');
    }
    let directPath;
    try {
        directPath = new TextDecoder('utf-8', { fatal: true }).decode(directPathBytes);
    }
    catch {
        throw syncFailed(collection, 'the external snapshot reference directPath is not UTF-8');
    }
    const normalizedDirectPath = normalizeSnapshotDirectPath(directPath);
    if (normalizedDirectPath === undefined) {
        throw syncFailed(collection, `the external snapshot reference carries an unusable directPath (${snapshotDirectPathShape(directPath)})`);
    }
    return {
        mediaKey: new Uint8Array(mediaKey),
        directPath: normalizedDirectPath,
        ...(fileSizeBytes !== undefined ? { fileSizeBytes } : {}),
        fileSha256: new Uint8Array(fileSha256),
        ...(fileEncSha256 !== undefined ? { fileEncSha256: new Uint8Array(fileEncSha256) } : {})
    };
};
/** HB-1035 addendum 14: parse one SyncdRecord (index/value/keyId messages) without trusting any of it. */
const parseSyncdRecord = (bytes, collection) => {
    const fields = readSyncFields(bytes, collection, 'sync record');
    const indexMessage = fieldBytesOne(fields, 1);
    const valueMessage = fieldBytesOne(fields, 2);
    const keyId = keyIdOfMessage(fieldBytesOne(fields, 3), collection, 'sync record');
    if (indexMessage === undefined || valueMessage === undefined) {
        throw syncFailed(collection, 'sync record is missing its index or value');
    }
    const indexMac = fieldBytesOne(readSyncFields(indexMessage, collection, 'sync record index'), 1);
    if (indexMac === undefined || indexMac.length !== VALUE_MAC_BYTES) {
        throw syncFailed(collection, 'sync record index is not a 32-byte index MAC');
    }
    const valueBlob = fieldBytesOne(readSyncFields(valueMessage, collection, 'sync record value'), 1);
    if (valueBlob === undefined || valueBlob.length <= VALUE_MAC_BYTES) {
        throw syncFailed(collection, 'sync record value is too short to carry a value MAC');
    }
    return {
        indexMac,
        encValue: valueBlob.subarray(0, valueBlob.length - VALUE_MAC_BYTES),
        valueMac: valueBlob.subarray(valueBlob.length - VALUE_MAC_BYTES),
        keyId
    };
};
/**
 * HB-1035 addendum 14: parse one decrypted SyncActionData —
 * index JSON (field 1) and SyncActionValue (field 2: timestamp
 * varint at field 1, the action at its own field). The record
 * already passed MAC verification when this runs, so a
 * malformed payload is an integrity failure, not data to
 * surface partially.
 */
const parseSyncActionData = (plaintext, collection, operation) => {
    const fields = readSyncFields(plaintext, collection, 'sync action data');
    const indexBytes = fieldBytesOne(fields, 1);
    const valueBytes = fieldBytesOne(fields, 2);
    if (indexBytes === undefined || valueBytes === undefined) {
        throw syncFailed(collection, 'sync action data is missing its index or value');
    }
    let index;
    try {
        index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(indexBytes));
    }
    catch {
        throw syncFailed(collection, 'sync action index is not JSON');
    }
    if (!isArrayValue(index) ||
        index.length === 0 ||
        index.length > MAX_INDEX_PARTS ||
        !index.every((part) => (0, iq_js_1.isCleanIdentifier)(part))) {
        throw syncFailed(collection, 'sync action index is not a clean index array');
    }
    const valueFields = readSyncFields(valueBytes, collection, 'sync action value');
    // HB-974 addendum 48: the action timestamp takes the
    // epoch domain — an absent, zero, or past-ceiling value
    // is not a usable action time and fails the sync
    // instead of surfacing as a year-1970 or year-2100+
    // action the host would order history by.
    const timestampMs = fieldVarintNum(valueFields, 1);
    if (timestampMs === undefined || timestampMs < 1 || timestampMs > MAX_EPOCH_MS) {
        throw syncFailed(collection, 'sync action timestamp is outside the epoch domain');
    }
    let actionField = 0;
    let actionInner = new Uint8Array(0);
    for (const entry of valueFields) {
        if (entry.field !== 1 && entry.wire === 2 && entry.bytes !== undefined) {
            actionField = entry.field;
            actionInner = entry.bytes;
            break;
        }
    }
    return { collection, index: index, operation, actionField, timestampMs, actionInner };
};
/**
 * HB-1035 addendum 49: expand a 32-byte value MAC to the
 * hash width the way the wire LT hash does — HKDF-SHA256
 * over the value MAC with the recorded info string. The
 * previous HMAC-block expansion matched only this
 * library's own test oracle, never the server fold: every
 * real snapshot/patch MAC verification failed and seeded
 * legacy state read as incoherent.
 */
const LT_EXPAND_INFO = new TextEncoder().encode('WhatsApp Patch Integrity');
const expandMac = (valueMac) => (0, crypto_js_1.hkdfSha256)(valueMac, new Uint8Array(0), LT_EXPAND_INFO, HASH_WIDTH);
/** Add (sign=+1) or subtract (sign=-1) an expanded MAC from the hash, limb-wise. */
const mixHash = (hash, expanded, sign) => {
    const out = new Uint8Array(HASH_WIDTH);
    const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const hashView = view(hash);
    const expView = view(expanded);
    const outView = view(out);
    for (let limb = 0; limb < HASH_WIDTH / 2; limb++) {
        const value = (hashView.getUint16(limb * 2, true) + sign * expView.getUint16(limb * 2, true)) & 0xffff;
        outView.setUint16(limb * 2, value, true);
    }
    return out;
};
/**
 * Deep-copy an index value map (HB-928): the map AND each
 * Uint8Array valueMac. A shallow `new Map(map)` left the values
 * aliased with live state, so a host mutating a "read-only
 * snapshot" (or its own snapshot after handing it in) corrupted
 * the LT-hash and the next patch's MACs — the same aliasing class
 * as HB-794's copyGroupMetadata.
 */
const copyIndexValueMap = (map) => 
// HB-1004 addendum 158: copy through the intrinsic bytes —
// a Proxy-wrapped value view made the plain copy
// constructor throw a raw TypeError.
new Map([...map].map(([key, value]) => [key, (0, safe_render_js_1.copyIntrinsicBytes)(value)]));
const freshState = () => {
    return { version: 0, hash: new Uint8Array(HASH_WIDTH), indexValueMap: new Map() };
};
/**
 * The one shape check every adopted collection state must pass,
 * whichever path it arrives by (a resync snapshot or the keys
 * provider): an integer non-negative version, a hash of exactly the
 * LT width, and a real index map. A state that fails is rejected with
 * a structured error — never silently normalised, because folding a
 * patch over a substituted zero hash while keeping the version would
 * poison the collection's LT-hash without any signal (HB-593).
 */
const assertValidCollectionState = (collection, state) => {
    // HB-1004 add. 44: snapshot each field exactly once and return
    // the copy. The assert used to read version/hash/indexValueMap
    // and the storage path read them again, so a getter flipping
    // after the assert stored version -9, a 4-byte hash, or a map
    // built from a string — and the next patch then threw a raw
    // RangeError folding over the short hash.
    let version;
    let hash;
    let indexValueMap;
    try {
        version = state?.version;
        hash = state?.hash;
        indexValueMap = state?.indexValueMap;
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection state could not be read (an accessor threw)', { collection });
    }
    if (!state ||
        isArrayValue(state) ||
        typeof version !== 'number' ||
        !Number.isInteger(version) ||
        version < 0 ||
        // HB-593 add. 2: cap below the uint32 wrap. The MACs fold
        // versionBytes' low word while the iq attr, the patch
        // varint and the stored state carry the full value, so a
        // version at or past 2^32 - 1 builds a patch whose MAC the
        // server can never verify against the version it sees.
        version > 0xfffffffe ||
        !isByteArray(hash) ||
        // HB-1004 addendum 158: judge the intrinsic length — a
        // Proxy-wrapped hash view made the plain length read
        // (and the copy below) throw a raw TypeError.
        (0, safe_render_js_1.intrinsicByteLength)(hash) !== HASH_WIDTH ||
        !isMapValue(indexValueMap)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection state must carry an integer version, a 128-byte hash and an index map', { collection });
    }
    // HB-593 add. 1: every entry must be a non-empty index key
    // naming a full 32-byte value MAC. A non-bytes or short value
    // used to be coerced by the copy into an empty/short MAC while
    // the version was kept, so the next patch folded expandMac
    // over a fabricated MAC and poisoned the LT-hash silently.
    // Snapshot the entries once so validation and the copy read
    // the same values.
    // HB-982 addendum 80: the snapshot walk is bounded by the
    // entry ceiling — an adopted map past it used to be copied
    // whole, however large, and the live map then grew without
    // a ceiling.
    const entries = [];
    try {
        for (const [key, value] of indexValueMap) {
            if (entries.length >= MAX_INDEX_VALUE_ENTRIES) {
                throw new errors_js_1.KernelError('service/invalid-request', `app-state collection state index map exceeds the ${MAX_INDEX_VALUE_ENTRIES}-entry ceiling`, {
                    collection
                });
            }
            if (typeof key !== 'string' || key.length === 0 || !isByteArray(value) || (0, safe_render_js_1.intrinsicByteLength)(value) !== 32) {
                throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection state must carry an integer version, a 128-byte hash and an index map', { collection });
            }
            entries.push([key, (0, safe_render_js_1.copyIntrinsicBytes)(value)]);
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection state index map could not be read (an accessor threw)', { collection });
    }
    // HB-593 addendum 8: shape is not coherence. The LT
    // hash is the unkeyed fold of the indexValueMap alone,
    // so a state whose hash is not that fold — or a
    // version-0 state carrying entries, which only exist
    // after a patch — is corrupt, however well-shaped:
    // adopting it seeded patches over a poisoned hash and
    // fork-refused the same-version server snapshot that
    // could heal it. Refuse it here so every adoption
    // path (provider seeding, resync) judges coherence.
    let folded = new Uint8Array(HASH_WIDTH);
    for (const [, valueMac] of entries) {
        folded = mixHash(folded, expandMac(valueMac), 1);
    }
    const hashBytes = (0, safe_render_js_1.copyIntrinsicBytes)(hash);
    if ((version === 0 && entries.length > 0) || !(0, node_crypto_1.timingSafeEqual)(folded, hashBytes)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection state hash does not fold from its index map', { collection });
    }
    return {
        version: version,
        hash: hashBytes,
        indexValueMap: new Map(entries)
    };
};
class AppStatePatcher {
    keysProvider;
    name = 'appstate';
    /**
     * HB-1004 addendum 221: the port.query slot, snapshotted
     * and bound at construction (the PairingCodeManager
     * shape) — the constructor used to validate the slot
     * once and then read `this.port.query` live at every
     * send, so a getter flipping after construction (or a
     * mutated shared port object) threw a raw TypeError out
     * of applyPatch/fetchCollections.
     */
    queryPort;
    /** HB-1035 addendum 45: the external-snapshot download slot, snapshotted and bound at construction like queryPort. */
    downloadSnapshotMedia;
    states = new Map();
    /** Per-collection tail of the apply queue: patches to one collection run in order. */
    applyQueue = new Map();
    /** HB-982 addendum 99: unsettled patches per collection (running plus queued); entries drop as their patches settle, and dispose() clears the map with the queue. */
    applyQueueDepth = new Map();
    /** Bumped by dispose() so patches still queued at dispose never compute or send (HB-631 add. 2). */
    generation = 0;
    /** fix1310: resolvers of downloads waiting on dispose; dispose() settles every one. */
    disposeWaiters = new Set();
    snapshotDownloadTimeoutMs;
    constructor(port, keysProvider, snapshotDownloader, options) {
        this.keysProvider = keysProvider;
        // fix1310: the external-download bound, sanitised at
        // the boundary like every other numeric option.
        let timeoutOption;
        try {
            timeoutOption = options?.snapshotDownloadTimeoutMs;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher options could not be read', {});
        }
        if (timeoutOption !== undefined && (typeof timeoutOption !== 'number' || !Number.isFinite(timeoutOption) || timeoutOption <= 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher snapshotDownloadTimeoutMs must be a positive finite number when supplied', {});
        }
        this.snapshotDownloadTimeoutMs = Math.min(Math.trunc(timeoutOption ?? 60_000), 2_147_483_647);
        // HB-785: a null port used to be stored verbatim and surface
        // as a raw TypeError on the first applyPatch (port.query), so
        // refuse it at construction with a structured error instead
        // (mirrors HB-776 GroupsService).
        if (typeof port !== 'object' || port === null || isArrayValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher requires a session port', {});
        }
        // HB-975 addendum 54: the required port slot was never
        // checked — a port {} constructed cleanly and the
        // first applyPatch died raw. HB-1004 addendum 158:
        // the slot reads are pinned under a guard, so a
        // throwing getter takes the same structured refusal.
        let querySlot;
        try {
            querySlot = port.query;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher port.query could not be read', {});
        }
        // HB-1004 addendum 220: typeof answers 'function'
        // for a revoked callable — the dead slot used to
        // pass construction and throw a raw TypeError at
        // the first applyPatch. Liveness is part of the
        // verdict, judged before the snapshot below binds.
        if (typeof querySlot !== 'function' || !isLiveCallable(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher port.query must be a function', {});
        }
        this.queryPort = querySlot.bind(port);
        if (keysProvider !== undefined) {
            if (typeof keysProvider !== 'object' || keysProvider === null || isArrayValue(keysProvider)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher keysProvider must be an object with a keys() method', {});
            }
            let keysSlot;
            try {
                keysSlot = keysProvider.keys;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher keysProvider.keys could not be read', {});
            }
            // HB-1004 addendum 220 (same verdict class): a
            // revoked keys() callable is a dead required
            // slot, refused at construction like port.query.
            if (typeof keysSlot !== 'function' || !isLiveCallable(keysSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher keysProvider must be an object with a keys() method', {});
            }
        }
        // HB-1035 addendum 45: the snapshot downloader is
        // optional, but a supplied one takes the same
        // construction verdicts as the other slots — a
        // dead downloadMedia must not surface as a raw
        // throw at the first external snapshot.
        if (snapshotDownloader !== undefined) {
            if (typeof snapshotDownloader !== 'object' || snapshotDownloader === null || isArrayValue(snapshotDownloader)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher snapshotDownloader must be an object with a downloadMedia() method', {});
            }
            let downloadSlot;
            try {
                downloadSlot = snapshotDownloader.downloadMedia;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher snapshotDownloader.downloadMedia could not be read', {});
            }
            if (typeof downloadSlot !== 'function' || !isLiveCallable(downloadSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher snapshotDownloader must be an object with a downloadMedia() method', {});
            }
            this.downloadSnapshotMedia = downloadSlot.bind(snapshotDownloader);
        }
    }
    start() { }
    dispose() {
        this.states.clear();
        this.applyQueue.clear();
        this.applyQueueDepth.clear();
        // HB-631 add. 2: clearing the queue map does not cancel the
        // promise chains already scheduled on it. A patch queued
        // behind an in-flight one used to compute and SEND after
        // dispose from a fresh version-0 state the server never
        // held, resurrecting state in the disposed patcher. The
        // generation bump makes every queued run refuse before it
        // computes; a call made after dispose captures the new
        // generation and works as before.
        this.generation += 1;
        // fix1310: an external snapshot download in flight
        // settles now instead of whenever the port answers —
        // the generation check alone only spoke after the
        // download settled, so a download that never settles
        // wedged the resync (and every coalesced caller)
        // past dispose.
        for (const settle of this.disposeWaiters) {
            settle();
        }
        this.disposeWaiters.clear();
    }
    /** True when key material is available and patches can be sent. */
    get hasKeys() {
        return this.callKeys() !== undefined;
    }
    /**
     * HB-676 add. 16: the keys provider is a host injection — a
     * keys()/state() that THROWS when called used to escape
     * buildPatchNode/applyPatch as a raw host error. Wrap both
     * call sites into a structured KernelError, the
     * MediaService.clockNow pattern.
     */
    callKeys() {
        let provided;
        try {
            provided = this.keysProvider?.keys();
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider threw when its keys were read', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-1015 addendum 70 (fix1907): a false/null answer
        // is not absent key material — hasKeys read it as
        // present (false/null !== undefined) and applyPatch
        // misdiagnosed it as keys-not-yet-available. It
        // takes the provider verdict; only undefined is
        // absent. Addendum 100 (fix2021): every other
        // primitive/array answer is that same verdict.
        if (isProviderRefusal(provided)) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider answered no key material', {});
        }
        return provided;
    }
    callState(collection) {
        let provided;
        try {
            provided = this.keysProvider?.state?.(collection);
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider threw when its collection state was read', {
                collection,
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-1015 addendum 69 (fix1906): a false/null answer
        // is not an absent collection state — adopting a
        // fresh version-0 state diverged the LT hash from
        // the state the provider actually holds. It takes
        // the provider verdict; only undefined is fresh.
        // Addendum 99 (fix2020): every other primitive/array
        // answer is that same verdict, falsy ones included.
        if (isProviderRefusal(provided)) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider answered no collection state', {
                collection
            });
        }
        return provided;
    }
    /** HB-1035 addendum 14: the keysFor twin of callKeys — a throwing provider is a structured refusal. */
    callKeysFor(keyId) {
        let provided;
        try {
            provided = this.keysProvider?.keysFor?.(keyId);
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider threw when its keys were read for a key id', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-1015 addendum 83 (fix1950) + addendum 101
        // (fix2034): a false/null or other primitive/array
        // answer is not absent key material — it blocked
        // the newest-material fallback in resolveKeys and
        // misdiagnosed a held key as missing. It takes the
        // provider verdict; only undefined is absent.
        if (isProviderRefusal(provided)) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider answered no key material for a key id', {});
        }
        return provided;
    }
    /**
     * HB-1035 addendum 14: resolve the key material a received
     * record names — the provider's keysFor when it answers,
     * else the newest material when the record names it. A
     * record naming a key this client does not hold fails the
     * collection's verification; unverified state is never
     * adopted.
     */
    resolveKeys(keyId, collection) {
        const named = this.callKeysFor(keyId);
        if (named !== undefined) {
            return this.validateKeyMaterial(named);
        }
        const latest = this.requireKeys();
        if (latest.keyId.length === keyId.length && (0, node_crypto_1.timingSafeEqual)(latest.keyId, keyId)) {
            return latest;
        }
        throw syncFailed(collection, 'a sync record names a key this client does not hold');
    }
    requireKeys() {
        return this.validateKeyMaterial(this.callKeys());
    }
    validateKeyMaterial(provided) {
        if (!provided || typeof provided !== 'object' || isArrayValue(provided)) {
            throw new errors_js_1.KernelError('service/requires-app-state-keys', 'app-state patches need app-state sync keys, which the v3 credentials do not carry yet; supply an AppStateKeysProvider to enable this surface', {});
        }
        // HB-1004 add. 25: snapshot each field exactly once (and
        // copy the bytes). The gates below used to read the
        // provider's object and the encoder read it again, so a
        // valueEncryptionKey getter returning 32 bytes at the gate
        // and 16 at aesEncryptPrefixed surfaced the raw crypto
        // RangeError the length gate exists to prevent.
        const snapshotField = (field) => {
            // HB-1004 addendum 143: a throwing key-field getter
            // is unusable key material, refused structurally.
            let value;
            try {
                value = provided[field];
            }
            catch {
                throw new errors_js_1.KernelError('service/requires-app-state-keys', `app-state key material field ${field} could not be read (an accessor threw)`, { field });
            }
            // HB-1004 addendum 158: the copy sat outside the
            // guard — a Proxy-wrapped key view threw a raw
            // TypeError out of the snapshot. The intrinsic
            // copy of an unmeasurable view is empty, which
            // the length gates below refuse structurally.
            return isByteArray(value) ? (0, safe_render_js_1.copyIntrinsicBytes)(value) : value;
        };
        const keys = {
            keyId: snapshotField('keyId'),
            indexKey: snapshotField('indexKey'),
            valueEncryptionKey: snapshotField('valueEncryptionKey'),
            valueMacKey: snapshotField('valueMacKey'),
            snapshotMacKey: snapshotField('snapshotMacKey'),
            patchMacKey: snapshotField('patchMacKey')
        };
        for (const field of ['indexKey', 'valueEncryptionKey', 'valueMacKey', 'snapshotMacKey', 'patchMacKey']) {
            if (!isByteArray(keys[field]) || keys[field].length === 0) {
                throw new errors_js_1.KernelError('service/requires-app-state-keys', `app-state key material is missing a usable ${field}`, { field });
            }
        }
        if (!isByteArray(keys.keyId) || keys.keyId.length === 0) {
            throw new errors_js_1.KernelError('service/requires-app-state-keys', 'app-state key material is missing a usable keyId', { field: 'keyId' });
        }
        // HB-593 addendum 5: the keyId length is capped at
        // this gate — past the written bound the material is
        // not a server-issued key id, and every patch would
        // MAC an unbounded keyData prefix.
        if (keys.keyId.length > MAX_KEY_ID_BYTES) {
            throw new errors_js_1.KernelError('service/requires-app-state-keys', `app-state keyId must be at most ${MAX_KEY_ID_BYTES} bytes, got ${keys.keyId.length}`, { field: 'keyId' });
        }
        // aes-256-cbc hard-gates its key at exactly 32 bytes. A shorter or
        // longer valueEncryptionKey would otherwise reach createCipheriv and
        // surface as a raw crypto RangeError, so it is rejected here with the
        // same structured code as the other unusable-key cases. The MAC keys
        // are length-free (HMAC accepts any length) and stay ungated.
        if (keys.valueEncryptionKey.length !== 32) {
            throw new errors_js_1.KernelError('service/requires-app-state-keys', `app-state valueEncryptionKey must be exactly 32 bytes for aes-256-cbc, got ${keys.valueEncryptionKey.length}`, { field: 'valueEncryptionKey' });
        }
        return keys;
    }
    stateFor(collection) {
        const existing = this.states.get(collection);
        if (existing) {
            return existing;
        }
        if (this.states.size >= MAX_COLLECTIONS) {
            throw new errors_js_1.KernelError('service/invalid-request', `app-state collection budget of ${MAX_COLLECTIONS} is exhausted`, { collection });
        }
        const provided = this.callState(collection);
        const state = provided ? assertValidCollectionState(collection, provided) : freshState();
        this.states.set(collection, state);
        return state;
    }
    /**
     * HB-593 addendum 4: the preview twin of stateFor. buildPatchNode
     * promises purity ("building consumes no version and folds no
     * hash"), but computePatch reached stateFor, which stored a
     * fresh state and permanently consumed one of the
     * MAX_COLLECTIONS slots — sixteen previews of distinct
     * collections locked the seventeenth real patch out. A preview
     * of an untracked collection folds on an ephemeral state that
     * is never stored and never budget-checked; only applyPatch
     * (through stateFor) spends a slot.
     */
    stateForPreview(collection) {
        const existing = this.states.get(collection);
        if (existing) {
            return existing;
        }
        const provided = this.callState(collection);
        return provided ? assertValidCollectionState(collection, provided) : freshState();
    }
    /**
     * Build the full patch iq node for a spec without sending it.
     * Pure with respect to local state: building consumes no version
     * and folds no hash — only a successful `applyPatch` advances the
     * collection. The node is therefore a preview: send it through
     * `applyPatch`, not by hand, or the version it carries will be
     * reused by the next patch.
     * Throws 'service/requires-app-state-keys' when no keys are available.
     */
    buildPatchNode(spec) {
        return this.computePatch(spec, true).node;
    }
    /** Read-only snapshot of a collection's local LT state, or undefined when never patched. */
    collectionState(collection) {
        const state = this.states.get(collection);
        if (!state) {
            return undefined;
        }
        return { version: state.version, hash: (0, safe_render_js_1.copyIntrinsicBytes)(state.hash), indexValueMap: copyIndexValueMap(state.indexValueMap) };
    }
    /**
     * Replace a collection's local LT state with a snapshot the server
     * is known to hold (for example after a snapshot fetch). Use this
     * when the local version is suspected to have diverged from the
     * server — for example after repeated patch failures against a
     * collection whose server state moved on without us. The snapshot
     * is copied in; later patches build on it.
     */
    resyncCollection(collection, snapshot) {
        // HB-1018 addendum 83: the shared identifier
        // predicate binds here too — a whitespace or
        // control-byte collection name used to key LT state.
        if (!(0, iq_js_1.isCleanIdentifier)(collection)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'resync needs a non-empty collection name', {});
        }
        const adopted = assertValidCollectionState(collection, snapshot);
        // The collection budget binds every path that stores a state,
        // not just the patch path: a resync of a NEW collection past
        // the cap is rejected, while replacing an already-tracked
        // collection stays allowed (HB-593).
        if (!this.states.has(collection) && this.states.size >= MAX_COLLECTIONS) {
            throw new errors_js_1.KernelError('service/invalid-request', `app-state collection budget of ${MAX_COLLECTIONS} is exhausted`, { collection });
        }
        this.states.set(collection, adopted);
    }
    /**
     * HB-1035 addendum 14: fetch and apply the server state of
     * the named collections — the recorded resync. One iq set
     * (w:sync:app:state) names every pending collection with
     * its current version and return_snapshot at version 0;
     * each returned snapshot/patch payload is MAC-verified and
     * folded through the same LT machinery the send path
     * builds with, and only verified state is adopted (via
     * resyncCollection's validated adoption). A collection
     * whose payload fails verification — or whose patch chain
     * has a version gap — retries once as a snapshot fetch;
     * a second failure lands in `failed` with nothing adopted
     * for it. has_more_patches rounds continue from the
     * adopted version, bounded. Throws only when the fetch
     * itself cannot run (a refused/failed iq, a dispose
     * mid-flight); per-collection verification failures
     * report in the result, and a collection naming an
     * unheld key reports its keyId in missingKeyIds
     * (addendum 26) instead of failing the whole fetch.
     */
    async fetchCollections(names) {
        // HB-1004 addendum 286: the name list takes a shape
        // gate before any iteration — a non-array or a
        // hostile iterator used to escape raw or drain
        // unbounded before the count cap could refuse. The
        // examined budget bounds the walk; an iterator
        // failure is the structured refusal, not a raw
        // host error.
        if (!isArrayValue(names)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'a resync fetch needs a list of collection names', {});
        }
        const wanted = [];
        let examined = 0;
        try {
            for (const name of names) {
                examined += 1;
                if (examined > MAX_COLLECTIONS * 16) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'a resync fetch examined too many collection names', {});
                }
                if (!(0, iq_js_1.isCleanIdentifier)(name)) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'a resync fetch needs clean collection names', {});
                }
                if (!wanted.includes(name)) {
                    wanted.push(name);
                }
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'a resync fetch name list could not be read', {});
        }
        if (wanted.length === 0 || wanted.length > MAX_COLLECTIONS) {
            throw new errors_js_1.KernelError('service/invalid-request', `a resync fetch names 1..${MAX_COLLECTIONS} collections`, {});
        }
        // HB-1035 addendum 26: no keys is not a pre-wire
        // failure any more. The fetch still runs: collections
        // whose state verifies under held keys adopt as
        // before, and a collection naming an unheld key
        // reports that keyId in missingKeyIds so the caller
        // can request it from the primary.
        const generation = this.generation;
        const missingKeyIds = [];
        const missingSeen = new Set();
        const noteMissing = (ids) => {
            for (const id of ids) {
                const mark = Buffer.from(id).toString('base64');
                if (!missingSeen.has(mark) && missingKeyIds.length < 16) {
                    missingSeen.add(mark);
                    missingKeyIds.push(new Uint8Array(id));
                }
            }
        };
        const results = new Map();
        const snapshotDownloads = { blobs: new Map(), downloadedBytes: 0 };
        const failed = [];
        // Per collection: rounds still owed (has_more_patches)
        // and whether the snapshot retry is already spent.
        const pending = new Map();
        for (const name of wanted) {
            // Spend the collection slot up front (budget-checked);
            // the fetch resumes from the persisted version.
            this.stateFor(name);
            pending.set(name, { snapshotRetrySpent: false });
            results.set(name, { collection: name, version: this.stateFor(name).version, snapshotApplied: false, patchesApplied: 0, actions: [] });
        }
        for (let round = 0; round < MAX_FETCH_ROUNDS && pending.size > 0; round += 1) {
            const roundNames = [...pending.keys()];
            const node = {
                tag: 'iq',
                attrs: { to: iq_js_1.SERVER_JID, type: 'set', xmlns: 'w:sync:app:state' },
                content: [
                    {
                        tag: 'sync',
                        attrs: {},
                        content: roundNames.map((name) => {
                            const version = this.stateFor(name).version;
                            const forceSnapshot = pending.get(name)?.snapshotRetrySpent === true;
                            return {
                                tag: 'collection',
                                attrs: {
                                    name,
                                    version: String(version),
                                    return_snapshot: version === 0 || forceSnapshot ? 'true' : 'false'
                                }
                            };
                        })
                    }
                ]
            };
            const reply = await (0, thenable_js_1.adoptThenable)(this.queryPort(node));
            if (generation !== this.generation) {
                throw new errors_js_1.KernelError('service/disposed', 'the app-state patcher was disposed during a resync fetch', {});
            }
            if (!reply || reply.tag !== 'iq') {
                throw new errors_js_1.KernelError('service/invalid-response', 'app-state resync received no usable iq response', {});
            }
            const stanzaError = (0, iq_js_1.stanzaErrorOf)(reply);
            if (stanzaError) {
                throw new errors_js_1.KernelError('iq/error', 'app-state resync was rejected by the server', {
                    ...(stanzaError.code !== undefined ? { stanzaCode: stanzaError.code } : {}),
                    ...(stanzaError.text !== undefined ? { stanzaText: stanzaError.text } : {})
                });
            }
            const syncNode = (0, iq_js_1.childOf)(reply, 'sync');
            // HB-609 addendum 85: duplicate collection entries
            // keep every candidate — the first entry used to
            // shadow a usable later one, so an empty or
            // MAC-broken duplicate spent the collection's
            // turn. Payload-bearing candidates are tried in
            // order; empty and error candidates do not spend
            // the turn while a payload candidate remains.
            const collectionNodes = syncNode ? (0, iq_js_1.childrenNamed)(syncNode, 'collection', MAX_COLLECTIONS * 4) : [];
            const byName = new Map();
            for (const entry of collectionNodes) {
                const name = (0, iq_js_1.attrOf)(entry, 'name');
                if (name !== undefined) {
                    const list = byName.get(name);
                    if (list) {
                        list.push(entry);
                    }
                    else {
                        byName.set(name, [entry]);
                    }
                }
            }
            for (const name of roundNames) {
                const candidates = byName.get(name);
                const result = results.get(name);
                if (candidates === undefined || candidates.length === 0) {
                    pending.delete(name);
                    failed.push(name);
                    continue;
                }
                const payloadCandidates = candidates.filter((candidate) => (0, iq_js_1.childOf)(candidate, 'snapshot') !== undefined || (0, iq_js_1.childOf)(candidate, 'patches') !== undefined);
                const tryList = payloadCandidates.length > 0 ? payloadCandidates : [candidates[0]];
                let entry = tryList[tryList.length - 1];
                let outcome;
                let lastError;
                for (const candidate of tryList) {
                    entry = candidate;
                    try {
                        outcome = await this.applyFetchedCollection(name, candidate, snapshotDownloads);
                        break;
                    }
                    catch (error) {
                        lastError = error;
                    }
                }
                try {
                    if (outcome === undefined) {
                        throw lastError;
                    }
                    result.version = outcome.version;
                    result.snapshotApplied = result.snapshotApplied || outcome.snapshotApplied;
                    result.patchesApplied += outcome.patchesApplied;
                    result.actions.push(...outcome.actions);
                    if ((0, iq_js_1.attrOf)(entry, 'has_more_patches') === 'true') {
                        // More patches wait server-side: fetch the
                        // next round from the adopted version.
                        pending.set(name, { snapshotRetrySpent: false });
                    }
                    else {
                        pending.delete(name);
                    }
                }
                catch (error) {
                    // HB-1035 addendum 26: a collection naming a
                    // key this client does not hold cannot be
                    // repaired by a snapshot retry — the retry
                    // would name the same key. Report the
                    // missing ids and fail the collection; the
                    // caller requests the keys and the next
                    // resync adopts.
                    const missing = this.missingKeyIdsOf(entry);
                    if (missing.length > 0) {
                        noteMissing(missing);
                        pending.delete(name);
                        failed.push(name);
                        continue;
                    }
                    const state = pending.get(name);
                    if (isKernelError(error) && error.code === 'service/app-state-sync-failed' && !state.snapshotRetrySpent) {
                        // One snapshot retry: a gap or a MAC
                        // failure against incremental state is
                        // exactly what a fresh snapshot repairs.
                        pending.set(name, { snapshotRetrySpent: true });
                    }
                    else {
                        pending.delete(name);
                        failed.push(name);
                    }
                }
            }
        }
        // Rounds exhausted with collections still owed: they did
        // not finish syncing.
        for (const name of pending.keys()) {
            failed.push(name);
        }
        return { collections: wanted.map((name) => results.get(name)), failed, missingKeyIds };
    }
    /**
     * HB-1035 addendum 14: apply one fetched collection entry —
     * its snapshot child, its patches child, or neither (an
     * up-to-date collection answers empty). Adoption goes
     * through resyncCollection so the budget and shape gates
     * bind the receive path exactly like a host resync.
     *
     * HB-1035 addendum 16: the entry applies atomically. The
     * snapshot and the patches fold into a working state and
     * adopt into live state only after both folds pass every
     * MAC check; adopting the snapshot first (the previous
     * order) meant a patch MAC failure discarded the
     * snapshot's actions from the result while the adopted
     * version stayed live and was persisted by the resync
     * path, so the next fetch resumed past the snapshot and
     * its actions were lost permanently. On any failure the
     * live state and version remain exactly as before the
     * fetch, and the snapshot retry re-asks from that version.
     */
    /**
     * HB-1035 addendum 26: whether usable material is held
     * for one keyId — a named provider answer that
     * validates, or the latest material naming the same id.
     */
    holdsKey(keyId) {
        try {
            this.resolveKeys(keyId, 'regular_low');
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * HB-1035 addendum 26: the key ids one fetched entry
     * names that this client does not hold — the snapshot's
     * own keyId (field 4) and every record's, plus each
     * patch's (field 6) and its mutations'. Malformed
     * payloads name nothing here: the fold's own failure
     * already classified them, and a key request built on
     * unparseable bytes would ask for garbage.
     */
    missingKeyIdsOf(entry) {
        const missing = [];
        const seen = new Set();
        // HB-982 addendum 129: the scan is budgeted. The
        // holdsKey verdict is cached per keyId (a held key
        // named by a thousand records resolves once), the
        // examined-record budget bounds the walk, and the
        // scan stops once sixteen distinct missing ids are
        // known — the caller reports at most sixteen.
        const verdicts = new Map();
        let examined = 0;
        const stopScan = new Error('missing-key scan budget spent');
        const note = (keyId) => {
            examined += 1;
            if (examined > 8192) {
                throw stopScan;
            }
            const mark = Buffer.from(keyId).toString('base64');
            let held = verdicts.get(mark);
            if (held === undefined) {
                held = this.holdsKey(keyId);
                verdicts.set(mark, held);
            }
            if (!held && !seen.has(mark)) {
                seen.add(mark);
                missing.push(new Uint8Array(keyId));
                if (missing.length >= 16) {
                    throw stopScan;
                }
            }
        };
        try {
            const snapshotNode = (0, iq_js_1.childOf)(entry, 'snapshot');
            if (snapshotNode !== undefined && isByteArray(snapshotNode.content)) {
                const fields = readSyncFields(snapshotNode.content, 'regular_low', 'sync snapshot');
                // HB-1035 addendum 49 (secondary): an external
                // blob reference is not an inline snapshot —
                // its field 4 is fileSizeBytes, not a keyId
                // message. Scanning it as one reported garbage
                // missing keys and failed the collection on a
                // phantom key request. The downloaded
                // snapshot's keys surface through the fold
                // error path instead.
                if (parseExternalSnapshotRef(fields, 'regular_low') === undefined) {
                    note(keyIdOfMessage(fieldBytesOne(fields, 4), 'regular_low', 'sync snapshot'));
                    for (const recordBytes of fieldsBytes(fields, 2)) {
                        note(parseSyncdRecord(recordBytes, 'regular_low').keyId);
                    }
                }
            }
            const patchesNode = (0, iq_js_1.childOf)(entry, 'patches');
            if (patchesNode !== undefined) {
                for (const patchNode of (0, iq_js_1.childrenNamed)(patchesNode, 'patch', MAX_PATCHES_PER_FETCH + 1)) {
                    if (!isByteArray(patchNode.content)) {
                        continue;
                    }
                    const fields = readSyncFields(patchNode.content, 'regular_low', 'sync patch');
                    note(keyIdOfMessage(fieldBytesOne(fields, 6), 'regular_low', 'sync patch'));
                    for (const mutationBytes of fieldsBytes(fields, 2)) {
                        const mutationFields = readSyncFields(mutationBytes, 'regular_low', 'sync mutation');
                        const recordBytes = fieldBytesOne(mutationFields, 2);
                        if (recordBytes !== undefined) {
                            note(parseSyncdRecord(recordBytes, 'regular_low').keyId);
                        }
                    }
                }
            }
        }
        catch {
            return missing;
        }
        return missing;
    }
    /**
     * HB-1035 addendum 45: resolve a snapshot node's bytes
     * to the SyncdSnapshot bytes to fold. An inline
     * snapshot resolves to itself; an
     * ExternalBlobReference downloads its blob through
     * the media port ('md-app-state' decryption and hash
     * verification live there) and resolves to the
     * downloaded bytes, size-checked against the
     * reference. A dispose landing mid-download refuses
     * the fold — the generation moved, and adopting into
     * a disposed patcher would resurrect cleared state.
     */
    async resolveSnapshotBytes(collection, snapshotBytes, generation, cache) {
        const ref = parseExternalSnapshotRef(readSyncFields(snapshotBytes, collection, 'sync snapshot'), collection);
        if (ref === undefined) {
            return snapshotBytes;
        }
        if (this.downloadSnapshotMedia === undefined) {
            throw syncFailed(collection, 'the snapshot is an external blob reference but no media downloader is wired');
        }
        // fix1748: the same blob (one fileSha256) resolves from the
        // per-fetch cache — duplicate candidates and the retry round
        // fold the cached bytes instead of downloading again. The
        // size judgement still runs against this reference.
        const cacheKey = Buffer.from(ref.fileSha256).toString('base64');
        const cached = cache.blobs.get(cacheKey);
        if (cached !== undefined) {
            if (generation !== this.generation) {
                throw syncFailed(collection, 'the external snapshot download settled after dispose');
            }
            if (ref.fileSizeBytes !== undefined && cached.length !== ref.fileSizeBytes) {
                throw syncFailed(collection, 'the external snapshot blob size does not match its reference');
            }
            return new Uint8Array(cached);
        }
        if (ref.fileSizeBytes !== undefined &&
            cache.downloadedBytes + ref.fileSizeBytes > MAX_FETCH_SNAPSHOT_DOWNLOAD_BYTES) {
            throw syncFailed(collection, 'the fetch snapshot download budget is spent');
        }
        let downloaded;
        // fix1310: the download races its bound and dispose —
        // a port that never settles used to hold this await
        // (and the coalesced resync behind it) forever.
        let timer;
        let onDispose;
        try {
            downloaded = await Promise.race([
                (0, thenable_js_1.adoptThenable)(this.downloadSnapshotMedia({
                    directPath: ref.directPath,
                    mediaKey: ref.mediaKey,
                    mediaType: 'md-app-state',
                    fileSha256: ref.fileSha256,
                    ...(ref.fileEncSha256 !== undefined ? { fileEncSha256: ref.fileEncSha256 } : {})
                })),
                new Promise((_resolve, reject) => {
                    timer = setTimeout(() => {
                        reject(syncFailed(collection, 'the external snapshot download did not settle within its bound'));
                    }, this.snapshotDownloadTimeoutMs);
                }),
                new Promise((_resolve, reject) => {
                    onDispose = () => {
                        reject(syncFailed(collection, 'the external snapshot download settled after dispose'));
                    };
                    this.disposeWaiters.add(onDispose);
                })
            ]);
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw syncFailed(collection, 'the external snapshot blob download failed');
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            if (onDispose !== undefined) {
                this.disposeWaiters.delete(onDispose);
            }
        }
        if (generation !== this.generation) {
            throw syncFailed(collection, 'the external snapshot download settled after dispose');
        }
        if (!isByteArray(downloaded) || downloaded.length === 0 || downloaded.length > MAX_SYNC_PAYLOAD_BYTES) {
            throw syncFailed(collection, 'the external snapshot blob is not usable snapshot bytes');
        }
        if (ref.fileSizeBytes !== undefined && downloaded.length !== ref.fileSizeBytes) {
            throw syncFailed(collection, 'the external snapshot blob size does not match its reference');
        }
        cache.downloadedBytes += downloaded.length;
        if (cache.downloadedBytes > MAX_FETCH_SNAPSHOT_DOWNLOAD_BYTES) {
            throw syncFailed(collection, 'the fetch snapshot download budget is spent');
        }
        cache.blobs.set(cacheKey, new Uint8Array(downloaded));
        return new Uint8Array(downloaded);
    }
    async applyFetchedCollection(collection, entry, snapshotDownloads) {
        if ((0, iq_js_1.childOf)(entry, 'error') !== undefined) {
            throw syncFailed(collection, 'the server answered the collection with an error');
        }
        const snapshotNode = (0, iq_js_1.childOf)(entry, 'snapshot');
        const patchesNode = (0, iq_js_1.childOf)(entry, 'patches');
        let snapshotApplied = false;
        let patchesApplied = 0;
        const actions = [];
        // The staged fold result; live state adopts it only
        // once every child of the entry has verified.
        let working;
        if (snapshotNode !== undefined) {
            const snapshotBytes = snapshotNode.content;
            if (!isByteArray(snapshotBytes)) {
                throw syncFailed(collection, 'the snapshot payload is not bytes');
            }
            // HB-1035 addendum 45: an external reference
            // resolves to its downloaded SyncdSnapshot
            // bytes first; the fold judges those, never the
            // reference.
            const resolvedSnapshot = await this.resolveSnapshotBytes(collection, snapshotBytes, this.generation, snapshotDownloads);
            const folded = this.foldSnapshot(collection, resolvedSnapshot);
            // HB-593 addendum 7: adoption is monotonic. A
            // snapshot older than live state refuses instead
            // of regressing the collection, and a snapshot
            // at the live version whose hash differs is a
            // fork, not a refresh. An identical snapshot is
            // a no-op: its actions do not resurface, and
            // its patches still fold onto live state.
            const live = this.stateFor(collection);
            if (folded.state.version < live.version) {
                throw syncFailed(collection, 'the snapshot is older than the live collection state');
            }
            if (folded.state.version === live.version) {
                if (!macEquals(folded.state.hash, live.hash)) {
                    throw syncFailed(collection, 'the snapshot forks the live collection state at the same version');
                }
            }
            else {
                working = folded.state;
                snapshotApplied = true;
                actions.push(...folded.actions);
            }
        }
        if (patchesNode !== undefined) {
            const patchNodes = (0, iq_js_1.childrenNamed)(patchesNode, 'patch', MAX_PATCHES_PER_FETCH + 1);
            if (patchNodes.length > MAX_PATCHES_PER_FETCH) {
                throw syncFailed(collection, 'the fetch carries more patches than the cap allows');
            }
            const patchBytes = [];
            for (const patchNode of patchNodes) {
                if (!isByteArray(patchNode.content)) {
                    throw syncFailed(collection, 'a patch payload is not bytes');
                }
                patchBytes.push(patchNode.content);
            }
            // The patches fold onto the staged snapshot when
            // the entry carried one, else onto live state —
            // either way onto copies, so a verification
            // failure leaves both untouched.
            const folded = this.foldPatches(collection, patchBytes, working ?? this.stateFor(collection));
            working = folded.state;
            patchesApplied = folded.applied;
            actions.push(...folded.actions);
        }
        if (working !== undefined) {
            this.resyncCollection(collection, working);
        }
        return { version: this.stateFor(collection).version, snapshotApplied, patchesApplied, actions };
    }
    /**
     * HB-1035 addendum 14: fold a SyncdSnapshot from a fresh
     * state — every record's value MAC verifies under the key
     * it names, the fold follows the send path's LT rules
     * (a repeated index subtracts its previous value first),
     * and the snapshot MAC verifies over the folded hash
     * before the state is returned for adoption.
     */
    foldSnapshot(collection, snapshotBytes) {
        const fields = readSyncFields(snapshotBytes, collection, 'sync snapshot');
        const version = versionOfMessage(fieldBytesOne(fields, 1), collection, 'sync snapshot');
        const recordBytes = fieldsBytes(fields, 2);
        if (recordBytes.length > MAX_INDEX_VALUE_ENTRIES) {
            throw syncFailed(collection, 'the snapshot carries more records than the entry ceiling');
        }
        const mac = fieldBytesOne(fields, 3);
        if (mac === undefined || mac.length !== VALUE_MAC_BYTES) {
            throw syncFailed(collection, 'the snapshot carries no usable snapshot MAC');
        }
        const snapshotKeyId = keyIdOfMessage(fieldBytesOne(fields, 4), collection, 'sync snapshot');
        let hash = new Uint8Array(HASH_WIDTH);
        const indexValueMap = new Map();
        const actions = [];
        for (const bytes of recordBytes) {
            const record = parseSyncdRecord(bytes, collection);
            const keys = this.resolveKeys(record.keyId, collection);
            if (!macEquals(this.generateMac('SET', record.encValue, keys), record.valueMac)) {
                throw syncFailed(collection, 'a snapshot record failed value MAC verification');
            }
            const plaintext = aesDecryptPrefixed(record.encValue, keys.valueEncryptionKey, collection);
            actions.push(parseSyncActionData(plaintext, collection, 'SET'));
            const indexKey = Buffer.from(record.indexMac).toString('base64');
            const previous = indexValueMap.get(indexKey);
            if (previous) {
                hash = mixHash(hash, expandMac(previous), -1);
            }
            hash = mixHash(hash, expandMac(record.valueMac), 1);
            indexValueMap.set(indexKey, new Uint8Array(record.valueMac));
        }
        const snapshotKeys = this.resolveKeys(snapshotKeyId, collection);
        const expectedMac = hmacSha256(snapshotKeys.snapshotMacKey, concatBytes([hash, versionBytes(version), new TextEncoder().encode(collection)]));
        if (!macEquals(expectedMac, mac)) {
            throw syncFailed(collection, 'the snapshot MAC did not verify over the folded state');
        }
        return { state: { version, hash, indexValueMap }, actions };
    }
    /**
     * HB-1035 addendum 14: fold SyncdPatch payloads onto
     * `base`, in order. A patch at or below the base version
     * is already reflected (an own patch echo) and skips; a
     * patch past the next version is a gap the snapshot
     * retry repairs. Every mutation's value MAC verifies
     * under its operation byte, and each patch's
     * snapshot/patch MACs verify over the folded state
     * before the fold is returned.
     *
     * HB-1035 addendum 16: the base arrives from the caller
     * instead of being read from live state — an entry
     * carrying a snapshot folds its patches onto the staged
     * snapshot state, and nothing adopts until the whole
     * entry verifies. The fold works on copies of the base
     * hash and index map, so the base is never mutated.
     */
    foldPatches(collection, patchBytesList, base) {
        let version = base.version;
        let hash = new Uint8Array(base.hash);
        const indexValueMap = new Map();
        for (const [key, value] of base.indexValueMap) {
            indexValueMap.set(key, new Uint8Array(value));
        }
        const actions = [];
        let applied = 0;
        for (const patchBytes of patchBytesList) {
            const fields = readSyncFields(patchBytes, collection, 'sync patch');
            const patchVersion = versionOfMessage(fieldBytesOne(fields, 1), collection, 'sync patch');
            if (patchVersion <= version) {
                continue;
            }
            if (patchVersion > version + 1) {
                throw syncFailed(collection, `patch version ${patchVersion} leaves a gap after version ${version}`);
            }
            const mutationBytes = fieldsBytes(fields, 2);
            if (mutationBytes.length > MAX_MUTATIONS_PER_PATCH) {
                throw syncFailed(collection, 'a patch carries more mutations than the cap allows');
            }
            const snapshotMac = fieldBytesOne(fields, 4);
            const patchMac = fieldBytesOne(fields, 5);
            if (snapshotMac === undefined || snapshotMac.length !== VALUE_MAC_BYTES || patchMac === undefined || patchMac.length !== VALUE_MAC_BYTES) {
                throw syncFailed(collection, 'a patch carries no usable snapshot/patch MAC');
            }
            const patchKeyId = keyIdOfMessage(fieldBytesOne(fields, 6), collection, 'sync patch');
            const valueMacs = [];
            for (const bytes of mutationBytes) {
                const mutationFields = readSyncFields(bytes, collection, 'sync mutation');
                const operationValue = fieldVarintNum(mutationFields, 1);
                if (operationValue !== OPERATION_VALUE.SET && operationValue !== OPERATION_VALUE.REMOVE) {
                    throw syncFailed(collection, 'a mutation carries an unrecorded operation');
                }
                const operation = operationValue === OPERATION_VALUE.SET ? 'SET' : 'REMOVE';
                const recordBytes = fieldBytesOne(mutationFields, 2);
                if (recordBytes === undefined) {
                    throw syncFailed(collection, 'a mutation carries no record');
                }
                const record = parseSyncdRecord(recordBytes, collection);
                const keys = this.resolveKeys(record.keyId, collection);
                if (!macEquals(this.generateMac(operation, record.encValue, keys), record.valueMac)) {
                    throw syncFailed(collection, 'a mutation failed value MAC verification');
                }
                const plaintext = aesDecryptPrefixed(record.encValue, keys.valueEncryptionKey, collection);
                actions.push(parseSyncActionData(plaintext, collection, operation));
                valueMacs.push(record.valueMac);
                const indexKey = Buffer.from(record.indexMac).toString('base64');
                const previous = indexValueMap.get(indexKey);
                if (previous) {
                    hash = mixHash(hash, expandMac(previous), -1);
                }
                if (operation === 'SET') {
                    if (!indexValueMap.has(indexKey) && indexValueMap.size >= MAX_INDEX_VALUE_ENTRIES) {
                        throw syncFailed(collection, 'the collection index map is at the entry ceiling');
                    }
                    hash = mixHash(hash, expandMac(record.valueMac), 1);
                    indexValueMap.set(indexKey, new Uint8Array(record.valueMac));
                }
                else {
                    indexValueMap.delete(indexKey);
                }
            }
            const patchKeys = this.resolveKeys(patchKeyId, collection);
            const expectedSnapshotMac = hmacSha256(patchKeys.snapshotMacKey, concatBytes([hash, versionBytes(patchVersion), new TextEncoder().encode(collection)]));
            if (!macEquals(expectedSnapshotMac, snapshotMac)) {
                throw syncFailed(collection, 'a patch snapshot MAC did not verify over the folded state');
            }
            const expectedPatchMac = hmacSha256(patchKeys.patchMacKey, concatBytes([expectedSnapshotMac, ...valueMacs, versionBytes(patchVersion), new TextEncoder().encode(collection)]));
            if (!macEquals(expectedPatchMac, patchMac)) {
                throw syncFailed(collection, 'a patch MAC did not verify');
            }
            version = patchVersion;
            applied += 1;
        }
        return { state: { version, hash, indexValueMap }, actions, applied };
    }
    /**
     * HB-1004 add. 44: read every spec field exactly once into a
     * plain copy. The guards and the encoder used to re-read the
     * caller's object (index elements, timestampMs, deviceIndex,
     * collection), so a getter flipping between reads defeated
     * the index-element guard, fed NaN to the timestamp varint,
     * or committed the patch against a different collection.
     */
    snapshotSpec(spec) {
        if (!spec || typeof spec !== 'object' || isArrayValue(spec)) {
            return spec;
        }
        // HB-1004 addendum 143: a throwing spec getter (or index
        // element getter) takes the structured invalid-request
        // refusal instead of escaping the snapshot raw.
        try {
            // HB-729 addendum 21: a typo'd spec key (timestmpMs,
            // devceIndex) used to vanish here — the snapshot
            // copies only the known fields, so the patch went
            // out without the device stamp or with a defaulted
            // timestamp and no signal. Refuse unknown keys up
            // front with the spec's own structured verdict.
            const specKeys = Object.keys(spec);
            for (const key of specKeys.slice(0, 64)) {
                if (!APP_STATE_PATCH_SPEC_KEYS.has(key)) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'a patch spec carried an unknown key', { key });
                }
            }
            if (specKeys.length > 64) {
                throw new errors_js_1.KernelError('service/invalid-request', 'a patch spec carried too many keys', {});
            }
            const index = spec.index;
            const actionInner = spec.actionInner;
            const timestampMs = spec.timestampMs;
            const deviceIndex = spec.deviceIndex;
            // HB-982 addendum 90: the index snapshot pulls at
            // most MAX_INDEX_PARTS + 1 elements — spreading
            // the caller's array walked its whole iterator
            // before computePatch's part cap ever ran, so a
            // hostile iterator was drained in full (100,000
            // pulls) to earn a refusal the cap could have
            // given after 17. One element past the cap is
            // enough for the cap check to refuse; elements
            // pulled are still read exactly once.
            let indexSnapshot = index;
            if (isArrayValue(index)) {
                const pulled = [];
                for (const part of index) {
                    pulled.push(part);
                    if (pulled.length > MAX_INDEX_PARTS) {
                        break;
                    }
                }
                indexSnapshot = pulled;
            }
            // HB-982 addendum 90: an over-cap actionInner is
            // passed through uncopied for computePatch's cap
            // refusal — copying it first duplicated megabytes
            // the boundary was about to reject.
            const actionInnerSnapshot = isByteArray(actionInner) && (0, safe_render_js_1.intrinsicByteLength)(actionInner) <= MAX_ACTION_INNER_BYTES
                ? new Uint8Array(actionInner)
                : actionInner;
            return {
                collection: spec.collection,
                index: indexSnapshot,
                apiVersion: spec.apiVersion,
                operation: spec.operation,
                actionField: spec.actionField,
                actionInner: actionInnerSnapshot,
                ...(timestampMs !== undefined ? { timestampMs } : {}),
                ...(deviceIndex !== undefined ? { deviceIndex } : {})
            };
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'a patch spec could not be read (an accessor threw)', {});
        }
    }
    /**
     * Compute the patch node and the post-patch state for a spec,
     * without touching live state. Everything is folded on copies of
     * the collection's version, hash and index map; the caller commits
     * `nextState` only after the server accepts the patch.
     */
    computePatch(spec, preview = false) {
        spec = this.snapshotSpec(spec);
        const keys = this.requireKeys();
        // HB-1018 addendum 74: a lone surrogate in the
        // collection name rode verbatim into the patch node
        // attr and keyed the local LT state.
        // HB-1018 addendum 83: whitespace/control-byte names
        // and overlong names rode the same way — the shared
        // identifier predicate binds the collection and
        // every index part. HB-982 addendum 80: the part
        // count is capped beside the per-part length the
        // predicate already carries.
        // HB-975 addendum 44: an array carrying spec
        // properties is no spec — it built a patch node.
        if (!spec || isArrayValue(spec) || !(0, iq_js_1.isCleanIdentifier)(spec.collection) || !isArrayValue(spec.index) || spec.index.length === 0 || spec.index.length > MAX_INDEX_PARTS) {
            throw new errors_js_1.KernelError('service/invalid-request', 'a patch needs a collection name and a non-empty index', {});
        }
        // HB-935: the index is JSON-encoded verbatim into the patch,
        // so a non-string element (["contact", 42]) departed as a
        // well-formed patch against an index naming nothing. The
        // spec types the parts as strings; enforce that at this
        // choke point so every patch caller is covered.
        for (const [position, part] of spec.index.entries()) {
            // HB-1018 addendum 74: a lone-surrogate index part
            // is not an index element either — JSON encoding
            // escaped it into a patch naming nothing real.
            // HB-1018 addendum 83: an empty, whitespace or
            // control-byte part names no index either.
            if (!(0, iq_js_1.isCleanIdentifier)(part)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'a patch index element must be a string', { position, entryType: typeof part });
            }
        }
        // The operation drives two record lookups (value and MAC byte);
        // an unrecorded one would resolve to undefined and surface as a
        // raw TypeError deep in the protobuf writer, so it is rejected
        // here at the boundary (HB-594).
        if (!Object.prototype.hasOwnProperty.call(OPERATION_VALUE, spec.operation)) {
            throw new errors_js_1.KernelError('service/invalid-request', `a patch operation must be SET or REMOVE, got "${(0, errors_js_1.safeStringify)(spec.operation)}"`, {
                operation: (0, errors_js_1.safeStringify)(spec.operation)
            });
        }
        // HB-974 addendum 25: the numeric spec domain binds
        // at this boundary, before stateFor consumes a
        // collection slot — a NaN/string timestamp used to
        // be silently replaced with now, a fraction
        // truncated, apiVersion 0 departed, and a
        // non-integer apiVersion/actionField was refused
        // by the protobuf writer only after the slot was
        // spent. A present timestampMs is a non-negative
        // safe integer; apiVersion and actionField are
        // positive safe integers (the field inside the
        // wire field-number range).
        // HB-974 addendum 42: the epoch-millisecond ceiling
        // binds here too — MAX_SAFE and one millisecond past
        // year 2100 both built patches carrying a timestamp
        // outside the epoch domain every other boundary in
        // the tree enforces.
        // HB-974 addendum 61: the receive side refuses a
        // zero timestamp as a failed collection and skips
        // field 1 as the timestamp slot — a builder that
        // accepted timestampMs 0 or actionField 1 produced
        // patches no fetch could adopt whole. The send
        // domain is the receive domain: timestamp at
        // least 1, actionField at least 2.
        if (spec.timestampMs !== undefined && (!Number.isSafeInteger(spec.timestampMs) || spec.timestampMs < 1 || spec.timestampMs > MAX_EPOCH_MS)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state timestampMs must be a positive safe integer within the year-2100 epoch ceiling when present', {});
        }
        if (!Number.isSafeInteger(spec.apiVersion) || spec.apiVersion < 1) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state apiVersion must be a positive safe integer', {});
        }
        if (!Number.isSafeInteger(spec.actionField) || spec.actionField < 2 || spec.actionField > MAX_ACTION_FIELD) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state actionField must be a safe integer of at least 2 within the wire field range (field 1 is the timestamp slot)', {});
        }
        // HB-974 addendum 45: deviceIndex is a JID device
        // index — the wire device field is a uint16
        // (formatJid refuses past 65535), so a larger index
        // names a device no address in this tree can carry.
        if (spec.deviceIndex !== undefined && (!Number.isSafeInteger(spec.deviceIndex) || spec.deviceIndex < 0 || spec.deviceIndex > MAX_DEVICE_INDEX)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state deviceIndex must be a non-negative safe integer within the uint16 wire device range when present', {});
        }
        // HB-982 addendum 90: the encoded inner action is
        // capped at this boundary, before stateFor spends a
        // collection slot — an uncapped actionInner built a
        // multi-megabyte patch (ciphertext, MAC input and
        // wire node all proportional) for one mutation. The
        // intrinsic length binds, so a shadowed length claim
        // cannot smuggle a larger view past the cap; a
        // non-byte actionInner keeps the protobuf writer's
        // existing refusal downstream.
        if (isByteArray(spec.actionInner) && (0, safe_render_js_1.intrinsicByteLength)(spec.actionInner) > MAX_ACTION_INNER_BYTES) {
            throw new errors_js_1.KernelError('service/invalid-request', `app-state actionInner must be at most ${MAX_ACTION_INNER_BYTES} bytes`, {});
        }
        // HB-593 addendum 4: a preview folds on ephemeral state and
        // spends no collection slot (see stateForPreview).
        const base = preview ? this.stateForPreview(spec.collection) : this.stateFor(spec.collection);
        // HB-593 addendum 3: the live increment used to walk
        // past the adoption ceiling — at version 0xffffffff
        // the next patch built version 2^32, whose MAC
        // folds the low word 0 while the varint and attr
        // carry the full value. Refuse before encoding;
        // the collection needs a resync. Addendum 6: the
        // refusal starts one step earlier — a base AT the
        // adoption ceiling (0xfffffffe) builds a patch
        // whose version the adoption side itself refuses,
        // so patching from the ceiling only manufactures a
        // state no resync can adopt back.
        if (base.version >= 0xfffffffe) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection version is exhausted; resync the collection before patching again', {
                collection: spec.collection
            });
        }
        let version = base.version;
        // Plain Uint8Array defaults to the ArrayBufferLike buffer type;
        // the copy constructor preserves it, so annotate explicitly —
        // mixHash returns a fresh ArrayBuffer-backed array, which must
        // stay assignable to this variable.
        let hash = new Uint8Array(base.hash);
        const indexValueMap = new Map(base.indexValueMap);
        const indexBytes = new TextEncoder().encode(JSON.stringify(spec.index));
        // HB-974 addendum 25: a present timestamp was
        // validated above; only an absent one defaults.
        const timestamp = spec.timestampMs !== undefined ? spec.timestampMs : Date.now();
        const actionValue = new proto_js_1.ProtoWriter().varintField(1, timestamp).bytesField(spec.actionField, spec.actionInner).finish();
        const syncData = new proto_js_1.ProtoWriter()
            .bytesField(1, indexBytes)
            .bytesField(2, actionValue)
            .bytesField(3, new Uint8Array(0))
            .varintField(4, spec.apiVersion)
            .finish();
        const encValue = aesEncryptPrefixed(syncData, keys.valueEncryptionKey);
        const valueMac = this.generateMac(spec.operation, encValue, keys);
        const indexMac = hmacSha256(keys.indexKey, indexBytes);
        // Fold the mutation into the LT-hash state.
        const indexKey = Buffer.from(indexMac).toString('base64');
        const previous = indexValueMap.get(indexKey);
        if (previous) {
            hash = mixHash(hash, expandMac(previous), -1);
        }
        if (spec.operation === 'SET') {
            // HB-982 addendum 80: a SET naming a new index
            // past the entry ceiling refuses before the
            // fold — the live map grew without bound, and
            // evicting a live entry silently would desync
            // the LT-hash from the server's.
            if (!indexValueMap.has(indexKey) && indexValueMap.size >= MAX_INDEX_VALUE_ENTRIES) {
                throw new errors_js_1.KernelError('service/invalid-request', `app-state collection index map is at the ${MAX_INDEX_VALUE_ENTRIES}-entry ceiling; resync the collection before patching again`, {
                    collection: spec.collection
                });
            }
            hash = mixHash(hash, expandMac(valueMac), 1);
            indexValueMap.set(indexKey, valueMac);
        }
        else {
            indexValueMap.delete(indexKey);
        }
        version += 1;
        const snapshotMac = hmacSha256(keys.snapshotMacKey, concatBytes([hash, versionBytes(version), new TextEncoder().encode(spec.collection)]));
        const patchMac = hmacSha256(keys.patchMacKey, concatBytes([snapshotMac, valueMac, versionBytes(version), new TextEncoder().encode(spec.collection)]));
        const keyIdMessage = new proto_js_1.ProtoWriter().bytesField(1, keys.keyId).finish();
        const record = new proto_js_1.ProtoWriter()
            .bytesField(1, new proto_js_1.ProtoWriter().bytesField(1, indexMac).finish())
            .bytesField(2, new proto_js_1.ProtoWriter().bytesField(1, concatBytes([encValue, valueMac])).finish())
            .bytesField(3, keyIdMessage)
            .finish();
        const mutation = new proto_js_1.ProtoWriter().varintField(1, OPERATION_VALUE[spec.operation]).bytesField(2, record).finish();
        const patchWriter = new proto_js_1.ProtoWriter()
            .bytesField(1, new proto_js_1.ProtoWriter().varintField(1, version).finish())
            .bytesField(2, mutation)
            .bytesField(4, snapshotMac)
            .bytesField(5, patchMac)
            .bytesField(6, keyIdMessage);
        if (spec.deviceIndex !== undefined) {
            // Validated at the boundary above (HB-974
            // addendum 25), before the slot was consumed.
            patchWriter.varintField(8, spec.deviceIndex);
        }
        const patch = patchWriter.finish();
        return {
            node: {
                tag: 'iq',
                attrs: { to: iq_js_1.SERVER_JID, type: 'set', xmlns: 'w:sync:app:state' },
                content: [
                    {
                        tag: 'sync',
                        attrs: {},
                        content: [
                            {
                                tag: 'collection',
                                attrs: { name: spec.collection, version: String(version - 1), return_snapshot: 'false' },
                                content: [{ tag: 'patch', attrs: {}, content: patch }]
                            }
                        ]
                    }
                ]
            },
            nextState: { version, hash, indexValueMap },
            base,
            fold: { indexKey, valueMac, operation: spec.operation }
        };
    }
    /**
     * Build and send one patch; resolves only after the server answers.
     * Patches to the same collection run in order: two concurrent
     * patches must not compute from the same base version, and a
     * failed patch must not consume a version the next patch then
     * skips. The local version, hash and index map advance only after
     * the server accepts the patch.
     */
    async applyPatch(spec) {
        spec = this.snapshotSpec(spec);
        // HB-1018 addendum 83: the queue key takes the same
        // clean-identifier verdict computePatch applies.
        if (!spec || !(0, iq_js_1.isCleanIdentifier)(spec.collection)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'a patch needs a collection name and a non-empty index', {});
        }
        // HB-982 addendum 99: the chain depth per collection is
        // capped — past it a patch refuses with a structured
        // queue-full error instead of parking its spec snapshot
        // behind a stuck query with no backpressure signal. The
        // distinct-collection count is capped at the same bound
        // the state map carries, so invented collection names
        // cannot grow the depth map past it either.
        const queuedDepth = this.applyQueueDepth.get(spec.collection) ?? 0;
        if (queuedDepth >= MAX_APPLY_QUEUE_DEPTH || (queuedDepth === 0 && this.applyQueueDepth.size >= MAX_COLLECTIONS)) {
            throw new errors_js_1.KernelError('service/queue-full', `the app-state apply queue for collection ${spec.collection} is full (${queuedDepth} patches waiting); the patch was not queued`, { collection: spec.collection, queued: queuedDepth, maxQueueDepth: MAX_APPLY_QUEUE_DEPTH });
        }
        this.applyQueueDepth.set(spec.collection, queuedDepth + 1);
        const generation = this.generation;
        const prior = this.applyQueue.get(spec.collection) ?? Promise.resolve();
        const run = prior.catch(() => { }).then(() => {
            if (generation !== this.generation) {
                throw new errors_js_1.KernelError('service/disposed', 'the app-state patcher was disposed before this patch ran', {
                    collection: spec.collection
                });
            }
            return this.applyPatchOnce(spec, generation);
        });
        this.applyQueue.set(spec.collection, run);
        const settleDepth = () => {
            if (this.applyQueue.get(spec.collection) === run)
                this.applyQueue.delete(spec.collection);
            // A run from before a dispose() settles into a cleared
            // map; only the live generation drains the depth it
            // added, so a post-dispose patch keeps its own count.
            if (generation !== this.generation) {
                return;
            }
            const depth = this.applyQueueDepth.get(spec.collection);
            if (depth !== undefined) {
                if (depth <= 1) {
                    this.applyQueueDepth.delete(spec.collection);
                }
                else {
                    this.applyQueueDepth.set(spec.collection, depth - 1);
                }
            }
        };
        void run.then(settleDepth, settleDepth);
        return run;
    }
    async applyPatchOnce(spec, generation) {
        const { node, nextState, base, fold } = this.computePatch(spec);
        // HB-631 addendum 35 (fix1689): the apply query
        // races dispose like the snapshot download
        // (fix1310) — a query port that never settles
        // parked this patch (and its collection queue
        // behind it) past dispose, and the generation
        // check below only spoke after the query
        // answered. The race settles the caller with
        // the disposed verdict; its handlers consume
        // the query's late settlement, and the check
        // below still refuses the commit.
        let onDispose;
        let result;
        try {
            result = await Promise.race([
                (0, thenable_js_1.adoptThenable)(this.queryPort(node)),
                new Promise((_resolve, reject) => {
                    onDispose = () => {
                        reject(new errors_js_1.KernelError('service/disposed', 'the app-state patcher was disposed during a patch send', {
                            collection: spec.collection
                        }));
                    };
                    this.disposeWaiters.add(onDispose);
                })
            ]);
        }
        finally {
            if (onDispose !== undefined) {
                this.disposeWaiters.delete(onDispose);
            }
        }
        // HB-631 addendum 3: a dispose landing during the
        // query cleared every state and bumped the
        // generation — the accepted patch must not
        // resurrect state in the disposed patcher, and
        // resolving would claim a fold that never landed.
        if (generation !== this.generation) {
            throw new errors_js_1.KernelError('service/disposed', 'the app-state patcher was disposed during a patch send', {
                collection: spec.collection
            });
        }
        if (!result || result.tag !== 'iq') {
            throw new errors_js_1.KernelError('service/invalid-response', 'app-state patch received no usable iq response', { collection: spec.collection });
        }
        // The shared stanza-error rule (iq.ts): a stanza of type
        // "error" OR carrying an <error> child is a rejection. Checking
        // only the type attribute would let a result stanza with an
        // <error> child commit the patch and advance the local state
        // past a patch the server never accepted (HB-520 facet).
        const stanzaError = (0, iq_js_1.stanzaErrorOf)(result);
        if (stanzaError) {
            throw new errors_js_1.KernelError('iq/error', 'app-state patch was rejected by the server', {
                collection: spec.collection,
                ...(stanzaError.code !== undefined ? { stanzaCode: stanzaError.code } : {}),
                ...(stanzaError.text !== undefined ? { stanzaText: stanzaError.text } : {})
            });
        }
        // Commit only now that the server accepted the patch: a failed
        // send leaves the local version, hash and index map exactly as
        // they were, so the next patch reuses the same base version
        // instead of desyncing permanently.
        //
        // The commit is also conditional on the base still being the
        // collection's live state (HB-631): resyncCollection replaces
        // the state object outright, bypassing this collection's
        // apply queue, so it can land while this patch is in flight.
        // Folding the stale nextState over the resynced snapshot
        // would desync the collection again — but dropping the
        // commit silently (HB-631 addendum 3) left the local
        // version behind a patch the server accepted, resolved
        // success to the caller, and sent the next patch out on
        // the version the server no longer holds. The accepted
        // mutation is therefore re-folded onto the live state
        // when the live version is still the base version (the
        // snapshot predates the acceptance, so the server's fold
        // of this mutation onto that state is exactly the
        // re-fold); a live version past the accepted one whose
        // index entry already carries this patch's value MAC is
        // the same fold arrived by fetch, and the commit is
        // already landed. Anything else is a divergence the
        // caller must hear about, never a silent success.
        const live = this.states.get(spec.collection);
        if (live === base) {
            base.version = nextState.version;
            base.hash = nextState.hash;
            base.indexValueMap = nextState.indexValueMap;
            return;
        }
        if (live !== undefined && live.version === base.version) {
            let hash = new Uint8Array(live.hash);
            const indexValueMap = new Map(live.indexValueMap);
            const previous = indexValueMap.get(fold.indexKey);
            if (previous) {
                hash = mixHash(hash, expandMac(previous), -1);
            }
            if (fold.operation === 'SET') {
                if (!indexValueMap.has(fold.indexKey) && indexValueMap.size >= MAX_INDEX_VALUE_ENTRIES) {
                    throw new errors_js_1.KernelError('service/app-state-diverged', `the server accepted the patch for collection ${spec.collection} but the resynced local state cannot fold it (index map at the entry ceiling); resync the collection before patching again`, { collection: spec.collection, baseVersion: base.version, liveVersion: live.version, acceptedVersion: nextState.version });
                }
                hash = mixHash(hash, expandMac(fold.valueMac), 1);
                indexValueMap.set(fold.indexKey, fold.valueMac);
            }
            else {
                indexValueMap.delete(fold.indexKey);
            }
            live.version = nextState.version;
            live.hash = hash;
            live.indexValueMap = indexValueMap;
            return;
        }
        // HB-631 addendum 10: the landed check is symmetric.
        // A REMOVE has landed when live state at or past
        // the accepted version no longer carries the index;
        // a SET has landed when a newer live version
        // already folds past it, or the accepted version
        // itself carries this patch's exact value MAC. The
        // SET-only, MAC-exact check used to report a false
        // divergence for both reflected shapes.
        // HB-631 addendum 26: the REMOVE arm takes the same
        // superseded judgement as SET — a live version past
        // the accepted one already folds this REMOVE and
        // whatever re-SET the index after it, so the index
        // standing there is the later write, not a fork.
        // Only the accepted version itself must show the
        // index absent; a fork at that version (index
        // present) still diverges.
        const landedValueMac = live?.indexValueMap.get(fold.indexKey);
        if (live !== undefined && live.version >= nextState.version) {
            if (fold.operation === 'REMOVE' && (live.version > nextState.version || landedValueMac === undefined)) {
                return;
            }
            if (fold.operation === 'SET' &&
                (live.version > nextState.version ||
                    (landedValueMac !== undefined &&
                        landedValueMac.length === fold.valueMac.length &&
                        (0, node_crypto_1.timingSafeEqual)(landedValueMac, fold.valueMac)))) {
                return;
            }
        }
        throw new errors_js_1.KernelError('service/app-state-diverged', `the server accepted the patch for collection ${spec.collection} but the local state diverged during the send (base version ${base.version}, live version ${live?.version ?? 'none'}); resync the collection before patching again`, {
            collection: spec.collection,
            baseVersion: base.version,
            ...(live !== undefined ? { liveVersion: live.version } : {}),
            acceptedVersion: nextState.version
        });
    }
    generateMac(operation, data, keys) {
        const keyData = concatBytes([new Uint8Array([OPERATION_MAC_BYTE[operation]]), keys.keyId]);
        // HB-593 addendum 5: the trailer is the keyData
        // length as a full 8-byte big-endian integer.
        // Writing only the low byte wrapped the length mod
        // 256 once keyData reached 256 bytes (a keyId of
        // 255+), so the MAC silently diverged from the
        // recorded construction while looking well-formed.
        const trailer = new Uint8Array(8);
        new DataView(trailer.buffer).setBigUint64(0, BigInt(keyData.length));
        return hmacSha512Truncated(keys.valueMacKey, concatBytes([keyData, data, trailer]));
    }
}
exports.AppStatePatcher = AppStatePatcher;
/** Encode a one-bool-field inner action message (star/pin/archive/read shape). */
const boolAction = (value) => {
    return new proto_js_1.ProtoWriter().boolField(1, value).finish();
};
exports.boolAction = boolAction;
// ---- HB-1062: business broadcast-list app-state schema ---------------------
/**
 * HB-1062 recorded schema facts: the broadcast-list schema
 * is `business_broadcast_list`, it lives in the `regular`
 * collection at apiVersion 1, and its mutations are SET
 * and REMOVE (the patch hash is the patcher's ordinary LT
 * fold — no schema-specific hash construction is
 * recorded). The SyncActionValue field number and the
 * inner action layout are NOT recorded in the ledger, so
 * the spec builders below take the recorded action bytes
 * from the caller instead of inventing a field number:
 * this layer allocates the collection, the version, the
 * index head (the schema name, the index convention every
 * recorded schema in this tree follows), the operation,
 * and the record/event derivation around them.
 */
exports.BUSINESS_BROADCAST_LIST_SCHEMA = 'business_broadcast_list';
exports.BUSINESS_BROADCAST_LIST_COLLECTION = 'regular';
exports.BUSINESS_BROADCAST_LIST_API_VERSION = 1;
/** Local v3 bound on the participants one broadcast-list record names. */
exports.MAX_BROADCAST_LIST_PARTICIPANTS = 1024;
const BROADCAST_LIST_ID_MALFORMED = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const isBroadcastListDigitSegment = (segment) => /^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
const broadcastListFail = (message, context) => {
    throw new errors_js_1.KernelError('service/broadcast-list-invalid', message, context);
};
/** Validate one broadcast-list id: the digit user part of a broadcast address, or the address itself. */
const validateBroadcastListId = (input) => {
    if (typeof input !== 'string' || input.length === 0 || input.length > 512 || BROADCAST_LIST_ID_MALFORMED.test(input)) {
        return broadcastListFail('a broadcast-list id must be a digit list id or its broadcast address');
    }
    if ((0, identity_js_1.classifyAddress)(input) === 'broadcast') {
        const parsed = (0, jid_js_1.parseJid)(input);
        if (parsed !== undefined && isBroadcastListDigitSegment(parsed.user)) {
            return parsed.user.replace(/^0+(?=\d)/, '');
        }
        return broadcastListFail('a broadcast-list id must be a digit list id or its broadcast address');
    }
    if (isBroadcastListDigitSegment(input)) {
        return input.replace(/^0+(?=\d)/, '');
    }
    return broadcastListFail('a broadcast-list id must be a digit list id or its broadcast address');
};
exports.validateBroadcastListId = validateBroadcastListId;
/** Validate one broadcast-list record for a SET mutation or an upsert event. */
const validateBroadcastListRecord = (input) => {
    if (!input || typeof input !== 'object' || isArrayValue(input)) {
        return broadcastListFail('a broadcast-list record must be an object');
    }
    const record = input;
    // HB-729 addendum 37: the record's key set is closed —
    // a typo (`nam`) used to pass validation and drop the
    // name silently. An unknown key names the typo.
    let recordKeys;
    try {
        recordKeys = Object.keys(record);
    }
    catch {
        return broadcastListFail('a broadcast-list record could not be read (an accessor threw)');
    }
    for (const recordKey of recordKeys) {
        if (recordKey !== 'id' && recordKey !== 'name' && recordKey !== 'participants') {
            return broadcastListFail(`a broadcast-list record carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(recordKey, 512)}"`);
        }
    }
    let id;
    let name;
    let participants;
    try {
        id = record['id'];
        name = record['name'];
        participants = record['participants'];
    }
    catch {
        return broadcastListFail('a broadcast-list record could not be read (an accessor threw)');
    }
    const listId = (0, exports.validateBroadcastListId)(id);
    if (name !== undefined && (typeof name !== 'string' || name.length === 0 || name.length > 256 || BROADCAST_LIST_ID_MALFORMED.test(name))) {
        return broadcastListFail('a broadcast-list name must be a non-empty string within the cap when present');
    }
    if (!isArrayValue(participants)) {
        return broadcastListFail(`a broadcast-list record needs 1..${exports.MAX_BROADCAST_LIST_PARTICIPANTS} participants`);
    }
    // HB-1004 addendum 312: the length read sat outside
    // the guard the element reads take — a throwing
    // length getter escaped as a raw TypeError. Pin it
    // once under the same structured verdict.
    let participantsLength;
    try {
        participantsLength = participants.length;
    }
    catch {
        return broadcastListFail('a broadcast-list record could not be read (an accessor threw)');
    }
    if (!Number.isSafeInteger(participantsLength) || participantsLength === 0 || participantsLength > exports.MAX_BROADCAST_LIST_PARTICIPANTS) {
        return broadcastListFail(`a broadcast-list record needs 1..${exports.MAX_BROADCAST_LIST_PARTICIPANTS} participants`);
    }
    const members = [];
    const seen = new Set();
    for (let index = 0; index < participantsLength; index += 1) {
        let entry;
        try {
            entry = participants[index];
        }
        catch {
            return broadcastListFail('a broadcast-list record could not be read (an accessor threw)');
        }
        const kind = typeof entry === 'string' ? (0, identity_js_1.classifyAddress)(entry) : undefined;
        const parsed = typeof entry === 'string' ? (0, jid_js_1.parseJid)(entry) : undefined;
        if (typeof entry !== 'string' || (kind !== 'user-pn' && kind !== 'user-lid') || parsed === undefined || !isBroadcastListDigitSegment(parsed.user)) {
            return broadcastListFail('every broadcast-list participant must be a user address', { index });
        }
        // HB-795 addendum 104 (fix1482): the member
        // canonical kept the server verbatim, so one
        // participant stated plain and hosted passed
        // the dedupe as two members of the validated
        // record. The member folds hosted into its
        // plain class before the dedupe, like every
        // other canonical user spelling.
        const canonical = `${parsed.user.replace(/^0+(?=\d)/, '')}@${(0, identity_js_1.foldedUserServer)(parsed.server)}`;
        if (!seen.has(canonical)) {
            seen.add(canonical);
            members.push(canonical);
        }
    }
    const validated = { id: listId, participants: members };
    if (name !== undefined) {
        validated.name = name;
    }
    return validated;
};
exports.validateBroadcastListRecord = validateBroadcastListRecord;
const validateBroadcastListAction = (input) => {
    if (!input || typeof input !== 'object' || isArrayValue(input)) {
        return broadcastListFail('a broadcast-list mutation needs its recorded action (field and inner bytes)');
    }
    const record = input;
    let actionField;
    let actionInner;
    try {
        actionField = record['actionField'];
        actionInner = record['actionInner'];
    }
    catch {
        return broadcastListFail('a broadcast-list recorded action could not be read (an accessor threw)');
    }
    if (typeof actionField !== 'number' || !Number.isSafeInteger(actionField) || actionField < 2 || actionField > MAX_ACTION_FIELD) {
        return broadcastListFail('a broadcast-list recorded action field must be a protobuf field number of at least 2 (field 1 is the timestamp slot)');
    }
    if (!isByteArray(actionInner) || (0, safe_render_js_1.intrinsicByteLength)(actionInner) <= 0 || (0, safe_render_js_1.intrinsicByteLength)(actionInner) > MAX_ACTION_INNER_BYTES) {
        return broadcastListFail('a broadcast-list recorded action needs non-empty inner bytes within the action cap');
    }
    return { actionField: actionField, actionInner: (0, safe_render_js_1.copyIntrinsicBytes)(actionInner) };
};
/** The SET patch spec for one broadcast-list record (HB-1062). */
const broadcastListSetSpec = (recordInput, actionInput) => {
    const record = (0, exports.validateBroadcastListRecord)(recordInput);
    const action = validateBroadcastListAction(actionInput);
    return {
        collection: exports.BUSINESS_BROADCAST_LIST_COLLECTION,
        index: [exports.BUSINESS_BROADCAST_LIST_SCHEMA, record.id],
        apiVersion: exports.BUSINESS_BROADCAST_LIST_API_VERSION,
        operation: 'SET',
        actionField: action.actionField,
        actionInner: action.actionInner
    };
};
exports.broadcastListSetSpec = broadcastListSetSpec;
/** The REMOVE patch spec for one broadcast-list id (HB-1062). */
const broadcastListRemoveSpec = (idInput, actionInput) => {
    const id = (0, exports.validateBroadcastListId)(idInput);
    const action = validateBroadcastListAction(actionInput);
    return {
        collection: exports.BUSINESS_BROADCAST_LIST_COLLECTION,
        index: [exports.BUSINESS_BROADCAST_LIST_SCHEMA, id],
        apiVersion: exports.BUSINESS_BROADCAST_LIST_API_VERSION,
        operation: 'REMOVE',
        actionField: action.actionField,
        actionInner: action.actionInner
    };
};
exports.broadcastListRemoveSpec = broadcastListRemoveSpec;
/**
 * Derive the 'broadcast-lists.upsert' / 'broadcast-lists.delete'
 * event an applied app-state action represents (HB-1062),
 * or undefined when the action is not a broadcast-list
 * mutation. The list id rides the index; the record body
 * is host-derived from the action's recorded inner bytes,
 * exactly as other applied actions surface.
 */
const broadcastListEventFromAction = (action) => {
    if (!action || typeof action !== 'object' || action.collection !== exports.BUSINESS_BROADCAST_LIST_COLLECTION) {
        return undefined;
    }
    // HB-1062 addendum 1: the event derivation judged
    // only index[0]/index[1] — a three-part index, a
    // zero actionField, or a bogus operation all derived
    // an upsert, fabricating a broadcast-list change
    // from an action with no recorded shape. The index
    // is exactly [schema, id], the actionField is a
    // recorded action slot (at least 2; field 1 is the
    // timestamp), and the operation is SET or REMOVE.
    let index;
    let actionField;
    let operation;
    try {
        index = action.index;
        actionField = action.actionField;
        operation = action.operation;
    }
    catch {
        return undefined;
    }
    if (!isArrayValue(index) || index.length !== 2 || index[0] !== exports.BUSINESS_BROADCAST_LIST_SCHEMA || typeof index[1] !== 'string') {
        return undefined;
    }
    if (typeof actionField !== 'number' || !Number.isSafeInteger(actionField) || actionField < 2 || actionField > MAX_ACTION_FIELD) {
        return undefined;
    }
    if (operation !== 'SET' && operation !== 'REMOVE') {
        return undefined;
    }
    let id;
    try {
        id = (0, exports.validateBroadcastListId)(index[1]);
    }
    catch {
        return undefined;
    }
    return operation === 'REMOVE' ? { event: 'broadcast-lists.delete', id } : { event: 'broadcast-lists.upsert', id };
};
exports.broadcastListEventFromAction = broadcastListEventFromAction;
/** Most windows one label schedule may carry (invariant A). */
exports.MAX_LABEL_SCHEDULE_WINDOWS = 64;
const LABEL_SCHEDULE_ACTION_KEYS = new Set([
    'notificationScheduleEnabled',
    'windows',
    'muteOutside',
    'hideOutside',
    'unmutedUntilMs',
    'unhiddenUntilMs'
]);
const labelScheduleFail = (message) => {
    throw new errors_js_1.KernelError('service/invalid-request', message, {});
};
const labelScheduleResponseFail = (message) => {
    throw new errors_js_1.KernelError('service/invalid-response', message, {});
};
const reqLabelScheduleBool = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'boolean') {
        return labelScheduleFail(`label schedule ${what} must be a boolean when present`);
    }
    return value;
};
const reqLabelScheduleMinutes = (value, what) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1440) {
        return labelScheduleFail(`label schedule ${what} must be an integer of minutes within 0..1440`);
    }
    return value;
};
const reqLabelScheduleUntilMs = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_EPOCH_MS) {
        return labelScheduleFail(`label schedule ${what} must be an epoch-millisecond safe integer within the year-2100 ceiling when present`);
    }
    return value;
};
const encodeLabelScheduleWindow = (value, index) => {
    if (isDefinitiveRefusalRecord(value) || !value || typeof value !== 'object' || isArrayValue(value)) {
        return labelScheduleFail(`label schedule windows[${index}] must be an object`);
    }
    const record = value;
    let keys;
    let days;
    let startMinutes;
    let endMinutes;
    try {
        keys = Object.keys(record);
        days = record['days'];
        startMinutes = record['startMinutes'];
        endMinutes = record['endMinutes'];
    }
    catch {
        return labelScheduleFail(`label schedule windows[${index}] could not be read (an accessor threw)`);
    }
    for (const key of keys) {
        if (key !== 'days' && key !== 'startMinutes' && key !== 'endMinutes') {
            return labelScheduleFail(`label schedule windows[${index}] carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(key, 512)}"`);
        }
    }
    // fix2487 (HB-1035 addendum 66): a days array carrying
    // definitive failure fields is a schedule read marked
    // failed, not a window to encode.
    if (isDefinitiveRefusalRecord(days) || !isArrayValue(days) || days.length === 0 || days.length > 7) {
        return labelScheduleFail(`label schedule windows[${index}].days must name 1..7 days`);
    }
    const dayValues = [];
    for (const day of days) {
        if (typeof day !== 'number' || !Number.isSafeInteger(day) || day < 0 || day > 7) {
            return labelScheduleFail(`label schedule windows[${index}].days entries must be day numbers within 0..7`);
        }
        if (!dayValues.includes(day)) {
            dayValues.push(day);
        }
    }
    const packed = new proto_js_1.ProtoWriter();
    for (const day of dayValues) {
        packed.varint(day);
    }
    return new proto_js_1.ProtoWriter()
        .bytesField(1, packed.finish())
        .varintField(2, reqLabelScheduleMinutes(startMinutes, `windows[${index}].startMinutes`))
        .varintField(3, reqLabelScheduleMinutes(endMinutes, `windows[${index}].endMinutes`))
        .finish();
};
/** Encode one label schedule action into its SyncActionValue field-105 inner bytes (D-2945-A). */
const encodeLabelScheduleAction = (input) => {
    // fix2487 (HB-1035 addendum 66): the action record
    // itself takes the definitive judgement too — an
    // enumerable refusal key already refused as unknown,
    // a non-enumerable one rode through.
    if (isDefinitiveRefusalRecord(input) || !input || typeof input !== 'object' || isArrayValue(input)) {
        return labelScheduleFail('a label schedule action must be an object');
    }
    const record = input;
    let keys;
    const values = {};
    try {
        keys = Object.keys(record);
        for (const key of LABEL_SCHEDULE_ACTION_KEYS) {
            values[key] = record[key];
        }
    }
    catch {
        return labelScheduleFail('a label schedule action could not be read (an accessor threw)');
    }
    for (const key of keys) {
        if (!LABEL_SCHEDULE_ACTION_KEYS.has(key)) {
            return labelScheduleFail(`a label schedule action carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(key, 512)}"`);
        }
    }
    const writer = new proto_js_1.ProtoWriter();
    const enabled = reqLabelScheduleBool(values['notificationScheduleEnabled'], 'notificationScheduleEnabled');
    if (enabled !== undefined) {
        writer.boolField(1, enabled);
    }
    const windows = values['windows'];
    if (windows !== undefined) {
        // fix2487 (HB-1035 addendum 66): a windows array
        // carrying definitive failure fields refuses like
        // the days array inside each window.
        if (isDefinitiveRefusalRecord(windows) || !isArrayValue(windows) || windows.length > exports.MAX_LABEL_SCHEDULE_WINDOWS) {
            return labelScheduleFail(`a label schedule action carries at most ${exports.MAX_LABEL_SCHEDULE_WINDOWS} windows`);
        }
        const windowList = windows;
        for (let index = 0; index < windowList.length; index += 1) {
            writer.bytesField(2, encodeLabelScheduleWindow(windowList[index], index));
        }
    }
    const muteOutside = reqLabelScheduleBool(values['muteOutside'], 'muteOutside');
    if (muteOutside !== undefined) {
        writer.boolField(3, muteOutside);
    }
    const hideOutside = reqLabelScheduleBool(values['hideOutside'], 'hideOutside');
    if (hideOutside !== undefined) {
        writer.boolField(4, hideOutside);
    }
    const unmutedUntilMs = reqLabelScheduleUntilMs(values['unmutedUntilMs'], 'unmutedUntilMs');
    if (unmutedUntilMs !== undefined && unmutedUntilMs > 0) {
        writer.varintField(5, BigInt(unmutedUntilMs));
    }
    const unhiddenUntilMs = reqLabelScheduleUntilMs(values['unhiddenUntilMs'], 'unhiddenUntilMs');
    if (unhiddenUntilMs !== undefined && unhiddenUntilMs > 0) {
        writer.varintField(6, BigInt(unhiddenUntilMs));
    }
    return writer.finish();
};
exports.encodeLabelScheduleAction = encodeLabelScheduleAction;
const decodeLabelScheduleBool = (fields, field, what) => {
    const entry = fields.find((candidate) => candidate.field === field);
    if (entry === undefined) {
        return undefined;
    }
    if (entry.wire !== 0 || entry.varint === undefined || entry.varint > 1n) {
        return labelScheduleResponseFail(`label schedule ${what} is not a boolean varint`);
    }
    return entry.varint === 1n;
};
const decodeLabelScheduleUntilMs = (fields, field, what) => {
    const entry = fields.find((candidate) => candidate.field === field);
    if (entry === undefined) {
        return undefined;
    }
    if (entry.wire !== 0 || entry.varint === undefined || entry.varint > BigInt(MAX_EPOCH_MS)) {
        return labelScheduleResponseFail(`label schedule ${what} is outside the epoch-millisecond domain`);
    }
    return Number(entry.varint);
};
const decodeLabelScheduleWindow = (bytes) => {
    let fields;
    try {
        fields = (0, proto_js_1.readProtoFields)(bytes);
    }
    catch {
        return labelScheduleResponseFail('a label schedule window is not a readable protobuf payload');
    }
    const days = [];
    let startMinutes;
    let endMinutes;
    for (const entry of fields) {
        if (entry.field === 1 && entry.wire === 2 && entry.bytes !== undefined) {
            // Packed repeated day numbers.
            let offset = 0;
            const packed = entry.bytes;
            while (offset < packed.length) {
                let value = 0n;
                let shift = 0n;
                let terminated = false;
                while (offset < packed.length) {
                    const byte = packed[offset];
                    offset += 1;
                    value |= BigInt(byte & 0x7f) << shift;
                    if ((byte & 0x80) === 0) {
                        terminated = true;
                        break;
                    }
                    shift += 7n;
                    if (shift > 63n) {
                        return labelScheduleResponseFail('a label schedule window day is not a readable varint');
                    }
                }
                if (!terminated || value > 7n) {
                    return labelScheduleResponseFail('a label schedule window day is outside 0..7');
                }
                const day = Number(value);
                if (!days.includes(day)) {
                    days.push(day);
                }
            }
        }
        else if (entry.field === 1 && entry.wire === 0 && entry.varint !== undefined) {
            if (entry.varint > 7n) {
                return labelScheduleResponseFail('a label schedule window day is outside 0..7');
            }
            const day = Number(entry.varint);
            if (!days.includes(day)) {
                days.push(day);
            }
        }
        else if ((entry.field === 2 || entry.field === 3) && entry.wire === 0 && entry.varint !== undefined) {
            if (entry.varint > 1440n) {
                return labelScheduleResponseFail('a label schedule window bound is outside 0..1440 minutes');
            }
            if (entry.field === 2) {
                startMinutes = Number(entry.varint);
            }
            else {
                endMinutes = Number(entry.varint);
            }
        }
        else {
            return labelScheduleResponseFail('a label schedule window carries an unrecorded field');
        }
    }
    if (days.length === 0 || days.length > 7 || startMinutes === undefined || endMinutes === undefined) {
        return labelScheduleResponseFail('a label schedule window needs days, startMinutes, and endMinutes');
    }
    return { days, startMinutes, endMinutes };
};
/** Decode SyncActionValue field-105 inner bytes into a label schedule action (D-2945-A). */
const decodeLabelScheduleAction = (bytes) => {
    // fix2487 (HB-1035 addendum 66): schedule bytes
    // carrying definitive failure fields are a sync read
    // marked failed — same invalid-response verdict as
    // error-only bytes.
    if (isDefinitiveRefusalRecord(bytes) || !isByteArray(bytes) || (0, safe_render_js_1.intrinsicByteLength)(bytes) > MAX_ACTION_INNER_BYTES) {
        return labelScheduleResponseFail('a label schedule action must be protobuf bytes within the action cap');
    }
    let fields;
    try {
        fields = (0, proto_js_1.readProtoFields)((0, safe_render_js_1.copyIntrinsicBytes)(bytes));
    }
    catch {
        return labelScheduleResponseFail('a label schedule action is not a readable protobuf payload');
    }
    const action = {};
    const enabled = decodeLabelScheduleBool(fields, 1, 'notificationScheduleEnabled');
    if (enabled !== undefined) {
        action.notificationScheduleEnabled = enabled;
    }
    const windowFields = fields.filter((entry) => entry.field === 2);
    if (windowFields.length > exports.MAX_LABEL_SCHEDULE_WINDOWS) {
        return labelScheduleResponseFail(`a label schedule action carries more than ${exports.MAX_LABEL_SCHEDULE_WINDOWS} windows`);
    }
    if (windowFields.length > 0) {
        action.windows = windowFields.map((entry) => {
            if (entry.wire !== 2 || entry.bytes === undefined) {
                return labelScheduleResponseFail('a label schedule window is not a length-delimited payload');
            }
            return decodeLabelScheduleWindow(entry.bytes);
        });
    }
    const muteOutside = decodeLabelScheduleBool(fields, 3, 'muteOutside');
    if (muteOutside !== undefined) {
        action.muteOutside = muteOutside;
    }
    const hideOutside = decodeLabelScheduleBool(fields, 4, 'hideOutside');
    if (hideOutside !== undefined) {
        action.hideOutside = hideOutside;
    }
    const unmutedUntilMs = decodeLabelScheduleUntilMs(fields, 5, 'unmutedUntilMs');
    if (unmutedUntilMs !== undefined) {
        action.unmutedUntilMs = unmutedUntilMs;
    }
    const unhiddenUntilMs = decodeLabelScheduleUntilMs(fields, 6, 'unhiddenUntilMs');
    if (unhiddenUntilMs !== undefined) {
        action.unhiddenUntilMs = unhiddenUntilMs;
    }
    for (const entry of fields) {
        if (entry.field < 1 || entry.field > 6) {
            return labelScheduleResponseFail('a label schedule action carries an unrecorded field');
        }
    }
    return action;
};
exports.decodeLabelScheduleAction = decodeLabelScheduleAction;
/**
 * Derive the label schedule an applied app-state action
 * carries (D-2945-A), or undefined when the action is not
 * a field-105 label schedule. The index parts ride
 * verbatim for the host's label derivation, like the
 * other label actions.
 */
const labelScheduleFromAction = (action) => {
    if (!action || typeof action !== 'object') {
        return undefined;
    }
    let actionField;
    let index;
    let actionInner;
    try {
        actionField = action.actionField;
        index = action.index;
        actionInner = action.actionInner;
    }
    catch {
        return undefined;
    }
    if (actionField !== exports.SYNC_ACTION_FIELD.labelSchedule || !isArrayValue(index)) {
        return undefined;
    }
    try {
        return { index: [...index], schedule: (0, exports.decodeLabelScheduleAction)(actionInner) };
    }
    catch {
        return undefined;
    }
};
exports.labelScheduleFromAction = labelScheduleFromAction;
//# sourceMappingURL=appstate.js.map