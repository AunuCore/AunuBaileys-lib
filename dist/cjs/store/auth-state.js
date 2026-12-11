"use strict";
// Auth-state backends (spec/catalog-fragments/p2-auth-proto.md, Bagian A).
//
// An auth state in this tree is the pair of contracts that already
// exist: CredsStore (+ PairingWindowStore) for credentials and
// SignalStore for signal keys. Every backend below provides ONE
// string key/value store (AuthKeyValueStore); the generic adapter
// makeAuthStateFromStore maps both contracts onto it under a namespace
// prefix, so creds and keys share one backend, one namespace and one
// isolation rule instead of six near-identical typed implementations.
//
// External database backends take a minimal host-injected client: the
// host owns the driver (and its license), this package adds no hard
// dependency for them. The single-file backend is fully in-tree on
// node:fs and writes atomically (temp file in the same directory,
// then rename), as the CredsStore contract requires.
Object.defineProperty(exports, "__esModule", { value: true });
exports.useRedisAuthState = exports.RedisKeyValueStore = exports.useMongoAuthState = exports.MongoKeyValueStore = exports.usePostgresAuthState = exports.useMysqlAuthState = exports.useSqliteAuthState = exports.SqlKeyValueStore = exports.useSingleFileAuthState = exports.SingleFileKeyValueStore = exports.makeAuthStateFromStore = exports.MemoryAuthKeyValueStore = void 0;
const node_crypto_1 = require("node:crypto");
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const errors_js_1 = require("../kernel/errors.js");
const creds_js_1 = require("../kernel/session/creds.js");
const signal_store_js_1 = require("../signal/signal-store.js");
// ---- errors, guards ---------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`auth-state/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;
// HB-1004 addendum 69: Buffer.from(bytes) copies the CLAIMED
// length of a shadowed view, persisting bytes from outside it;
// new Uint8Array(bytes) copies the intrinsic view.
const encodeB64 = (bytes) => Buffer.from(new Uint8Array(bytes)).toString('base64');
const decodeB64 = (value, what) => {
    if (typeof value !== 'string' || !BASE64_SHAPE.test(value) || value.length % 4 !== 0) {
        fail('corrupt-record', `${what} is not valid base64 in the stored record`, { what });
    }
    return Buffer.from(value, 'base64');
};
// HB-1015 addendum 4: the load-side decode mirrors the save-side
// semantic caps. A stored record this store could never have
// written (1-byte key material, a 1.000-entry skipped/retired list,
// duplicate skipped iterations) used to load as a legitimate record
// and only fail — or silently reopen a replay hole — downstream.
const decodeB64Exact = (value, what, exactLength, publicKey = false) => {
    const bytes = decodeB64(value, what);
    if (bytes.length !== exactLength || (publicKey && bytes[0] !== 0x05)) {
        fail('corrupt-record', `${what} must be exactly ${exactLength} bytes${publicKey ? ' with the 0x05 public-key prefix' : ''} in the stored record`, { what });
    }
    return bytes;
};
const reqStoredId = (value, what, min, max) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        fail('corrupt-record', `${what} must be an integer in [${min}, ${max}] in the stored record`, { what });
    }
    return value;
};
const reqStoredString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('corrupt-record', `${what} must be a non-empty string in the stored record`, { what });
    }
    return value;
};
// HB-625 addendum 10: save-boundary callers pass the field's real
// range (mirroring the provider's load guards and the in-memory
// store); load/decode callers keep the wide default so a stored
// record's diagnosis stays with the provider.
const reqId = (value, what, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        fail('invalid-id', `${what} must be an integer in [${min}, ${max}], got ${String(value)}`, { what });
    }
    return value;
};
const parseJsonRecord = (text, what) => {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        fail('corrupt-record', `${what} is not valid JSON in the store`, { what });
    }
    if (!isRecord(parsed)) {
        fail('corrupt-record', `${what} must be a JSON object in the store`, { what });
    }
    return parsed;
};
// ---- the key/value contract ---------------------------------------------------
/** Largest single stored value (characters); auth records are keys and small blobs, never bulk data. */
const MAX_VALUE_LENGTH = 8 * 1024 * 1024;
/** Largest store key (characters); keys embed addresses and state keys, which are short by construction. */
const MAX_KEY_LENGTH = 1024;
// HB-625 addendum 13 / HB-1018 addendum 26: whitespace or a C0/DEL
// control ANYWHERE in a key (padded, internal, embedded) persists a
// ghost slot no real peer lookup can ever name. The write-side key
// guard and the backend-return cap check share this alphabet, so a
// control-bearing key can neither be written nor surface verbatim
// from a backend list as a peer address.
const KEY_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/;
const checkKey = (key) => {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || KEY_FORBIDDEN_CHARS.test(key)) {
        fail('invalid-key', 'a store key must be a non-empty string without whitespace or control characters, within the length cap', { length: typeof key === 'string' ? key.length : -1 });
    }
};
const checkValue = (value) => {
    if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) {
        fail('invalid-value', 'a store value must be a string within the length cap', { length: typeof value === 'string' ? value.length : -1 });
    }
};
// HB-1015: a backend's RETURN values are untrusted input exactly
// like its stored records. A host client answering a non-string
// value, a null row/document, or a non-string key used to leak
// verbatim through get/loadSession or throw a raw TypeError out of
// list — validate the shape at the boundary and refuse with the
// same structured corrupt-record error the decode paths use. The
// key list is snapshotted element by element so a getter element
// cannot change between validation and use.
const checkBackendValue = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string') {
        fail('corrupt-record', `${what} must be a string or undefined`, { what });
    }
    // HB-1015 addendum 3: the write-side value ceiling binds the
    // return side too — a foreign or corrupt entry past 8 MiB is a
    // record this store could never have written, and loading it
    // whole re-parses megabytes on every read.
    if (value.length > MAX_VALUE_LENGTH) {
        fail('corrupt-record', `${what} exceeds the stored-value length cap`, {
            what,
            length: value.length
        });
    }
    return value;
};
/**
 * Shape-only snapshot of a backend key list (array of strings,
 * deduped). Split from the cap check below (HB-1015 addendum 3)
 * so callers can first narrow to the keys that are actually
 * theirs — a foreign over-cap key in another namespace must not
 * refuse a list, and clearAll must be able to isolate one
 * undeletable key instead of wedging on it.
 */
const snapshotBackendKeys = (value, what) => {
    if (!Array.isArray(value)) {
        fail('corrupt-record', `${what} must be an array of key strings`, { what });
    }
    const keys = [];
    const seen = new Set();
    for (const entry of value) {
        if (typeof entry !== 'string') {
            fail('corrupt-record', `${what} must be an array of key strings`, { what });
        }
        // HB-1015 addendum 2: a backend answering the same key
        // twice duplicated ids/addresses downstream and made
        // clearAll delete one key repeatedly — first wins.
        if (!seen.has(entry)) {
            seen.add(entry);
            keys.push(entry);
        }
    }
    return keys;
};
/**
 * HB-1015 addendum 3: the write-side key ceiling (non-empty, no
 * NUL, <= MAX_KEY_LENGTH) binds keys a backend RETURNS too. A
 * returned key past the cap could never be deleted through the
 * backend's own checkKey, and a NUL-bearing session key surfaced
 * verbatim as a peer address. `maxLength` exists for the redis
 * backend, whose returned keys still carry its own prefix.
 */
const assertBackendKeyCaps = (keys, what, maxLength = MAX_KEY_LENGTH) => {
    for (const entry of keys) {
        if (entry.length === 0 || entry.length > maxLength || KEY_FORBIDDEN_CHARS.test(entry)) {
            fail('corrupt-record', `${what} holds a key outside the store key cap`, {
                what,
                length: entry.length
            });
        }
    }
    return keys;
};
const checkBackendKeys = (value, what, maxLength = MAX_KEY_LENGTH) => assertBackendKeyCaps(snapshotBackendKeys(value, what), what, maxLength);
/** In-tree in-memory AuthKeyValueStore: the reference backend and the one tests diff the others against. */
class MemoryAuthKeyValueStore {
    entries = new Map();
    async get(key) {
        checkKey(key);
        return this.entries.get(key);
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        this.entries.set(key, value);
    }
    async delete(key) {
        checkKey(key);
        this.entries.delete(key);
    }
    async list(prefix) {
        return [...this.entries.keys()].filter((key) => key.startsWith(prefix));
    }
}
exports.MemoryAuthKeyValueStore = MemoryAuthKeyValueStore;
// ---- credential / record codecs ----------------------------------------------
const credentialsToRawView = (creds) => {
    // HB-1004 add. 22/39: read each pair and field exactly once.
    // Guarding one read of identityKey/noiseKey/
    // pairingEphemeralKeyPair and dereferencing a later read let a
    // getter returning a pair then null throw a raw TypeError past
    // this structured guard.
    const identityKey = creds && typeof creds === 'object' ? creds.identityKey : undefined;
    const noiseKey = creds && typeof creds === 'object' ? creds.noiseKey : undefined;
    if (!identityKey || typeof identityKey !== 'object' || !noiseKey || typeof noiseKey !== 'object') {
        fail('invalid-credentials', 'cannot save credentials without identityKey and noiseKey pairs');
    }
    const identity = identityKey;
    const noise = noiseKey;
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
    return {
        identityKey: { public: identity.publicKey, private: identity.privateKey },
        noiseKey: { public: noise.publicKey, private: noise.privateKey },
        registrationId,
        ...(me ? { me } : {}),
        ...(advSecretKey ? { advSecretKey } : {}),
        ...(accountDetails ? { accountDetails } : {}),
        // The provisional pairing markers travel with the creds (SCAN-S1):
        // dropping them here silently promoted a never-registered
        // placeholder `me` to a registration on the next load, defeating
        // the HB-611 load-side defence for every adapter-backed store.
        ...(pairingCode !== undefined ? { pairingCode } : {}),
        ...(pairingEphemeralKeyPair
            ? { pairingEphemeralKeyPair: { public: ephemeralPublic, private: ephemeralPrivate } }
            : {}),
        ...(pairingCodeRef !== undefined ? { pairingCodeRef } : {}),
        ...(pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt } : {})
    };
};
const encodeCredentials = (creds) => {
    // Re-run the tree's single normalization boundary on the way in, so a
    // hand-assembled object is validated exactly like raw host input.
    const normalized = (0, creds_js_1.snapshotCredentials)((0, creds_js_1.normalizeCredentials)(credentialsToRawView(creds)));
    const record = {
        identityKey: { public: encodeB64(normalized.identityKey.publicKey), private: encodeB64(normalized.identityKey.privateKey) },
        noiseKey: { public: encodeB64(normalized.noiseKey.publicKey), private: encodeB64(normalized.noiseKey.privateKey) },
        registrationId: normalized.registrationId
    };
    if (normalized.me) {
        record['me'] = normalized.me;
    }
    if (normalized.advSecretKey) {
        record['advSecretKey'] = encodeB64(normalized.advSecretKey);
    }
    if (normalized.accountDetails) {
        record['accountDetails'] = encodeB64(normalized.accountDetails);
    }
    if (normalized.pairingCode !== undefined) {
        record['pairingCode'] = normalized.pairingCode;
    }
    if (normalized.pairingEphemeralKeyPair) {
        record['pairingEphemeralKeyPair'] = {
            public: encodeB64(normalized.pairingEphemeralKeyPair.publicKey),
            private: encodeB64(normalized.pairingEphemeralKeyPair.privateKey)
        };
    }
    if (normalized.pairingCodeRef) {
        record['pairingCodeRef'] = encodeB64(normalized.pairingCodeRef);
    }
    if (normalized.pairingCodeGeneratedAt !== undefined) {
        record['pairingCodeGeneratedAt'] = normalized.pairingCodeGeneratedAt;
    }
    return JSON.stringify(record);
};
const decodeCredentials = (text) => {
    const record = parseJsonRecord(text, 'credentials');
    const pair = (value, what) => {
        if (!isRecord(value)) {
            fail('corrupt-record', `credentials.${what} must be an object in the stored record`, { what });
        }
        const rec = value;
        return { public: reqStoredString(rec['public'], `${what}.public`), private: reqStoredString(rec['private'], `${what}.private`) };
    };
    const raw = {
        identityKey: pair(record['identityKey'], 'identityKey'),
        noiseKey: pair(record['noiseKey'], 'noiseKey'),
        registrationId: record['registrationId']
    };
    if (record['me'] !== undefined) {
        if (!isRecord(record['me'])) {
            fail('corrupt-record', 'credentials.me must be an object in the stored record');
        }
        const me = record['me'];
        raw.me = { id: me['id'], ...(me['name'] !== undefined ? { name: me['name'] } : {}) };
    }
    if (record['advSecretKey'] !== undefined) {
        raw.advSecretKey = reqStoredString(record['advSecretKey'], 'advSecretKey');
    }
    if (record['accountDetails'] !== undefined) {
        raw.accountDetails = decodeB64(record['accountDetails'], 'accountDetails');
    }
    if (record['pairingCode'] !== undefined) {
        raw.pairingCode = record['pairingCode'];
    }
    if (record['pairingEphemeralKeyPair'] !== undefined) {
        raw.pairingEphemeralKeyPair = pair(record['pairingEphemeralKeyPair'], 'pairingEphemeralKeyPair');
    }
    if (record['pairingCodeRef'] !== undefined) {
        raw.pairingCodeRef = decodeB64(record['pairingCodeRef'], 'pairingCodeRef');
    }
    if (record['pairingCodeGeneratedAt'] !== undefined) {
        raw.pairingCodeGeneratedAt = record['pairingCodeGeneratedAt'];
    }
    // Decode goes through the same normalization boundary as load: bad
    // lengths or a bad registrationId surface as structured errors.
    return (0, creds_js_1.normalizeCredentials)(raw);
};
const encodePair = (pair) => {
    // HB-1004 add. 39: read each key once, so the stored pair is
    // the pair the caller handed in, not a getter's second answer.
    const publicKey = pair.publicKey;
    const privateKey = pair.privateKey;
    return JSON.stringify({
        public: encodeB64(reqKeyBytes(publicKey, 'identity public key', 33, true)),
        private: encodeB64(reqKeyBytes(privateKey, 'identity private key', 32))
    });
};
const decodePair = (text, what) => {
    const record = parseJsonRecord(text, what);
    return {
        publicKey: decodeB64Exact(record['public'], `${what}.public`, 33, true),
        privateKey: decodeB64Exact(record['private'], `${what}.private`, 32)
    };
};
/**
 * Save-boundary shape guard (HB-625), the same rule `saveIdentity`
 * and `savePeerIdentity` already enforce: every key-material field
 * must be a Uint8Array. Anything else — a missing field, a base64
 * string, a plain array — is rejected with
 * `auth-state/invalid-record` instead of dereferencing into a raw
 * TypeError or silently base64-encoding a string's UTF-8 bytes as
 * if they were key material. Strings are REJECTED, not decoded:
 * accepting them here would store different bytes than the caller
 * meant, and the identity boundary in this same file rejects them.
 */
const reqKeyBytes = (value, what, exactLength, publicKey = false, maxLength) => {
    if (!(value instanceof Uint8Array)) {
        fail('invalid-record', `${what} must be a byte array`, { what });
    }
    // Zero-length key material is rejected at the same boundary
    // (HB-717): it would encode to an empty base64 string, which the
    // load-side decoder refuses as `auth-state/corrupt-record`, so a
    // record saved here could never be read back by this same store.
    // HB-1004 addendum 69: measure the view intrinsically — a
    // shadowed length claimed 33/32 for a 1-byte array and the
    // out-of-view bytes were persisted as key material.
    const byteLength = (0, signal_store_js_1.intrinsicByteLength)(value);
    if (byteLength === 0) {
        fail('invalid-record', `${what} must not be empty`, { what });
    }
    // HB-625 addendum 8: exact length per field, mirroring the
    // in-memory store (33-byte prefixed public keys, 32-byte
    // private/chain/message keys, 64-byte signatures). The adapter
    // accepted 1-byte key material the memory store rejects, so the
    // two SignalStore implementations diverged on what a record is.
    if (exactLength !== undefined && byteLength !== exactLength) {
        fail('invalid-record', `${what} must be exactly ${exactLength} bytes`, { what });
    }
    // HB-625 addendum 10: a 33-byte public key without the 0x05
    // type prefix is refused by the provider on every load —
    // refuse it at save, mirroring the in-memory store.
    if (publicKey && value[0] !== 0x05) {
        fail('invalid-record', `${what} must carry the 0x05 public-key prefix`, { what });
    }
    // HB-625 addendum 14: the one variable-length byte field (the
    // distribution snapshot) carries the in-memory store's 4096
    // ceiling here too — the adapter persisted a 100.000-byte
    // snapshot the memory store refuses.
    if (maxLength !== undefined && byteLength > maxLength) {
        fail('invalid-record', `${what} must be at most ${maxLength} bytes`, { what });
    }
    return value;
};
const encodePreKey = (record, signed) => {
    // HB-1004 add. 39: read keyPair (and each field) exactly once.
    // Guarding one read of record.keyPair and dereferencing a later
    // read let a getter returning a pair then null throw a raw
    // TypeError past the invalid-record guard.
    const keyPair = isRecord(record) ? record['keyPair'] : undefined;
    if (!isRecord(keyPair)) {
        fail('invalid-record', 'a pre-key record needs a keyPair object');
    }
    const pair = keyPair;
    const keyId = record.keyId;
    const publicKey = pair.publicKey;
    const privateKey = pair.privateKey;
    const signature = signed ? record.signature : undefined;
    const out = {
        keyId: reqId(keyId, 'pre-key id', 1, 0x7fffffff),
        public: encodeB64(reqKeyBytes(publicKey, 'pre-key public key', 33, true)),
        private: encodeB64(reqKeyBytes(privateKey, 'pre-key private key', 32))
    };
    if (signed) {
        out['signature'] = encodeB64(reqKeyBytes(signature, 'signed pre-key signature', 64));
    }
    return JSON.stringify(out);
};
const decodePreKey = (text, expectedId, signed) => {
    const record = parseJsonRecord(text, signed ? 'signed pre-key' : 'pre-key');
    const keyId = record['keyId'];
    if (typeof keyId !== 'number' || keyId !== expectedId) {
        fail('corrupt-record', 'a stored pre-key record carries a keyId that does not match its store key', { expected: expectedId });
    }
    const base = {
        keyId: expectedId,
        keyPair: {
            publicKey: decodeB64Exact(record['public'], 'pre-key.public', 33, true),
            privateKey: decodeB64Exact(record['private'], 'pre-key.private', 32)
        }
    };
    if (!signed) {
        return base;
    }
    return { ...base, signature: decodeB64Exact(record['signature'], 'signed-pre-key.signature', 64) };
};
const encodeSenderKeyState = (state) => {
    if (!state || typeof state !== 'object') {
        fail('invalid-record', 'a sender-key state must be an object');
    }
    // HB-1004 add. 27/39: snapshot every field exactly once, then
    // validate and encode those locals. Guarding one read of
    // skippedMessageKeys/signingPrivateKey and using a later read
    // let a changing getter throw a raw TypeError or store bytes
    // that were never the ones checked.
    const skippedMessageKeys = state.skippedMessageKeys;
    const keyId = state.keyId;
    const iteration = state.iteration;
    const chainKey = state.chainKey;
    const signingPublicKey = state.signingPublicKey;
    const signingPrivateKey = state.signingPrivateKey;
    const distributionMessage = state.distributionMessage;
    if (!Array.isArray(skippedMessageKeys)) {
        fail('invalid-record', 'a sender-key state needs a skippedMessageKeys array');
    }
    // HB-625 addendum 8: the skipped-key cap the in-memory store
    // enforces (200) applies here too — the adapter persisted
    // unbounded skipped arrays.
    if (skippedMessageKeys.length > 200) {
        fail('invalid-record', 'a sender-key state holds at most 200 skipped message keys');
    }
    const validKeyId = reqId(keyId, 'sender-key id', 0, 0xffffffff);
    const validIteration = reqId(iteration, 'sender-key iteration', 0, 0x7fffffff);
    const validChainKey = reqKeyBytes(chainKey, 'sender-key chain key', 32);
    const validSigningPublicKey = reqKeyBytes(signingPublicKey, 'sender-key signing public key', 33, true);
    const validSigningPrivateKey = signingPrivateKey === undefined ? undefined : reqKeyBytes(signingPrivateKey, 'sender-key signing private key', 32);
    const validDistributionMessage = distributionMessage === undefined
        ? undefined
        : reqKeyBytes(distributionMessage, 'sender-key distribution message', undefined, false, 4096);
    const skippedValidated = [];
    const out = {
        keyId: validKeyId,
        iteration: validIteration,
        chainKey: encodeB64(validChainKey),
        signingPublicKey: encodeB64(validSigningPublicKey),
        skippedMessageKeys: (() => {
            // HB-625 addendum 10: duplicate skipped iterations
            // (a replay hole, HB-936 addendum 1) are refused at
            // save, mirroring the in-memory store.
            const seen = new Set();
            return [...skippedMessageKeys].map((entry) => {
                if (!isRecord(entry)) {
                    fail('invalid-record', 'a skipped message key entry must be an object');
                }
                const rec = entry;
                const entryIteration = rec.iteration;
                const entryMessageKey = rec.messageKey;
                const validIteration = reqId(entryIteration, 'skipped message-key iteration', 0, 0x7fffffff);
                if (seen.has(validIteration)) {
                    fail('invalid-record', 'skippedMessageKeys holds two entries for one iteration');
                }
                seen.add(validIteration);
                const validMessageKey = reqKeyBytes(entryMessageKey, 'skipped message key', 32);
                skippedValidated.push({ iteration: validIteration, messageKey: validMessageKey });
                return {
                    iteration: validIteration,
                    messageKey: encodeB64(validMessageKey)
                };
            });
        })()
    };
    if (validSigningPrivateKey !== undefined) {
        out['signingPrivateKey'] = encodeB64(validSigningPrivateKey);
    }
    if (validDistributionMessage !== undefined) {
        out['distributionMessage'] = encodeB64(validDistributionMessage);
    }
    // HB-625 addendum 12: shape is not consistency — refuse a state
    // the provider would refuse on every load, mirroring the
    // in-memory store, before it can overwrite a healthy slot.
    (0, signal_store_js_1.assertSenderKeyStateConsistent)({
        keyId: validKeyId,
        iteration: validIteration,
        chainKey: validChainKey,
        signingPublicKey: validSigningPublicKey,
        ...(validSigningPrivateKey !== undefined ? { signingPrivateKey: validSigningPrivateKey } : {}),
        skippedMessageKeys: skippedValidated,
        ...(validDistributionMessage !== undefined ? { distributionMessage: validDistributionMessage } : {})
    }, (reason) => fail('invalid-record', `a sender-key state is inconsistent: ${reason}`));
    return JSON.stringify(out);
};
const decodeSenderKeyState = (text) => {
    const record = parseJsonRecord(text, 'sender-key state');
    const skippedRaw = record['skippedMessageKeys'];
    if (!Array.isArray(skippedRaw)) {
        fail('corrupt-record', 'a stored sender-key state needs a skippedMessageKeys array');
    }
    if (skippedRaw.length > 200) {
        fail('corrupt-record', 'a stored sender-key state holds more than 200 skipped message keys');
    }
    const seenSkipped = new Set();
    const state = {
        keyId: reqStoredId(record['keyId'], 'sender-key id', 0, 0xffffffff),
        iteration: reqStoredId(record['iteration'], 'sender-key iteration', 0, 0x7fffffff),
        chainKey: decodeB64Exact(record['chainKey'], 'sender-key.chainKey', 32),
        signingPublicKey: decodeB64Exact(record['signingPublicKey'], 'sender-key.signingPublicKey', 33, true),
        skippedMessageKeys: skippedRaw.map((entry) => {
            if (!isRecord(entry)) {
                fail('corrupt-record', 'a stored skipped message key needs a numeric iteration');
            }
            const rec = entry;
            const entryIteration = reqStoredId(rec['iteration'], 'skipped message-key iteration', 0, 0x7fffffff);
            if (seenSkipped.has(entryIteration)) {
                fail('corrupt-record', 'a stored sender-key state holds two skipped entries for one iteration');
            }
            seenSkipped.add(entryIteration);
            return { iteration: entryIteration, messageKey: decodeB64Exact(rec['messageKey'], 'skipped.messageKey', 32) };
        })
    };
    if (record['signingPrivateKey'] !== undefined) {
        state.signingPrivateKey = decodeB64Exact(record['signingPrivateKey'], 'sender-key.signingPrivateKey', 32);
    }
    if (record['distributionMessage'] !== undefined) {
        const distribution = decodeB64(record['distributionMessage'], 'sender-key.distributionMessage');
        if (distribution.length === 0 || distribution.length > 4096) {
            fail('corrupt-record', 'a stored sender-key distribution message is outside the size cap');
        }
        state.distributionMessage = distribution;
    }
    return state;
};
const NAMESPACE_SHAPE = /^[A-Za-z0-9._-]{1,64}$/;
const resolveNamespace = (options) => {
    const namespace = options.namespace ?? 'default';
    if (typeof namespace !== 'string' || !NAMESPACE_SHAPE.test(namespace)) {
        throw new errors_js_1.ConfigError('invalid-namespace', 'auth-state namespace must be 1-64 characters of [A-Za-z0-9._-]', { namespace: String(namespace) });
    }
    return namespace;
};
const checkStoreShape = (store) => {
    // HB-1004 add. 18: read each method exactly once, validate the
    // locals, and hand back bound snapshots. Validating one read
    // and re-reading the method on every operation let a getter
    // returning a function then a string throw a raw TypeError
    // past this constructor guard.
    const get = store && typeof store === 'object' ? store.get : undefined;
    const set = store && typeof store === 'object' ? store.set : undefined;
    const del = store && typeof store === 'object' ? store.delete : undefined;
    const list = store && typeof store === 'object' ? store.list : undefined;
    const dispose = store && typeof store === 'object' ? store.dispose : undefined;
    if (typeof get !== 'function' || typeof set !== 'function' || typeof del !== 'function' || typeof list !== 'function') {
        throw new errors_js_1.ConfigError('invalid-auth-store', 'makeAuthStateFromStore needs an AuthKeyValueStore with get/set/delete/list methods');
    }
    return {
        get: get.bind(store),
        set: set.bind(store),
        delete: del.bind(store),
        list: list.bind(store),
        dispose: typeof dispose === 'function' ? dispose.bind(store) : undefined
    };
};
/**
 * Generic adapter (recorded name: `auth-store` / makeAuthStateFromStore).
 * Maps the tree's CredsStore + SignalStore contracts onto any
 * AuthKeyValueStore under `<namespace>:`.
 */
/**
 * Every auth-state factory takes an options object; the default
 * parameter only covers `undefined` (HB-808). An explicit `null`
 * from a JS host (a parsed config, a conditional spread) used to
 * sail past the default and throw a raw TypeError on the first
 * dereference inside the factory — refuse it up front with the
 * same structured shape the sibling factories use for bad input.
 */
const checkOptionsShape = (options) => {
    if (!options || typeof options !== 'object') {
        throw new errors_js_1.ConfigError('invalid-options', 'auth-state options must be an object when supplied', {
            received: options === null ? 'null' : typeof options
        });
    }
};
const sharedChainsByBackend = new WeakMap();
const sharedChainsFor = (store, namespace) => {
    let byNamespace = sharedChainsByBackend.get(store);
    if (byNamespace === undefined) {
        byNamespace = new Map();
        sharedChainsByBackend.set(store, byNamespace);
    }
    let shared = byNamespace.get(namespace);
    if (shared === undefined) {
        shared = { tails: new Map(), epoch: 0 };
        byNamespace.set(namespace, shared);
    }
    return shared;
};
const buildAuthState = (store, options, ownsStore) => {
    checkOptionsShape(options);
    const storeMethods = checkStoreShape(store);
    // HB-1004 add. 22: read onEvict once; validating one read and
    // storing a later read let a getter swap the hook for a
    // non-function whose throw was swallowed at notify time, so
    // evictions were counted but never delivered.
    const onEvict = options.onEvict;
    if (onEvict !== undefined && typeof onEvict !== 'function') {
        throw new errors_js_1.ConfigError('invalid-eviction-hook', 'makeAuthStateFromStore onEvict must be a function', { received: typeof onEvict });
    }
    const evictionCountsByKind = new Map();
    const namespace = resolveNamespace(options);
    const sharedChains = sharedChainsFor(store, namespace);
    const prefix = `${namespace}:`;
    // HB-759: eviction notifications are delivered only after the
    // eviction loop that produced them has finished deleting, and
    // evictions caused by a hook that saves back into this same auth
    // state are counted but NOT notified. Notifying from inside the
    // loop let a rescue/pin hook re-enter the save path recursively —
    // for this async adapter each cycle starts a fresh stack, so the
    // ping-pong never even hit a stack limit and the save never
    // settled. The suppression is sticky, not just a during-delivery
    // flag: an async hook's save lands AFTER delivery returns, so a
    // flag alone would already be cleared when its eviction arrives.
    // Suppression therefore holds until a later save fits within its
    // collection's cap (see enforceCap), which a ping-pong chain —
    // every hop over cap by construction — never produces.
    let notifyingEvictions = false;
    let evictionNoticeSuppressed = false;
    // HB-759 addendum 1: the full keys of the most recently
    // DELIVERED eviction batch. The sticky suppression above was
    // designed for one chain — a hook rescuing its own evicted
    // keys — but it also swallowed every later batch for as long
    // as the collection stayed over cap, so during a prolonged
    // eviction stream (a host rotating thousands of sessions)
    // the hook heard only the first batch and stayed blind while
    // the counts kept climbing. Suppression now also lifts when
    // an over-cap save's own key is not part of that last batch:
    // such a save cannot be a hop of the rescue chain (a rescue
    // writes back exactly a just-notified key), so its evictions
    // are a fresh event the hook must hear. See enforceCap.
    let lastNotifiedEvictedKeys = new Set();
    const noteEvictions = (kind, fullKeys) => {
        for (const fullKey of fullKeys) {
            evictionCountsByKind.set(kind, (evictionCountsByKind.get(kind) ?? 0) + 1);
        }
        if (onEvict === undefined || fullKeys.length === 0 || notifyingEvictions || evictionNoticeSuppressed) {
            return;
        }
        notifyingEvictions = true;
        try {
            for (const fullKey of fullKeys) {
                try {
                    // HB-676 add. 22: swallow an async hook's
                    // rejection like its sync throw.
                    const returned = onEvict({ kind, key: fullKey.slice(prefix.length) });
                    // HB-676 addendum 36 (same class as the in-memory
                    // store): assimilate through Promise.resolve — a
                    // thenable without catch, or a catch returning a
                    // rejected promise, escaped as unhandled.
                    void Promise.resolve(returned).then(() => undefined, () => undefined);
                }
                catch {
                    // The count above already recorded the eviction; a
                    // failing hook must not break the save in progress.
                }
            }
        }
        finally {
            notifyingEvictions = false;
            evictionNoticeSuppressed = true;
            lastNotifiedEvictedKeys = new Set(fullKeys);
        }
    };
    let closed = false;
    const assertOpen = () => {
        if (closed) {
            fail('closed', 'this auth state has been disposed');
        }
    };
    const key = (inner) => `${prefix}${inner}`;
    const get = async (inner) => {
        assertOpen();
        // HB-1015: validate the backend's answer here, the one
        // funnel every load path shares, so a non-string value can
        // never leak out typed as a stored string.
        return checkBackendValue(await storeMethods.get(key(inner)), 'a stored value');
    };
    const set = async (inner, value) => {
        assertOpen();
        await storeMethods.set(key(inner), value);
    };
    const del = async (inner) => {
        assertOpen();
        await storeMethods.delete(key(inner));
    };
    const listInner = async (innerPrefix) => {
        assertOpen();
        // HB-1015 addendum 3: narrow to this namespace's keys
        // before the cap check, so a foreign over-cap key the
        // backend volunteered cannot refuse the list — but a key
        // that IS ours and past the cap (or NUL-bearing) is a
        // corrupt record, never a verbatim peer address.
        const full = snapshotBackendKeys(await storeMethods.list(key(innerPrefix)), 'a backend key list');
        return assertBackendKeyCaps(full.filter((entry) => entry.startsWith(key(innerPrefix))), 'a backend key list');
    };
    // Collection caps for the signal collections (HB-613), identical
    // to the in-memory store's budgets in src/signal/memory-store.ts:
    // design invariant A requires every collection to be bounded with
    // a written eviction policy, and the two SignalStore
    // implementations must not diverge in how much state they retain.
    // Eviction policy: after each save, while a collection exceeds
    // its cap the excess keys are deleted through the KV contract's
    // own list + delete. Victims are chosen oldest-written first,
    // mirroring the in-memory store's oldest-inserted eviction: keys
    // already present at this instance's FIRST trim of the collection
    // (pre-existing backend state — the KV contract carries no
    // insertion order to consult for them) go first, then keys in
    // the order this instance wrote them. A key that only APPEARS
    // after that first trim was written by a sibling instance
    // sharing the backend while this instance lives (HB-725
    // addendum 2): it is treated as freshly written, never as a
    // pre-existing leftover, so a live sibling's just-saved record
    // is not the first victim of this instance's trim.
    // Among keys of equal write age the order is deterministic —
    // numeric-aware ascending for the id-keyed collections (pre-keys,
    // signed pre-keys), so the SMALLEST ids are evicted first, and
    // plain lexicographic order for the address/key-string
    // collections (sessions, sender-key states, peer identities).
    const MAX_ADAPTER_PRE_KEYS = 10_000;
    const MAX_ADAPTER_SIGNED_PRE_KEYS = 1_000;
    const MAX_ADAPTER_SESSIONS = 2_000;
    const MAX_ADAPTER_SENDER_KEY_STATES = 1_000;
    const MAX_ADAPTER_PEER_IDENTITIES = 10_000;
    // HB-788: the retired sender-key id collection is bounded by the
    // same 1,000-state-key budget the in-memory store applies to its
    // retiredSenderKeyIds map (MAX_SENDER_KEY_STATES there) — the cap
    // counts STATE KEYS, not ids; the per-state-key id list stays
    // bounded by the provider, exactly as in the in-memory store.
    const MAX_ADAPTER_RETIRED_SENDER_KEY_STATES = 1_000;
    // Write-order tracking for eviction (HB-725 addendum 1): a
    // per-collection map from full key to the sequence number of this
    // instance's most recent write of that key. Instance state only —
    // the KV contract carries no insertion order, and module-level
    // state is forbidden by the dual-package rule. Entries are pruned
    // to the live key set on every trim (see enforceCap), and the
    // outer map's only keys are the six collection prefixes, so the
    // tracking is bounded by the collections' own sizes.
    const writeOrderByCollection = new Map();
    // HB-725 addendum 2: per-collection snapshot of the keys present
    // at this instance's first trim of that collection. Membership
    // is what separates a pre-existing leftover (age 0, evicted
    // first) from a key a sibling instance saved afterwards (treated
    // as fresh). Pruned to the live key set on every trim, like the
    // write-order map, so it stays bounded by the collection's size.
    const baselineByCollection = new Map();
    let writeSequence = 0;
    const writeOrderFor = (innerPrefix) => {
        let order = writeOrderByCollection.get(innerPrefix);
        if (order === undefined) {
            order = new Map();
            writeOrderByCollection.set(innerPrefix, order);
        }
        return order;
    };
    // HB-725: eviction runs AFTER the save it belongs to, so it must
    // never turn that successful save into a failure, and it must
    // never evict the record that was just saved. The deterministic
    // key order below would otherwise happily pick the just-saved
    // key itself (a session whose address sorts first, the smallest
    // pre-key id), and a backend throw mid-eviction would reject a
    // save whose record is already durably stored. So: the
    // just-saved full key is excluded from the victim candidates of
    // this call, every eviction is surfaced through noteEvictions,
    // and any eviction failure is swallowed here — the collection
    // may stay over its cap until the next save retries the trim.
    const enforceCap = async (innerPrefix, cap, numericIds, kind, protectedFullKey) => {
        // HB-725 add. 3: victims already deleted when a later delete
        // fails must still be counted and notified; the catch below
        // reports this subset instead of dropping it silently.
        const deletedVictims = [];
        let evictionsNoted = false;
        try {
            // HB-725 addendum 1, second half: stamp the just-saved key
            // with this instance's write order BEFORE victims are
            // chosen. Serialization (serializeCollection) stops two
            // trims from working off overlapping snapshots, but on its
            // own it does not save the earlier record: the later save's
            // trim lists fresh state in which the earlier save's key
            // may sort FIRST, and key order alone would pick it as the
            // victim even though its save already resolved. Oldest-
            // written-first victim order (see the policy above) makes
            // a record this instance just wrote the LAST candidate,
            // behind every pre-existing and older-written key.
            const writeOrder = writeOrderFor(innerPrefix);
            writeSequence += 1;
            writeOrder.set(protectedFullKey, writeSequence);
            const keys = await listInner(innerPrefix);
            // Prune the write-order tracking to the keys that actually
            // exist, so it stays bounded by the collection's own size
            // (invariant A) no matter how many distinct keys a
            // long-lived instance writes over its lifetime.
            const present = new Set(keys);
            for (const tracked of writeOrder.keys()) {
                if (!present.has(tracked)) {
                    writeOrder.delete(tracked);
                }
            }
            // HB-725 addendum 2: the first trim of a collection fixes
            // its baseline — the keys that count as pre-existing.
            // Later trims only prune the baseline to the live set;
            // a key absent from BOTH maps arrived after the baseline
            // (a sibling instance's live write) and ages as fresh.
            let baseline = baselineByCollection.get(innerPrefix);
            if (baseline === undefined) {
                baseline = new Set(keys);
                baselineByCollection.set(innerPrefix, baseline);
            }
            else {
                for (const tracked of baseline) {
                    if (!present.has(tracked)) {
                        baseline.delete(tracked);
                    }
                }
            }
            if (keys.length <= cap) {
                // A save that fits breaks any eviction ping-pong chain
                // (HB-759): eviction notification suppression lifts.
                evictionNoticeSuppressed = false;
                return;
            }
            // HB-759 addendum 1: an over-cap save whose own key was
            // NOT in the last notified batch is not a hop of the
            // hook's rescue chain — a rescue writes back a key the
            // hook was just told about — so the suppression lifts
            // for this save and its evictions are delivered. The
            // chain itself stays suppressed: every rescue hop's
            // protected key IS in the batch that provoked it.
            if (evictionNoticeSuppressed && !lastNotifiedEvictedKeys.has(protectedFullKey)) {
                evictionNoticeSuppressed = false;
            }
            const prefixLength = key(innerPrefix).length;
            const sorted = [...keys].sort((a, b) => {
                if (numericIds) {
                    const aNum = Number(a.slice(prefixLength));
                    const bNum = Number(b.slice(prefixLength));
                    const aNumeric = Number.isSafeInteger(aNum) && /^\d+$/.test(a.slice(prefixLength));
                    const bNumeric = Number.isSafeInteger(bNum) && /^\d+$/.test(b.slice(prefixLength));
                    if (aNumeric && bNumeric) {
                        return aNum - bNum;
                    }
                    if (aNumeric !== bNumeric) {
                        return aNumeric ? -1 : 1;
                    }
                }
                return a < b ? -1 : a > b ? 1 : 0;
            });
            // Oldest-written first: Array.prototype.sort is stable,
            // so this reorders the deterministic key order above by
            // write age while keeping key order among keys of equal
            // age (in particular among baseline keys, age 0). A key
            // in neither map appeared after this instance's baseline
            // — a sibling instance's fresh write (HB-725 addendum
            // 2) — so it ages as the newest, behind every key this
            // instance wrote itself.
            const writeAge = (candidate) => writeOrder.get(candidate) ?? (baseline.has(candidate) ? 0 : writeSequence);
            sorted.sort((a, b) => writeAge(a) - writeAge(b));
            const excess = keys.length - cap;
            const victims = sorted.filter((candidate) => candidate !== protectedFullKey).slice(0, excess);
            // Delete every victim BEFORE any hook runs (HB-759): the
            // hook observes the collection already trimmed, and its own
            // writes cannot interleave with this loop's deletions.
            for (const victim of victims) {
                assertOpen();
                await storeMethods.delete(victim);
                deletedVictims.push(victim);
            }
            evictionsNoted = true;
            noteEvictions(kind, victims);
        }
        catch {
            // Eviction is bookkeeping after a successful save (HB-725):
            // its failure is reported through the missing trim, never
            // by rejecting the save whose record is already stored.
            // The victims that DID get deleted are still surfaced
            // (HB-725 add. 3) — a partial failure must not turn a
            // real eviction into a silent one.
            if (!evictionsNoted && deletedVictims.length > 0) {
                noteEvictions(kind, deletedVictims);
            }
        }
    };
    // HB-725 addendum 1: a save and its cap trim must be atomic with
    // respect to other saves of the SAME collection. The HB-725 fix
    // protected only the calling save's own key, so two concurrent
    // saves trimmed from overlapping snapshots: one call's trim could
    // delete the record another in-flight save had just written (and
    // that save still resolved successfully), and the overlapping
    // trims counted the same victim twice. Serializing set+trim per
    // collection makes each trim list exactly the state its
    // predecessors left behind, and the write-order victim selection
    // in enforceCap keeps that later trim from picking a
    // predecessor's just-written record as its victim. The stored
    // chain tail swallows a
    // failed save so it cannot poison later saves of the collection;
    // the caller still receives its own rejection through the
    // returned promise. The chain map is bounded by construction —
    // its only keys are the six collection prefixes, the
    // pairing-window slot (HB-732 addendum 1) and the four bare
    // slots (HB-1014 addendum 1).
    const collectionTails = sharedChains.tails;
    // HB-1014: clearAll bumps this generation before waiting the
    // chains out. A serialized task issued before the clear but
    // still queued behind a slow predecessor observes the newer
    // generation when its turn comes and is skipped, so a save
    // issued before a logout can never land after the clear that
    // reported the namespace empty. The generation lives on the
    // shared chains (addendum 3), so a sibling instance's queued
    // tasks observe this instance's clear too.
    const serializeCollection = (innerPrefix, task) => {
        const epoch = sharedChains.epoch;
        const previous = collectionTails.get(innerPrefix) ?? Promise.resolve();
        const result = previous.then(() => (epoch === sharedChains.epoch ? task() : undefined));
        collectionTails.set(innerPrefix, result.then(() => undefined, () => undefined));
        return result;
    };
    const credsStore = {
        async load() {
            const text = await get('creds');
            return text === undefined ? undefined : decodeCredentials(text);
        },
        async save(creds) {
            // HB-1014 addendum 1: the bare slots join a serialization
            // chain like the collections, so clearAll's epoch + tail
            // wait covers them — an in-flight creds save issued
            // before a clear used to land after it and resurrect the
            // logged-out credentials.
            const encoded = encodeCredentials(creds);
            await serializeCollection('creds', async () => {
                await set('creds', encoded);
            });
        },
        async clear() {
            await serializeCollection('creds', async () => {
                await del('creds');
            });
        },
        async loadPairingWindow() {
            const text = await get('pairing-window');
            if (text === undefined) {
                return undefined;
            }
            const record = parseJsonRecord(text, 'pairing window');
            const attempts = record['attempts'];
            const windowStartedAt = record['windowStartedAt'];
            if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0 || typeof windowStartedAt !== 'number' || !Number.isFinite(windowStartedAt) || windowStartedAt < 0) {
                fail('corrupt-record', 'a stored pairing window needs a non-negative integer attempts count and a finite windowStartedAt');
            }
            return { attempts: attempts, windowStartedAt: windowStartedAt };
        },
        async savePairingWindow(window) {
            // HB-1004 add. 9/22: snapshot attempts/windowStartedAt
            // once at the head, validate the locals, and store those
            // locals. Reading the caller's object again after the
            // monotonic-guard await (or through a changing getter)
            // stored a window that was never validated — a refunded
            // attempt budget, or a record loadPairingWindow refuses.
            const attempts = window && typeof window === 'object' ? window.attempts : undefined;
            const windowStartedAt = window && typeof window === 'object' ? window.windowStartedAt : undefined;
            if (typeof attempts !== 'number' ||
                !Number.isSafeInteger(attempts) ||
                attempts < 0 ||
                typeof windowStartedAt !== 'number' ||
                !Number.isFinite(windowStartedAt) ||
                windowStartedAt < 0 ||
                // HB-907 addendum 1: refuse a far-future start at the
                // boundary — accepted, it poisoned the monotonic guard
                // below and every later real save was dropped as stale.
                (0, creds_js_1.isFarFuturePairingWindowStart)(windowStartedAt)) {
                fail('invalid-pairing-window', 'a pairing attempt window needs a non-negative integer attempts count and a finite windowStartedAt that is not far in the future');
            }
            const snapshot = { attempts: attempts, windowStartedAt: windowStartedAt };
            // HB-732 addendum 1: the guard read and the write it
            // protects must be atomic against other pairing-window
            // writes. Unserialized, two fire-and-forget saves both
            // read the same stored window, both passed the monotonic
            // guard, and the stale attempts=1 write landing last
            // refunded the budget attempts=2 had already spent. The
            // save (and the clear below) join one serialization chain
            // for this slot, like the signal collections.
            await serializeCollection('pairing-window', async () => {
                // Monotonic guard (HB-732), the same discipline the pre-key
                // high-water mark below already follows: the client persists
                // the window fire-and-forget, so two writes issued in order
                // can LAND out of order on an async backend, and the stale
                // one would silently refund pairing attempts (or cancel a
                // reset) after a restart. A write is stale when its window
                // started earlier than the stored one, or — same window —
                // its attempt count is lower. The cleared state
                // (windowStartedAt 0, written by reset/validation) is never
                // stale: it carries no window to be older than.
                if (snapshot.windowStartedAt !== 0) {
                    const currentText = await get('pairing-window');
                    if (currentText !== undefined) {
                        let current;
                        try {
                            const record = parseJsonRecord(currentText, 'pairing window');
                            const currentAttempts = record['attempts'];
                            const startedAt = record['windowStartedAt'];
                            // HB-907 addendum 1: a stored far-future start is
                            // corrupt, not newer (the HB-860 pattern) — leaving
                            // `current` absent lets the real/clamped save land
                            // and overwrite it instead of being dropped as stale
                            // on every restart forever.
                            if (typeof currentAttempts === 'number' &&
                                Number.isSafeInteger(currentAttempts) &&
                                currentAttempts >= 0 &&
                                typeof startedAt === 'number' &&
                                Number.isFinite(startedAt) &&
                                startedAt >= 0 &&
                                !(0, creds_js_1.isFarFuturePairingWindowStart)(startedAt)) {
                                current = { attempts: currentAttempts, windowStartedAt: startedAt };
                            }
                        }
                        catch {
                            // A corrupt stored window is loadPairingWindow's
                            // error to report; a save must not be blocked by
                            // it — overwriting is the recovery.
                            current = undefined;
                        }
                        if (current !== undefined &&
                            current.windowStartedAt !== 0 &&
                            (snapshot.windowStartedAt < current.windowStartedAt || (snapshot.windowStartedAt === current.windowStartedAt && snapshot.attempts < current.attempts))) {
                            return;
                        }
                    }
                }
                await set('pairing-window', JSON.stringify(snapshot));
            });
        },
        async clearPairingWindow() {
            // HB-732 addendum 1: the clear joins the same chain, so
            // it cannot be overtaken by a save issued before it.
            await serializeCollection('pairing-window', async () => {
                await del('pairing-window');
            });
        }
    };
    const signalStore = {
        async loadIdentity() {
            const text = await get('identity');
            return text === undefined ? undefined : decodePair(text, 'identity');
        },
        async saveIdentity(identity) {
            // HB-1004 add. 39: read each key once; guarding one read
            // and encoding a later read stored a pair whose halves
            // never coexisted in the caller's object.
            const publicKey = identity && typeof identity === 'object' ? identity.publicKey : undefined;
            const privateKey = identity && typeof identity === 'object' ? identity.privateKey : undefined;
            if (!(publicKey instanceof Uint8Array) || !(privateKey instanceof Uint8Array)) {
                fail('invalid-record', 'an identity key pair needs byte-array public and private keys');
            }
            const encoded = encodePair({ publicKey: publicKey, privateKey: privateKey });
            await serializeCollection('identity', async () => {
                await set('identity', encoded);
            });
        },
        async loadRegistrationId() {
            const text = await get('registration-id');
            if (text === undefined) {
                return undefined;
            }
            const value = Number(text);
            if (!Number.isSafeInteger(value) || value < 0 || String(value) !== text) {
                fail('corrupt-record', 'a stored registration id is not a non-negative integer');
            }
            return value;
        },
        async saveRegistrationId(registrationId) {
            const encoded = String(reqId(registrationId, 'registration id', 0, 0x3fff));
            await serializeCollection('registration-id', async () => {
                await set('registration-id', encoded);
            });
        },
        async loadPreKey(keyId) {
            const id = reqId(keyId, 'pre-key id');
            const text = await get(`pre-key:${id}`);
            return text === undefined ? undefined : decodePreKey(text, id, false);
        },
        async savePreKey(record) {
            // HB-1004 add. 2/22: snapshot keyId/keyPair once and
            // encode synchronously at the head. Encoding inside the
            // serialized task read the caller's record after a queue
            // wait, so a mutation (or changing getter) stored a body
            // whose keyId did not match its store key.
            const keyId = reqId(record?.keyId, 'pre-key id', 1, 0x7fffffff);
            const keyPair = record.keyPair;
            const encoded = encodePreKey({ keyId, keyPair }, false);
            const inner = `pre-key:${keyId}`;
            await serializeCollection('pre-key:', async () => {
                await set(inner, encoded);
                await enforceCap('pre-key:', MAX_ADAPTER_PRE_KEYS, true, 'preKey', key(inner));
            });
        },
        async removePreKey(keyId) {
            // HB-913 add. 1: the removal joins the collection chain,
            // like the save — a bare del raced an in-flight save of
            // the same id and the save landing after it resurrected
            // the record the removal had already reported gone.
            const id = reqId(keyId, 'pre-key id');
            await serializeCollection('pre-key:', async () => {
                await del(`pre-key:${id}`);
            });
        },
        async preKeyIds() {
            const keys = await listInner('pre-key:');
            const ids = [];
            for (const fullKey of keys) {
                const suffix = fullKey.slice(key('pre-key:').length);
                // HB-1015: a digit suffix too large for a safe integer
                // (a foreign or corrupt key in the namespace) used to
                // surface as Infinity and poison the caller's id
                // arithmetic; skip it like any non-id suffix.
                const id = /^\d+$/.test(suffix) ? Number(suffix) : Number.NaN;
                if (Number.isSafeInteger(id)) {
                    ids.push(id);
                }
            }
            return ids.sort((a, b) => a - b);
        },
        async loadSignedPreKey(keyId) {
            if (keyId !== undefined) {
                const id = reqId(keyId, 'signed pre-key id');
                const text = await get(`signed-pre-key:${id}`);
                return text === undefined ? undefined : decodePreKey(text, id, true);
            }
            // Signed pre-key ids are minted monotonically, so the highest
            // stored id is the most recently saved one — the key/value
            // contract carries no insertion order to consult instead.
            const keys = await listInner('signed-pre-key:');
            let newest;
            for (const fullKey of keys) {
                const suffix = fullKey.slice(key('signed-pre-key:').length);
                // HB-1015: same safe-integer suffix discipline as
                // preKeyIds — an oversized digit suffix is not an id
                // this store minted and must not win "newest".
                const id = /^\d+$/.test(suffix) ? Number(suffix) : Number.NaN;
                if (Number.isSafeInteger(id) && (newest === undefined || id > newest)) {
                    newest = id;
                }
            }
            if (newest === undefined) {
                return undefined;
            }
            const text = await get(`signed-pre-key:${newest}`);
            return text === undefined ? undefined : decodePreKey(text, newest, true);
        },
        async saveSignedPreKey(record) {
            // HB-1004 add. 2/22: snapshot + encode at the head, like
            // savePreKey above.
            const keyId = reqId(record?.keyId, 'signed pre-key id', 1, 0x7fffffff);
            const keyPair = record.keyPair;
            const signature = record.signature;
            const encoded = encodePreKey({ keyId, keyPair, signature }, true);
            const inner = `signed-pre-key:${keyId}`;
            await serializeCollection('signed-pre-key:', async () => {
                await set(inner, encoded);
                await enforceCap('signed-pre-key:', MAX_ADAPTER_SIGNED_PRE_KEYS, true, 'signedPreKey', key(inner));
            });
        },
        // HB-864: enumerate the stored signed pre-key ids (same
        // suffix discipline as preKeyIds) so a reseed re-mints only
        // the ids that actually exist instead of probing the whole
        // id space up to the current one.
        async signedPreKeyIds() {
            const keys = await listInner('signed-pre-key:');
            const ids = [];
            for (const fullKey of keys) {
                const suffix = fullKey.slice(key('signed-pre-key:').length);
                // HB-1015: a digit suffix too large for a safe integer
                // (a foreign or corrupt key in the namespace) used to
                // surface as Infinity and poison the caller's id
                // arithmetic; skip it like any non-id suffix.
                const id = /^\d+$/.test(suffix) ? Number(suffix) : Number.NaN;
                if (Number.isSafeInteger(id)) {
                    ids.push(id);
                }
            }
            return ids.sort((a, b) => a - b);
        },
        async loadSession(address) {
            if (typeof address !== 'string' || address.length === 0) {
                fail('invalid-id', 'a session address must be a non-empty string');
            }
            return get(`session:${address}`);
        },
        async saveSession(address, serialized) {
            // HB-625 addenda 5/6: an EMPTY or whitespace-only
            // serialized string passes a bare typeof check and is
            // then stored verbatim over a working session, where it
            // only fails later as a misleading corrupt-session error
            // at encrypt time — reject it at the save boundary like
            // the non-string case.
            // HB-625 addendum 9: a whitespace-only address keys the
            // session under a name no real peer lookup can match.
            // Length caps bind before trim/regex scan caller strings
            // whole (HB-982 addendum 16 class).
            if (typeof address !== 'string' ||
                address.length > MAX_KEY_LENGTH ||
                address.trim().length === 0 ||
                KEY_FORBIDDEN_CHARS.test(address) ||
                typeof serialized !== 'string' ||
                serialized.length > MAX_VALUE_LENGTH ||
                serialized.trim().length === 0) {
                fail('invalid-record', 'a session save needs a non-empty address and a non-empty serialized string');
            }
            await serializeCollection('session:', async () => {
                await set(`session:${address}`, serialized);
                await enforceCap('session:', MAX_ADAPTER_SESSIONS, false, 'session', key(`session:${address}`));
            });
        },
        async removeSession(address) {
            // HB-913: the removal joins the collection chain, like
            // the save — a bare del raced an in-flight save and the
            // save landing after it resurrected the removed session.
            await serializeCollection('session:', async () => {
                await del(`session:${address}`);
            });
        },
        async loadPeerIdentity(identifier) {
            const text = await get(`peer-identity:${identifier}`);
            // HB-1015 addendum 4: a stored pin that is not a 33-byte
            // prefixed public key could never have been written by
            // savePeerIdentity — corrupt, not a trust record.
            return text === undefined ? undefined : decodeB64Exact(text, 'peer identity', 33, true);
        },
        async savePeerIdentity(identifier, identityKey) {
            // The zero-length check is HB-717: an empty key encodes to an
            // empty string the load path rejects as corrupt, so the pin
            // would poison every later trust check for that peer.
            // HB-625 addendum 9: whitespace-only identifiers too.
            if (typeof identifier !== 'string' || identifier.length > MAX_KEY_LENGTH || identifier.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(identifier) || !(identityKey instanceof Uint8Array) || (0, signal_store_js_1.intrinsicByteLength)(identityKey) !== 33 || identityKey[0] !== 0x05) {
                fail('invalid-record', 'a peer identity save needs a non-empty identifier and a 33-byte prefixed public key');
            }
            // HB-1004 add. 2: encode at the head; the caller's byte
            // array could be mutated while this save queued behind
            // a slow one, storing a pin that was never validated.
            const encoded = encodeB64(identityKey);
            await serializeCollection('peer-identity:', async () => {
                await set(`peer-identity:${identifier}`, encoded);
                await enforceCap('peer-identity:', MAX_ADAPTER_PEER_IDENTITIES, false, 'peerIdentity', key(`peer-identity:${identifier}`));
            });
        },
        async removePeerIdentity(identifier) {
            // HB-913: the removal joins the collection chain, like
            // the save — a bare del raced an in-flight pin save and
            // the save landing after it resurrected the removed pin.
            await serializeCollection('peer-identity:', async () => {
                await del(`peer-identity:${identifier}`);
            });
        },
        // HB-890: enumerate the stored session addresses and pinned
        // peer identifiers so a reseed to a different identity can
        // drop the state the old identity bound (the removals above
        // do the deleting; these only list).
        async sessionAddresses() {
            const keys = await listInner('session:');
            return keys.map((fullKey) => fullKey.slice(key('session:').length));
        },
        async peerIdentityIds() {
            const keys = await listInner('peer-identity:');
            return keys.map((fullKey) => fullKey.slice(key('peer-identity:').length));
        },
        async loadPreKeyHighWater() {
            const text = await get('pre-key-high-water');
            if (text === undefined) {
                return undefined;
            }
            const value = Number(text);
            if (!Number.isSafeInteger(value) || value < 0 || String(value) !== text) {
                fail('corrupt-record', 'a stored pre-key high-water mark is not a non-negative integer');
            }
            return value;
        },
        async savePreKeyHighWater(mark) {
            const value = reqId(mark, 'pre-key high-water mark', 0, 0x7fffffff);
            // HB-1014 addendum 1: the read-modify-write joins its
            // chain, so clearAll covers it and two concurrent saves
            // cannot interleave the monotonic guard.
            await serializeCollection('pre-key-high-water', async () => {
                const currentText = await get('pre-key-high-water');
                // HB-860: a stored mark that fails the load validation
                // (the same three checks loadPreKeyHighWater applies)
                // used to be read as NaN — or as an unreachable 1e21 —
                // so `value > current` was always false and the save
                // "succeeded" without writing: a corrupt mark locked
                // itself in permanently, and every later load failed.
                // Treat an unparseable stored mark as absent instead
                // (the pairing-window save overwrites a corrupt window
                // the same way), so the new mark is written and a later
                // load reads it back.
                const parsed = currentText === undefined ? undefined : Number(currentText);
                const current = parsed === undefined || !Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== currentText ? undefined : parsed;
                // Monotonic, matching the in-memory store: a stale writer
                // never moves the mark backwards.
                if (current === undefined || value > current) {
                    await set('pre-key-high-water', String(value));
                }
            });
        },
        async loadSenderKeyState(stateKey) {
            const text = await get(`sender-key:${stateKey}`);
            return text === undefined ? undefined : decodeSenderKeyState(text);
        },
        async saveSenderKeyState(stateKey, state) {
            // HB-625 addendum 9: whitespace-only state keys too.
            if (typeof stateKey !== 'string' || stateKey.length > MAX_KEY_LENGTH || stateKey.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(stateKey)) {
                fail('invalid-id', 'a sender-key state key must be a non-empty string without whitespace or control characters');
            }
            // HB-1004 add. 2: encode at the head, like savePreKey.
            const encoded = encodeSenderKeyState(state);
            await serializeCollection('sender-key:', async () => {
                await set(`sender-key:${stateKey}`, encoded);
                await enforceCap('sender-key:', MAX_ADAPTER_SENDER_KEY_STATES, false, 'senderKey', key(`sender-key:${stateKey}`));
            });
        },
        // HB-695 addendum 2 (adapter facet): the optional durable slot
        // for retired sender-key ids, persisted under the adapter's own
        // key discipline like every other slot — without it the
        // provider's retired-id protection on this backend was
        // in-memory only and a restart forgot every retired id. The
        // provider bounds the list per state key before saving; the
        // adapter validates and persists it verbatim.
        async loadRetiredSenderKeyIds(stateKey) {
            const text = await get(`retired-sender-key-ids:${stateKey}`);
            if (text === undefined) {
                return undefined;
            }
            let parsed;
            try {
                parsed = JSON.parse(text);
            }
            catch {
                fail('corrupt-record', 'a stored retired sender-key id list is not valid JSON');
            }
            if (!Array.isArray(parsed)) {
                fail('corrupt-record', 'a stored retired sender-key id list must be a JSON array of ids');
            }
            // HB-1015 addendum 4: the save-side 64-entry cap and u32
            // id range bind the stored list too — a 1.000-entry list
            // was re-parsed whole on every load.
            if (parsed.length > 64) {
                fail('corrupt-record', 'a stored retired sender-key id list holds more than 64 entries');
            }
            return parsed.map((id) => reqStoredId(id, 'retired sender-key id', 0, 0xffffffff));
        },
        async saveRetiredSenderKeyIds(stateKey, keyIds) {
            // HB-625 addendum 9: whitespace-only state keys too.
            if (typeof stateKey !== 'string' || stateKey.length > MAX_KEY_LENGTH || stateKey.trim().length === 0 || KEY_FORBIDDEN_CHARS.test(stateKey)) {
                fail('invalid-id', 'a retired sender-key state key must be a non-empty string without whitespace or control characters');
            }
            if (!Array.isArray(keyIds)) {
                fail('invalid-record', 'retired sender-key ids must be an array');
            }
            // HB-625 addendum 8: the per-state retired-id cap the
            // in-memory store enforces (64) applies here too.
            if (keyIds.length > 64) {
                fail('invalid-record', 'retired sender-key ids hold at most 64 entries');
            }
            const ids = keyIds.map((id) => reqId(id, 'retired sender-key id', 0, 0xffffffff));
            // HB-788: this save used to be a bare set — the sixth
            // signal collection grew without bound (1,001 state keys
            // persisted, zero evictions) while the in-memory store
            // caps the same collection at 1,000, and two concurrent
            // saves could interleave their trims. Serialize + cap it
            // like every other collection; evictions are reported
            // under the existing 'senderKey' kind, the collection's
            // family in both stores' eviction vocabularies.
            await serializeCollection('retired-sender-key-ids:', async () => {
                await set(`retired-sender-key-ids:${stateKey}`, JSON.stringify(ids));
                await enforceCap('retired-sender-key-ids:', MAX_ADAPTER_RETIRED_SENDER_KEY_STATES, false, 'senderKey', key(`retired-sender-key-ids:${stateKey}`));
            });
        }
    };
    return {
        credsStore,
        signalStore,
        store,
        namespace,
        evictionCounts() {
            return {
                preKey: evictionCountsByKind.get('preKey') ?? 0,
                signedPreKey: evictionCountsByKind.get('signedPreKey') ?? 0,
                session: evictionCountsByKind.get('session') ?? 0,
                peerIdentity: evictionCountsByKind.get('peerIdentity') ?? 0,
                senderKey: evictionCountsByKind.get('senderKey') ?? 0
            };
        },
        async clearAll() {
            assertOpen();
            // HB-1014: join the serialization chains instead of
            // racing them. Bumping the generation first makes every
            // still-queued collection task skip itself (see
            // serializeCollection); waiting the tails out then lets
            // the one in-flight task per collection land BEFORE the
            // delete sweep below, so nothing issued before this
            // clear can resurrect a record after it resolves — the
            // same discipline HB-913 gave single-record removals.
            sharedChains.epoch += 1;
            await Promise.all([...collectionTails.values()]);
            // HB-1014 addendum 2: a dispose landing while this
            // clear waited must stop the sweep — assertOpen was
            // only at the head, so the delete loop ran to
            // completion on a closed auth state.
            assertOpen();
            const listed = await storeMethods.list(prefix);
            assertOpen();
            if (!Array.isArray(listed)) {
                fail('corrupt-record', 'a backend key list must be an array of key strings');
            }
            // HB-1015 addendum 3: per-key isolation. One foreign
            // entry in this namespace (over the key cap, NUL-bearing,
            // non-string) used to throw out of the first delete and
            // leave the credentials undeleted — a logout that
            // silently kept the session. Every deletable key is
            // attempted; failures are collected and reported only
            // after the sweep, so the residue is named, never hidden,
            // and never blocks the rest.
            const seen = new Set();
            let firstFailure;
            let failureCount = 0;
            const noteFailure = (err) => {
                failureCount += 1;
                if (firstFailure === undefined)
                    firstFailure = err;
            };
            for (const entry of listed) {
                assertOpen();
                if (typeof entry !== 'string') {
                    noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list holds a non-string key'));
                    continue;
                }
                if (!entry.startsWith(prefix) || seen.has(entry))
                    continue;
                seen.add(entry);
                if (entry.length > MAX_KEY_LENGTH || KEY_FORBIDDEN_CHARS.test(entry)) {
                    noteFailure(new errors_js_1.KernelError('auth-state/corrupt-record', 'a backend key list holds a key outside the store key cap', {
                        length: entry.length
                    }));
                    continue;
                }
                try {
                    await storeMethods.delete(entry);
                }
                catch (err) {
                    noteFailure(err);
                }
            }
            if (failureCount > 0) {
                throw firstFailure;
            }
        },
        dispose() {
            closed = true;
            // HB-756: only a backend this factory created (ownsStore)
            // is disposed here. Disposing a host-supplied backend that
            // sibling namespaces share killed every sibling with
            // `auth-state/closed` when ONE namespace logged out.
            if (ownsStore) {
                storeMethods.dispose?.();
            }
        }
    };
};
/**
 * Build an auth state over a host-supplied backend. The backend
 * stays the host's property: `dispose()` on the returned auth state
 * closes the auth state only, never the backend (HB-756).
 */
const makeAuthStateFromStore = (store, options = {}) => buildAuthState(store, options, false);
exports.makeAuthStateFromStore = makeAuthStateFromStore;
// ---- single-file backend ---------------------------------------------------------
const FILE_FORMAT_VERSION = 1;
// HB-982 addendum 12: the single-file load is bounded like every
// other collection. A foreign or corrupt file with 100.000 entries
// was parsed whole and held in the cache without limit; the entry
// ceiling sits well above one namespace's summed collection caps
// (pre-keys + peer identities + sessions + sender states), and the
// text ceiling binds before JSON.parse materialises the document.
const MAX_FILE_ENTRIES = 50_000;
const MAX_FILE_TEXT_LENGTH = 128 * 1024 * 1024;
// HB-755 addendum 1: a write lock older than this is treated as the
// residue of a crashed holder and stolen. A single write holds the
// lock for milliseconds (one temp write + fsync + rename), so 30 s
// is far beyond any live hold; without stealing, one crashed writer
// would wedge every later writer on the file forever.
const FILE_LOCK_STALE_MS = 30_000;
const FILE_LOCK_RETRY_MS = 10;
// HB-755 add. 3: a lock whose mtime sits in the future beyond this
// tolerance is treated like a stale lock and stolen — the mtime can
// only come from a clock that disagrees with this machine (cross-
// machine filesystem, skewed clock), and a lock that can never age
// into the stale window would otherwise wedge every writer forever.
// The tolerance is far beyond filesystem timestamp granularity and
// ordinary NTP skew, so a live holder's lock (held for
// milliseconds) is never stolen on this path.
const FILE_LOCK_FUTURE_TOLERANCE_MS = 5_000;
// HB-755 add. 3: overall deadline for acquiring the file lock (see
// SingleFileKeyValueStoreOptions.fileLockTimeoutMs). The worst
// legitimate wait is a stale lock ageing into the steal window
// (30 s, or ~35 s for a lock stamped a few seconds in the future),
// so 60 s leaves margin while still bounding a wedged writer.
const FILE_LOCK_TIMEOUT_MS = 60_000;
// HB-2026-1112-14 add. 3: a temp file older than this whose writer
// process is dead is residue of a crashed write and is swept at cold
// load. A live write holds its temp for milliseconds, so 60 s is far
// beyond any live hold — and the pid check alone would already spare
// a live writer, so the age gate is a second, independent guard
// (add. 2's indiscriminate sweep deleted a live writer's temp and
// broke its rename).
const TEMP_STALE_MS = 60_000;
/** True when the process still exists — EPERM means it exists but this process may not signal it. */
const isPidAlive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error.code === 'EPERM';
    }
};
const sameStamp = (a, b) => a !== undefined && b !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
/** Whether two taken stamps describe different file states: a file present on one side and absent on the other, or two present files whose identity fields differ. */
const stampsDiffer = (a, b) => (a === null) !== (b === null) || (a !== null && b !== null && !sameStamp(a, b));
class SingleFileKeyValueStore {
    path;
    cache;
    loading;
    fileStamp;
    stampKnown = false;
    tail = Promise.resolve();
    writeCounter = 0;
    // HB-787: the temp-file name carries this per-instance random
    // component because the write counter alone is per-instance too —
    // two instances on one path in one process counted in lockstep
    // and so shared every temp name, and the loser's rename failed
    // with a raw ENOENT after the winner renamed the shared temp
    // away (its record never landed). Distinct temp names keep the
    // atomic tmp+rename design collision-free across instances.
    instanceId = (0, node_crypto_1.randomBytes)(6).toString('hex');
    closed = false;
    /** HB-755 add. 3: overall deadline for acquiring the file lock (see FILE_LOCK_TIMEOUT_MS). */
    fileLockTimeoutMs;
    constructor(path, options) {
        if (typeof path !== 'string' || path.length === 0) {
            throw new errors_js_1.ConfigError('invalid-auth-path', 'useSingleFileAuthState needs a non-empty file path');
        }
        this.path = path;
        const timeoutMs = options?.fileLockTimeoutMs;
        this.fileLockTimeoutMs =
            typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : FILE_LOCK_TIMEOUT_MS;
    }
    assertOpen() {
        if (this.closed) {
            fail('closed', 'this single-file auth store has been disposed');
        }
    }
    /**
     * Stat the backing file: a FileStamp when it exists, null when it
     * does not, undefined when stat itself failed — in which case the
     * caller keeps trusting the cache rather than failing the
     * operation on a stat error the read/write paths would not hit.
     */
    async statStamp() {
        try {
            const info = await (0, promises_1.stat)(this.path);
            return { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
        }
        catch (error) {
            return error.code === 'ENOENT' ? null : undefined;
        }
    }
    /** Record the backing file's current stamp; an unstat-able file disables freshness checks instead of failing loads. */
    async refreshStamp() {
        const stamp = await this.statStamp();
        if (stamp === undefined) {
            this.fileStamp = undefined;
            this.stampKnown = false;
            return;
        }
        this.fileStamp = stamp;
        this.stampKnown = true;
    }
    /**
     * HB-2026-1112-14 add. 3: sweep temp files orphaned by crashed
     * writes. A temp is removed ONLY when its writer pid is dead
     * AND its mtime is older than TEMP_STALE_MS — the AND rule can
     * never delete a live writer's temp (add. 2's indiscriminate
     * sweep broke a live writer's rename). Best-effort and never
     * throwing: a missing directory or a failed stat/unlink must not
     * fail the load that triggered the sweep.
     */
    async sweepStaleTemps() {
        const dir = (0, node_path_1.dirname)(this.path);
        const prefix = `${(0, node_path_1.basename)(this.path)}.tmp-`;
        let names;
        try {
            names = await (0, promises_1.readdir)(dir);
        }
        catch {
            return;
        }
        const now = Date.now();
        for (const name of names) {
            if (!name.startsWith(prefix)) {
                continue;
            }
            const pidText = name.slice(prefix.length).split('-', 1)[0] ?? '';
            if (!/^\d+$/.test(pidText)) {
                continue;
            }
            const pid = Number(pidText);
            if (!Number.isSafeInteger(pid) || pid <= 0 || isPidAlive(pid)) {
                continue;
            }
            let mtimeMs;
            try {
                mtimeMs = (await (0, promises_1.stat)((0, node_path_1.join)(dir, name))).mtimeMs;
            }
            catch {
                continue;
            }
            if (now - mtimeMs <= TEMP_STALE_MS) {
                continue;
            }
            await (0, promises_1.unlink)((0, node_path_1.join)(dir, name)).catch(() => undefined);
        }
    }
    async loadMap() {
        this.assertOpen();
        if (this.cache) {
            // Cross-instance coherence (HB-755): the cache is only as
            // fresh as the file it was loaded from. Two stores on one
            // path each cached the file at load time and rewrote the
            // WHOLE file from their stale snapshot, silently dropping
            // the other instance's records. Re-stat before trusting
            // the cache; a changed stamp (or a file that appeared /
            // vanished) invalidates it and the file is re-read.
            if (this.stampKnown) {
                const now = await this.statStamp();
                const changed = now !== undefined &&
                    ((now === null) !== (this.fileStamp === null) || (now !== null && this.fileStamp !== null && !sameStamp(now, this.fileStamp)));
                if (changed) {
                    this.cache = undefined;
                    this.loading = undefined;
                    this.fileStamp = undefined;
                    this.stampKnown = false;
                }
            }
            if (this.cache) {
                return this.cache;
            }
        }
        if (this.loading) {
            return this.loading;
        }
        const pending = (async () => {
            // HB-2026-1112-14 add. 3: clear out temp files orphaned
            // by crashed writes before reading — the sweep only
            // removes a temp whose writer pid is dead AND whose
            // mtime is older than TEMP_STALE_MS, so it can never
            // touch a live writer's temp.
            await this.sweepStaleTemps();
            // HB-755 addendum 2: the stamp recorded for the cache
            // must describe the bytes actually read. The old shape
            // read the file first and stat-ed it afterwards
            // (refreshStamp), so a sibling instance's rename landing
            // between the read and the stat — including during
            // JSON.parse — stamped the PRE-rename bytes with the
            // POST-rename stamp. Every later freshness check then
            // trusted the stale cache, and the addendum-1 write
            // guard, which compares that same stamp against the
            // current stat (both post-rename, so it passed), let a
            // following write clobber the sibling's keys for good.
            // So the load stats BEFORE and AFTER the read+parse and
            // re-reads while the two stamps differ: the loop only
            // repeats while another writer is actively renaming,
            // the same retry discipline persistWrite uses. A failed
            // stat on either side keeps the historical fallback
            // (refreshStamp after the read; an unstat-able file
            // disables freshness checks rather than failing loads).
            // HB-956: the retry is BOUNDED, like acquireFileLock's —
            // under a sibling writer that renames continuously, an
            // unbounded loop re-reads and re-parses the whole file
            // forever, burning CPU and inflating every get/list.
            // Each retry backs off briefly, and once the same
            // deadline the lock wait uses passes, the load fails
            // with a structured load-timeout instead of spinning.
            const loadStartedAt = Date.now();
            const retryLoad = async () => {
                if (Date.now() - loadStartedAt >= this.fileLockTimeoutMs) {
                    fail('load-timeout', `timed out after ${this.fileLockTimeoutMs}ms loading the auth-state file at ${this.path}: other writers kept replacing it during every read`, { path: this.path, timeoutMs: this.fileLockTimeoutMs });
                }
                await new Promise((resolve) => {
                    setTimeout(resolve, FILE_LOCK_RETRY_MS);
                });
            };
            for (;;) {
                const before = await this.statStamp();
                let text;
                try {
                    text = await (0, promises_1.readFile)(this.path, 'utf8');
                }
                catch (error) {
                    if (error.code === 'ENOENT') {
                        const afterMiss = await this.statStamp();
                        if (afterMiss === undefined) {
                            this.cache = new Map();
                            await this.refreshStamp();
                            return this.cache;
                        }
                        if (afterMiss !== null || (before !== undefined && before !== null)) {
                            // The file existed at one observation and
                            // was gone at the read (or reappeared after
                            // vanishing): the observations disagree, so
                            // read again under a stable one instead of
                            // stamping an empty cache over real content.
                            await retryLoad();
                            continue;
                        }
                        // Absent at both observations: the empty
                        // cache is current and is stamped as such.
                        this.cache = new Map();
                        this.fileStamp = null;
                        this.stampKnown = true;
                        return this.cache;
                    }
                    throw error;
                }
                if (text.length > MAX_FILE_TEXT_LENGTH) {
                    fail('corrupt-file', 'the single-file auth store exceeds the file size cap', {
                        path: this.path,
                        length: text.length
                    });
                }
                let parsed;
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    fail('corrupt-file', 'the single-file auth store is not valid JSON', { path: this.path });
                }
                if (!isRecord(parsed) || parsed['version'] !== FILE_FORMAT_VERSION || !isRecord(parsed['entries'])) {
                    fail('corrupt-file', 'the single-file auth store has an unexpected shape or version', { path: this.path });
                }
                const root = parsed;
                const entries = new Map();
                for (const [entryKey, entryValue] of Object.entries(root['entries'])) {
                    if (entries.size >= MAX_FILE_ENTRIES) {
                        fail('corrupt-file', 'the single-file auth store exceeds the entry cap', { path: this.path });
                    }
                    if (typeof entryValue !== 'string') {
                        fail('corrupt-file', 'the single-file auth store carries a non-string entry', { path: this.path, key: entryKey });
                    }
                    // HB-1008: enforce the same key/value caps the
                    // set path enforces. Accepting an oversized key
                    // or value from disk loaded a record this store
                    // could never write itself — list() returned a
                    // key get()/delete() then refused, wedging
                    // clearAll() before it reached the creds.
                    if (entryKey.length === 0 ||
                        entryKey.length > MAX_KEY_LENGTH ||
                        KEY_FORBIDDEN_CHARS.test(entryKey) ||
                        entryValue.length > MAX_VALUE_LENGTH) {
                        fail('corrupt-file', 'the single-file auth store carries an entry outside the key/value caps', {
                            path: this.path,
                            keyLength: entryKey.length,
                            valueLength: entryValue.length
                        });
                    }
                    entries.set(entryKey, entryValue);
                }
                const after = await this.statStamp();
                if (before !== undefined && after !== undefined && stampsDiffer(before, after)) {
                    await retryLoad();
                    continue;
                }
                this.cache = entries;
                if (after !== undefined) {
                    this.fileStamp = after;
                    this.stampKnown = true;
                }
                else {
                    await this.refreshStamp();
                }
                return entries;
            }
        })();
        this.loading = pending;
        // A rejected load must not wedge the store for its whole
        // lifetime (HB-730): the first read can fail for a transient,
        // non-content reason (the path is momentarily a directory,
        // EMFILE, EIO) and every later operation used to re-await the
        // SAME rejected promise without ever re-reading the file.
        // Clear the cached promise on rejection so the next operation
        // retries the read; the caller of THIS attempt still receives
        // the rejection through `pending`, and a file that STAYS
        // corrupt still fails every attempt with corrupt-file. This
        // branch only resets the cache and always resolves, so it is
        // not an orphan promise.
        pending.catch(() => {
            if (this.loading === pending) {
                this.loading = undefined;
            }
        });
        return pending;
    }
    /**
     * Serialized persist-then-commit (HB-626). Each queued write
     * snapshots the last COMMITTED map, applies its mutation to the
     * snapshot, persists that snapshot, and only then swaps it in as
     * the live cache. Mutating the live cache before the persist (the
     * old shape) left `get()` returning values that were never on
     * disk after a failed write; now a failed persist rejects the
     * caller and the cache keeps exactly the state the disk holds.
     * Building the snapshot inside the queued run (not at call time)
     * keeps concurrent writers from snapshotting the same base and
     * losing each other's changes.
     */
    /**
     * Cross-instance write lock (HB-755 addendum 1): the per-instance
     * `tail` chain serializes one instance's writes, but the
     * load-snapshot → write-temp → rename sequence must also be
     * atomic against OTHER instances on the same path — a stamp
     * re-check just before the rename cannot close the race, because
     * two writers in one process proceed in lockstep and can both sit
     * between the check and the rename, the later rename clobbering
     * the earlier one. So the whole persist runs under an advisory
     * lock file claimed atomically with O_EXCL create; the lock is
     * the file's existence, released by unlink in a finally on every
     * exit path. A lock older than FILE_LOCK_STALE_MS is stolen (see
     * the constant). The retry timer is owned by this awaited
     * operation and always fires before it settles.
     * HB-755 add. 3: the loop used to have no deadline — a lock
     * whose mtime sits in the future was never stolen (its age stays
     * negative forever), so a writer waited forever. A future mtime
     * beyond FILE_LOCK_FUTURE_TOLERANCE_MS is now stolen like a stale
     * one, and the wait is bounded by fileLockTimeoutMs: when the
     * deadline passes the write rejects with `auth-state/lock-timeout`
     * instead of hanging.
     */
    async acquireFileLock() {
        const lockPath = `${this.path}.lock`;
        const startedAt = Date.now();
        for (;;) {
            try {
                const handle = await (0, promises_1.open)(lockPath, 'wx', 0o600);
                await handle.close();
                return async () => {
                    await (0, promises_1.unlink)(lockPath).catch(() => undefined);
                };
            }
            catch (error) {
                if (error.code !== 'EEXIST') {
                    throw error;
                }
            }
            const info = await (0, promises_1.stat)(lockPath).catch(() => undefined);
            // HB-755 add. 3: steal a lock that is stale by age, or
            // stamped in the future beyond clock tolerance — either
            // way no live holder can be behind it.
            if (info !== undefined &&
                (Date.now() - info.mtimeMs > FILE_LOCK_STALE_MS || info.mtimeMs - Date.now() > FILE_LOCK_FUTURE_TOLERANCE_MS)) {
                await (0, promises_1.unlink)(lockPath).catch(() => undefined);
                continue;
            }
            // HB-755 add. 3: a lock that is neither stealable nor
            // released (stat failing, or a holder refreshing its
            // mtime forever) used to wedge the writer without end —
            // refuse with a structured error once the deadline passes.
            if (Date.now() - startedAt >= this.fileLockTimeoutMs) {
                fail('lock-timeout', `timed out after ${this.fileLockTimeoutMs}ms waiting for the auth-state file lock at ${lockPath}`, { lockPath, timeoutMs: this.fileLockTimeoutMs });
            }
            await new Promise((resolve) => {
                setTimeout(resolve, FILE_LOCK_RETRY_MS);
            });
        }
    }
    enqueueWrite(mutate) {
        const run = async () => {
            await (0, promises_1.mkdir)((0, node_path_1.dirname)(this.path), { recursive: true });
            const release = await this.acquireFileLock();
            try {
                await this.persistWrite(mutate);
            }
            finally {
                await release();
            }
        };
        const task = this.tail.then(run);
        // The chain tail swallows a failed write so one failure does not
        // poison later saves; the caller still receives the rejection
        // through `task`, which it awaits — no orphan promise.
        this.tail = task.catch(() => undefined);
        return task;
    }
    async persistWrite(mutate) {
        this.writeCounter += 1;
        const tempPath = `${this.path}.tmp-${process.pid}-${this.instanceId}-${this.writeCounter}`;
        let next = new Map();
        let tempWritten = false;
        // HB-755 addendum 1: the HB-755 stamp check in loadMap()
        // and the use of the snapshot it returns were not atomic —
        // a sibling instance could rename its own write in between
        // (this instance stats, sees the old stamp, trusts its
        // stale cache; the sibling renames; this instance then
        // renames a whole-file snapshot that lacks the sibling's
        // keys, and BOTH writes resolve while keys are lost). So
        // the stamp the snapshot was loaded under is re-checked
        // immediately before the rename: if the file changed since
        // the snapshot, the write reloads (loadMap's own stamp
        // check now invalidates the stale cache) and re-applies
        // the mutation on the fresh state instead of clobbering
        // it. The loop only repeats when another writer actually
        // landed a rename during this write, so it terminates as
        // soon as this write wins a quiet window. An unknown stamp
        // (stat failed at load) skips the check, matching
        // loadMap's keep-trusting-the-cache fallback.
        // HB-2026-1112-14 add. 3: the temp file is a full copy of
        // the auth state, key material included. A failure after
        // the temp was written used to leave it orphaned on disk —
        // the only unlink lived on the no-op early return. The temp
        // name is unique per write (pid + instanceId +
        // writeCounter), so a best-effort unlink on every exit path
        // can never touch another writer's temp; after a successful
        // rename the path is already gone and the unlink is a
        // swallowed ENOENT.
        // HB-956: the reload loop below is bounded by the same
        // deadline discipline as loadMap's — a writer whose snapshot
        // keeps being invalidated by external renames must fail with
        // a structured error instead of re-applying forever.
        const writeStartedAt = Date.now();
        try {
            for (;;) {
                const current = await this.loadMap();
                const loadedStamp = this.stampKnown ? this.fileStamp : undefined;
                const candidate = new Map(current);
                if (!mutate(candidate)) {
                    if (tempWritten) {
                        // An earlier pass of this write persisted a temp
                        // file the reload made unnecessary (the mutation
                        // is already reflected on disk); remove it
                        // best-effort rather than littering the directory.
                        await (0, promises_1.unlink)(tempPath).catch(() => undefined);
                    }
                    return;
                }
                next = candidate;
                const payload = JSON.stringify({ version: FILE_FORMAT_VERSION, entries: Object.fromEntries(next) });
                // The file holds private key material, so it is created
                // owner-only (HB-646 / SCAN-S2) instead of inheriting the
                // process umask, and the rename target is chmodded as well
                // so a file that pre-exists with looser permissions is
                // tightened on the first write. chmod is best-effort:
                // platforms without POSIX modes must not fail the save.
                //
                // Durability (HB-365 addendum, faset v3): tmp+rename is
                // atomic against a PROCESS crash but not against an OS
                // crash or power loss — without fsync the rename can land
                // while the payload never reached the disk, leaving a torn
                // or stale creds file. So the temp file's fd is synced
                // BEFORE the rename (a sync failure fails the write, and
                // persist-then-commit keeps the old cache), and the
                // containing directory is synced after it so the rename
                // itself is durable. The directory sync is best-effort:
                // platforms that cannot sync a directory handle must not
                // fail the save.
                const handle = await (0, promises_1.open)(tempPath, 'w', 0o600);
                try {
                    await handle.writeFile(payload, 'utf8');
                    await handle.sync();
                }
                finally {
                    await handle.close();
                }
                tempWritten = true;
                if (loadedStamp !== undefined) {
                    const now = await this.statStamp();
                    const changed = now !== undefined &&
                        ((now === null) !== (loadedStamp === null) || (now !== null && loadedStamp !== null && !sameStamp(now, loadedStamp)));
                    if (changed) {
                        if (Date.now() - writeStartedAt >= this.fileLockTimeoutMs) {
                            fail('load-timeout', `timed out after ${this.fileLockTimeoutMs}ms writing the auth-state file at ${this.path}: other writers kept replacing it during every write`, { path: this.path, timeoutMs: this.fileLockTimeoutMs });
                        }
                        continue;
                    }
                }
                await (0, promises_1.rename)(tempPath, this.path);
                break;
            }
        }
        finally {
            await (0, promises_1.unlink)(tempPath).catch(() => undefined);
        }
        try {
            await (0, promises_1.chmod)(this.path, 0o600);
        }
        catch {
            // Permission modes are not supported on every platform.
        }
        try {
            const dirHandle = await (0, promises_1.open)((0, node_path_1.dirname)(this.path), 'r');
            try {
                await dirHandle.sync();
            }
            finally {
                await dirHandle.close();
            }
        }
        catch {
            // Directory handles / directory fsync are not supported
            // on every platform; the file fsync above already ran.
        }
        this.cache = next;
        await this.refreshStamp();
    }
    async get(key) {
        checkKey(key);
        const map = await this.loadMap();
        return map.get(key);
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        this.assertOpen();
        await this.enqueueWrite((next) => {
            next.set(key, value);
            return true;
        });
    }
    async delete(key) {
        checkKey(key);
        this.assertOpen();
        await this.enqueueWrite((next) => next.delete(key));
    }
    async list(prefix) {
        const map = await this.loadMap();
        return [...map.keys()].filter((entry) => entry.startsWith(prefix));
    }
    dispose() {
        this.closed = true;
    }
}
exports.SingleFileKeyValueStore = SingleFileKeyValueStore;
const useSingleFileAuthState = (path, options = {}) => {
    // HB-808: options.fileLockTimeoutMs is dereferenced below, before
    // buildAuthState's own guard can run.
    checkOptionsShape(options);
    // HB-1004 add. 27: read fileLockTimeoutMs once; the ternary
    // read it twice, so a getter answering a short deadline then
    // NaN silently fell back to the 60 s default.
    const fileLockTimeoutMs = options.fileLockTimeoutMs;
    return buildAuthState(new SingleFileKeyValueStore(path, fileLockTimeoutMs === undefined ? undefined : { fileLockTimeoutMs }), options, true);
};
exports.useSingleFileAuthState = useSingleFileAuthState;
const TABLE_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const checkSqlClient = (client, factory) => {
    // HB-1004 add. 18: read execute/query once, validate the
    // locals, and return bound snapshots — re-reading them per
    // operation let a changing getter throw a raw TypeError past
    // this constructor guard.
    const execute = client && typeof client === 'object' ? client.execute : undefined;
    const query = client && typeof client === 'object' ? client.query : undefined;
    if (typeof execute !== 'function' || typeof query !== 'function') {
        throw new errors_js_1.ConfigError('invalid-sql-client', `${factory} needs a SqlAuthClient with execute/query methods`);
    }
    return { execute: execute.bind(client), query: query.bind(client) };
};
class SqlKeyValueStore {
    client;
    dialect;
    table;
    ready;
    constructor(client, dialect, table = 'auth_state') {
        const methods = checkSqlClient(client, 'SqlKeyValueStore');
        // HB-824: the shape test alone is not a type check —
        // RegExp.test coerces its argument, so null/true/['a'] all
        // "passed" as the identifiers "null"/"true"/"a" and were
        // interpolated into SQL. The dialect is validated with the
        // same strictness: an unknown one used to fall silently
        // into the sqlite placeholder/upsert branches.
        if (typeof table !== 'string' || !TABLE_SHAPE.test(table)) {
            throw new errors_js_1.ConfigError('invalid-table', 'auth-state table must be a plain SQL identifier of at most 64 characters', { table });
        }
        if (dialect !== 'sqlite' && dialect !== 'mysql' && dialect !== 'postgres') {
            throw new errors_js_1.ConfigError('invalid-dialect', 'auth-state dialect must be one of sqlite, mysql, postgres', { dialect });
        }
        this.client = methods;
        this.dialect = dialect;
        this.table = table;
    }
    placeholder(index) {
        return this.dialect === 'postgres' ? `$${index}` : '?';
    }
    ensureTable() {
        if (!this.ready) {
            const columns = this.dialect === 'mysql' ? '(k VARCHAR(512) PRIMARY KEY, v LONGTEXT NOT NULL)' : '(k TEXT PRIMARY KEY, v TEXT NOT NULL)';
            // HB-1015 addendum 1: a host execute() returning a
            // non-promise (undefined) used to throw a raw TypeError
            // on pending.catch and leave this.ready undefined.
            const pending = Promise.resolve(this.client.execute(`CREATE TABLE IF NOT EXISTS ${this.table} ${columns}`, []));
            this.ready = pending;
            // A rejected CREATE TABLE must not wedge the store for its
            // whole lifetime (HB-711): clear the cached promise on
            // rejection so the next operation retries the create. The
            // caller of THIS attempt still receives the rejection
            // through the returned promise; this branch only resets
            // the cache and always resolves, so it is not an orphan.
            pending.catch(() => {
                if (this.ready === pending) {
                    this.ready = undefined;
                }
            });
        }
        return this.ready;
    }
    async get(key) {
        checkKey(key);
        await this.ensureTable();
        const rows = await this.client.query(`SELECT k AS k, v AS v FROM ${this.table} WHERE k = ${this.placeholder(1)}`, [key]);
        // HB-1015: the host client's rows are untrusted — a null
        // row or a non-string v used to leak verbatim (or throw a
        // raw TypeError) instead of the structured corrupt-record
        // refusal every other decode path gives.
        if (!Array.isArray(rows)) {
            fail('corrupt-record', 'a SQL auth-state query must answer an array of rows');
        }
        const row = rows[0];
        if (row === undefined) {
            return undefined;
        }
        // HB-1015 addendum 2: the row's own k must be the key that
        // was asked for — a host client answering another key's
        // row handed that record's value to this reader.
        if (!isRecord(row) || row['k'] !== key) {
            fail('corrupt-record', 'a stored SQL row does not carry the requested key');
        }
        return checkBackendValue(row['v'], 'a stored SQL value');
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        await this.ensureTable();
        if (this.dialect === 'mysql') {
            await this.client.execute(`INSERT INTO ${this.table} (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [key, value]);
        }
        else {
            await this.client.execute(`INSERT INTO ${this.table} (k, v) VALUES (${this.placeholder(1)}, ${this.placeholder(2)}) ON CONFLICT(k) DO UPDATE SET v = EXCLUDED.v`, [key, value]);
        }
    }
    async delete(key) {
        checkKey(key);
        await this.ensureTable();
        await this.client.execute(`DELETE FROM ${this.table} WHERE k = ${this.placeholder(1)}`, [key]);
    }
    async list(prefix) {
        await this.ensureTable();
        // Auth-state cardinality is the signal store's own budget
        // (thousands, not millions), so a full key scan filtered here is
        // proportionate and keeps the SQL identical across dialects.
        const rows = await this.client.query(`SELECT k AS k, v AS v FROM ${this.table}`, []);
        // HB-1015: validate each row's shape (see get) — a null
        // row used to throw a raw TypeError out of the map.
        if (!Array.isArray(rows)) {
            fail('corrupt-record', 'a SQL auth-state query must answer an array of rows');
        }
        const keys = [];
        for (const row of rows) {
            const rowKey = isRecord(row) ? row['k'] : undefined;
            if (typeof rowKey !== 'string') {
                fail('corrupt-record', 'a SQL auth-state row must carry a string k');
            }
            keys.push(rowKey);
        }
        // HB-1015 addendum 3: cap-check the keys that are ours
        // (see listInner) — a foreign over-cap row must not refuse
        // the list, an own one is a corrupt record.
        return checkBackendKeys(keys.filter((entry) => entry.startsWith(prefix)), 'a SQL auth-state key list');
    }
}
exports.SqlKeyValueStore = SqlKeyValueStore;
const makeSqlAuthState = (client, dialect, options) => {
    // HB-808: options.table is dereferenced here, before
    // buildAuthState's own guard can run.
    checkOptionsShape(options);
    const table = options.table;
    return buildAuthState(new SqlKeyValueStore(client, dialect, table ?? 'auth_state'), options, true);
};
const useSqliteAuthState = (client, options = {}) => makeSqlAuthState(client, 'sqlite', options);
exports.useSqliteAuthState = useSqliteAuthState;
const useMysqlAuthState = (client, options = {}) => makeSqlAuthState(client, 'mysql', options);
exports.useMysqlAuthState = useMysqlAuthState;
const usePostgresAuthState = (client, options = {}) => makeSqlAuthState(client, 'postgres', options);
exports.usePostgresAuthState = usePostgresAuthState;
class MongoKeyValueStore {
    findOne;
    updateOne;
    deleteOne;
    find;
    constructor(collection) {
        // HB-1004 add. 39: read each method once, validate the
        // locals, and keep bound snapshots — re-reading per
        // operation let a changing getter throw a raw TypeError
        // past this constructor guard.
        const findOne = collection && typeof collection === 'object' ? collection.findOne : undefined;
        const updateOne = collection && typeof collection === 'object' ? collection.updateOne : undefined;
        const deleteOne = collection && typeof collection === 'object' ? collection.deleteOne : undefined;
        const find = collection && typeof collection === 'object' ? collection.find : undefined;
        if (typeof findOne !== 'function' || typeof updateOne !== 'function' || typeof deleteOne !== 'function' || typeof find !== 'function') {
            throw new errors_js_1.ConfigError('invalid-mongo-collection', 'useMongoAuthState needs a MongoAuthCollection with findOne/updateOne/deleteOne/find methods');
        }
        this.findOne = findOne.bind(collection);
        this.updateOne = updateOne.bind(collection);
        this.deleteOne = deleteOne.bind(collection);
        this.find = find.bind(collection);
    }
    async get(key) {
        checkKey(key);
        const doc = await this.findOne({ _id: key });
        if (doc === null || doc === undefined) {
            return undefined;
        }
        // HB-1015 addendum 2: the document's own _id must be the
        // key that was asked for (see the SQL backend).
        if (!isRecord(doc) || doc['_id'] !== key) {
            fail('corrupt-record', 'a stored document does not carry the requested key');
        }
        // HB-1015: a document whose value is not a string used to
        // leak verbatim typed as a stored string.
        return checkBackendValue(doc['value'], 'a stored document value');
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        await this.updateOne({ _id: key }, { $set: { value } }, { upsert: true });
    }
    async delete(key) {
        checkKey(key);
        await this.deleteOne({ _id: key });
    }
    async list(prefix) {
        // HB-1015 addendum 1: a null cursor (or one without
        // toArray) from the host collection used to throw a raw
        // TypeError instead of the structured corrupt-record.
        const cursor = this.find({});
        // HB-1004 addendum 62: pin toArray exactly once — validating
        // one read and calling a second let a flipping getter throw
        // a raw TypeError past this structured guard.
        const toArray = isRecord(cursor) ? cursor['toArray'] : undefined;
        if (typeof toArray !== 'function') {
            fail('corrupt-record', 'a document auth-state query must answer a cursor with toArray');
        }
        const docs = await toArray.call(cursor);
        // HB-1015: a null document (or non-string _id) used to
        // throw a raw TypeError out of the map.
        if (!Array.isArray(docs)) {
            fail('corrupt-record', 'a document auth-state query must answer an array of documents');
        }
        const keys = [];
        for (const doc of docs) {
            const docId = isRecord(doc) ? doc['_id'] : undefined;
            if (typeof docId !== 'string') {
                fail('corrupt-record', 'a document auth-state entry must carry a string _id');
            }
            keys.push(docId);
        }
        // HB-1015 addendum 3: cap-check the keys that are ours
        // (see the SQL backend).
        return checkBackendKeys(keys.filter((entry) => entry.startsWith(prefix)), 'a document auth-state key list');
    }
}
exports.MongoKeyValueStore = MongoKeyValueStore;
const useMongoAuthState = (collection, options = {}) => {
    return buildAuthState(new MongoKeyValueStore(collection), options, true);
};
exports.useMongoAuthState = useMongoAuthState;
const REDIS_PREFIX_SHAPE = /^[^\s*?[\]\\\u0000-\u001f\u007f]{1,64}$/;
class RedisKeyValueStore {
    getCommand;
    setCommand;
    delCommand;
    keysCommand;
    keyPrefix;
    constructor(client, keyPrefix = 'auth:') {
        // HB-1004 add. 39: read each method once, validate the
        // locals, and keep bound snapshots (see MongoKeyValueStore).
        const get = client && typeof client === 'object' ? client.get : undefined;
        const set = client && typeof client === 'object' ? client.set : undefined;
        const del = client && typeof client === 'object' ? client.del : undefined;
        const keys = client && typeof client === 'object' ? client.keys : undefined;
        if (typeof get !== 'function' || typeof set !== 'function' || typeof del !== 'function' || typeof keys !== 'function') {
            throw new errors_js_1.ConfigError('invalid-redis-client', 'useRedisAuthState needs a RedisAuthClient with get/set/del/keys methods');
        }
        if (typeof keyPrefix !== 'string' || !REDIS_PREFIX_SHAPE.test(keyPrefix)) {
            throw new errors_js_1.ConfigError('invalid-redis-prefix', 'redis keyPrefix must be 1-64 characters without whitespace or glob characters', { keyPrefix: String(keyPrefix) });
        }
        this.getCommand = get.bind(client);
        this.setCommand = set.bind(client);
        this.delCommand = del.bind(client);
        this.keysCommand = keys.bind(client);
        this.keyPrefix = keyPrefix;
    }
    async get(key) {
        checkKey(key);
        const value = await this.getCommand(`${this.keyPrefix}${key}`);
        if (value === null || value === undefined) {
            return undefined;
        }
        // HB-1015: a non-string answer used to leak verbatim typed
        // as a stored string.
        return checkBackendValue(value, 'a stored redis value');
    }
    async set(key, value) {
        checkKey(key);
        checkValue(value);
        await this.setCommand(`${this.keyPrefix}${key}`, value);
    }
    async delete(key) {
        checkKey(key);
        await this.delCommand(`${this.keyPrefix}${key}`);
    }
    async list(prefix) {
        // HB-995: the prefix is a literal key prefix (the
        // AuthKeyValueStore contract), not a glob pattern. Escape
        // glob metacharacters before handing it to KEYS, and filter
        // the answer to the literal prefix as well, so a prefix
        // carrying `*`/`?`/`[...]` can never list another namespace.
        const escaped = prefix.replace(/[*?[\]\\]/g, '\\$&');
        // HB-1015: a non-string key in the answer used to throw a
        // raw TypeError out of the startsWith filter below.
        // HB-1015 addendum 3: narrow to this namespace first, then
        // cap-check with the redis prefix counted in the allowance
        // — a foreign over-cap key must not refuse the list, an
        // own one is a corrupt record.
        const keys = snapshotBackendKeys(await this.keysCommand(`${this.keyPrefix}${escaped}*`), 'a redis key list');
        const own = keys.filter((entry) => entry.startsWith(this.keyPrefix) && entry.slice(this.keyPrefix.length).startsWith(prefix));
        return assertBackendKeyCaps(own, 'a redis key list', MAX_KEY_LENGTH + this.keyPrefix.length).map((entry) => entry.slice(this.keyPrefix.length));
    }
}
exports.RedisKeyValueStore = RedisKeyValueStore;
const useRedisAuthState = (client, options = {}) => {
    // HB-808: options.keyPrefix is dereferenced here, before
    // buildAuthState's own guard can run.
    checkOptionsShape(options);
    const keyPrefix = options.keyPrefix;
    return buildAuthState(new RedisKeyValueStore(client, keyPrefix ?? 'auth:'), options, true);
};
exports.useRedisAuthState = useRedisAuthState;
//# sourceMappingURL=auth-state.js.map