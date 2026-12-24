"use strict";
// Default in-memory SignalStore.
//
// Every collection is bounded (design invariant A): when a cap is hit
// the oldest entry is evicted. Key material is copied on the way in
// and out so callers can never mutate stored bytes by aliasing.
Object.defineProperty(exports, "__esModule", { value: true });
exports.InMemorySignalStore = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const stored_json_js_1 = require("../kernel/stored-json.js");
const thenable_js_1 = require("../kernel/thenable.js");
const signal_store_js_1 = require("./signal-store.js");
const MAX_PRE_KEYS = 10_000;
const MAX_SIGNED_PRE_KEYS = 1_000;
// Session-map budget: spec/resource-budget.md Bagian 4 sets 2.000
// entries per client session.
const MAX_SESSIONS = 2_000;
const MAX_PEER_IDENTITIES = 10_000;
const MAX_SENDER_KEY_STATES = 1_000;
// HB-795 addendum 93: retained message secrets, oldest evicted
// first — the retention the chat-clear purge enumerates.
const MAX_MESSAGE_SECRETS = 10_000;
// Per-entry caps mirroring the provider's load guards (HB-625
// addendum 7): a state the provider would refuse on every load must
// not be storable here in the first place.
const MAX_SKIPPED_MESSAGE_KEYS = 200;
const MAX_RETIRED_SENDER_KEY_IDS = 64;
// HB-627 addendum 9: prune tombstones retained per session address.
const MAX_PRUNE_TOMBSTONES_PER_ADDRESS = 64;
// HB-1044 addendum 1: per-group holder snapshot cap, mirroring
// the messaging layer's distribution-record member bound — a
// snapshot past it is a record the provider would refuse.
const MAX_GROUP_HOLDERS = 1_024;
// HB-1044 addendum 3: one holder-id domain in both stores. The
// provider refuses a holder past 256 characters and the adapter
// mirrored it, while this store's generic entry-key cap (1024)
// accepted holders the provider then refused on every load.
const MAX_GROUP_HOLDER_ID_LENGTH = 256;
// HB-625 addendum 11: per-entry size caps mirroring the auth-state
// adapter (key <= 1024 chars, value <= 8 MiB). The collections were
// count-capped, but one oversized entry could overwrite a healthy
// slot and be re-parsed whole on every load — a record this store
// accepted that the adapter would never have written. A genuine
// distribution envelope is ~200 bytes; 4096 leaves generous room.
const MAX_ENTRY_KEY_LENGTH = 1024;
const MAX_SESSION_VALUE_LENGTH = 8 * 1024 * 1024;
const MAX_DISTRIBUTION_MESSAGE_LENGTH = 4096;
const copy = (bytes) => new Uint8Array(bytes);
// HB-1004 addenda 229/230: shape probes and catch-block
// classifications must survive a revoked Proxy — `Array.isArray`
// and `instanceof` run the proxy's getPrototypeOf trap, which
// throws a raw TypeError once the proxy is revoked. A value that
// cannot answer its own shape is simply not that shape: false
// here lets every site's structured refusal speak instead of
// the raw throw, exactly like the provider's guarded predicates.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isSignalError = (error) => {
    try {
        return error instanceof errors_js_1.SignalError;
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
// fix2222 (HB-625 addendum 30): the same definitive-refusal
// predicate the provider judges store answers by —
// acknowledged === false, or a non-empty error field beside
// lawful material. It is mirrored here because the provider
// imports this store, not the other way round; the empty-error
// domain matches exactly. A throwing field getter proves
// nothing and is guarded. fix2270-fix2273 (HB-775 addendum
// 37 / HB-625 addenda 31-33): the errors spelling and
// callable carriers join the judgement, mirroring the
// provider, so a hook or nested arm declared failed is
// refused at this boundary too.
const hasDefinitiveRefusalFields = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        const error = record.error;
        const errors = record.errors;
        return (record.acknowledged === false ||
            (error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 220: typeof answers 'function' for a
// revoked callable, yet every call throws — a dead
// eviction hook must fail the construction verdict, not
// silently swallow every eviction notice.
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
// HB-1004 addenda 135/142: read one host-supplied record field,
// converting a throwing getter into the structured invalid-record
// refusal instead of letting the raw host throw escape the copy.
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isSignalError(error)) {
            throw error;
        }
        throw new errors_js_1.SignalError('invalid-record', 'a signal record could not be read (an accessor threw)');
    }
};
// HB-676 addendum 76: the local one-level settle this file used
// to carry (addendum 43) settled only what then() returned once,
// so a two-level thenable orphaned its level-2 rejection. The
// kernel settleThenable settles recursively; use it directly.
/**
 * Save-boundary shape guard (HB-625): every key-material field must
 * be a Uint8Array. Anything else — a missing field, a base64 string,
 * a plain array — is rejected with the structured
 * `signal/invalid-record` error instead of dereferencing into a raw
 * TypeError or silently re-encoding a string's UTF-8 bytes as if
 * they were key material. Strings are REJECTED, not base64-decoded:
 * the same decision the auth-state adapter's identity save makes.
 * (This store's only other structured throw is a ConfigError for a
 * bad constructor option, which does not fit a record failure.)
 *
 * A zero-length array is rejected the same way (HB-717 addendum 1):
 * the auth-state adapter already refuses 0-byte key material at its
 * save boundary, and this store must not diverge — a stored 0-byte
 * TOFU pin makes every trust check for that peer fail (the pin's
 * length never matches a real 32-byte key), and a stored 0-byte
 * pre-key loads back as a key that can never work. No key-material
 * field this guard covers is ever legitimately empty.
 */
const reqBytes = (value, what, exactLength, maxLength) => {
    if (!isByteArray(value)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be a byte array`, { what });
    }
    // fix2271 (HB-625 addendum 31) / fix2272 (addendum 32) /
    // fix2273 (addendum 33): lawful key bytes carrying a
    // definitive field are material declared failed, not a
    // record to store — judged here so every byte field of
    // every save (identity, pre-key, signed pre-key,
    // message secret, sender-key state) takes the verdict.
    if (hasDefinitiveRefusalFields(value)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} carries a definitive refusal`, { what });
    }
    // HB-1004 addendum 66: measure the view intrinsically — a
    // shadowed byteLength claimed an exact length the view does
    // not have, poisoning the slot it overwrote.
    const byteLength = (0, signal_store_js_1.intrinsicByteLength)(value);
    if (byteLength === 0) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must not be empty`, { what });
    }
    // HB-625 addendum 7: key material has exactly one legitimate
    // length per field (33-byte prefixed public keys, 32-byte
    // private/chain/message keys, 64-byte signatures). A 1-byte
    // record used to overwrite a healthy slot and only fail at
    // provider load, wedging the slot it replaced.
    if (exactLength !== undefined && byteLength !== exactLength) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be exactly ${exactLength} bytes`, { what });
    }
    // HB-625 addendum 11: the one variable-length byte field (the
    // distribution snapshot) carries a ceiling, not just a floor.
    if (maxLength !== undefined && byteLength > maxLength) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be at most ${maxLength} bytes`, { what });
    }
    return value;
};
/**
 * HB-625 addendum 11: a save-boundary map key — session address,
 * peer identifier, sender-key state key — is capped like an
 * adapter store key, on top of the non-empty / whitespace-only
 * refusals (addenda 2/9; whitespace-only is trim().length === 0).
 * An over-cap key overwrote a healthy slot under an address no
 * adapter-backed load could ever name.
 */
// HB-625 addendum 13 / HB-1018 addendum 26: whitespace or a C0/DEL
// control ANYWHERE in the key (padded, internal, embedded) keys a
// ghost slot no real peer lookup can ever name — refuse it like the
// whitespace-only shape, in both stores.
const ENTRY_KEY_FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const reqEntryKey = (value, what) => {
    // HB-982 addendum 16: the length cap binds before trim/regex
    // scan the whole caller string.
    if (typeof value !== 'string' ||
        value.length > MAX_ENTRY_KEY_LENGTH ||
        value.trim().length === 0 ||
        ENTRY_KEY_FORBIDDEN.test(value)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be a non-empty string of at most ${MAX_ENTRY_KEY_LENGTH} characters`);
    }
    return value;
};
/**
 * fix2074 (HB-625 addendum 24): the holders key takes the
 * provider's group-id domain (validateGroupId), not the generic
 * entry-key domain — a baseline saved under a ghost spelling
 * ('999@newsletter', '00123@g.us', '123:5@g.us', a 300-char id)
 * is a record the provider can never load, so departure
 * detection stays blind for that group. A bare host-chosen id
 * (no '@') stays opaque, exactly as at the provider.
 */
const reqGroupHoldersKey = (value) => {
    if (typeof value !== 'string' ||
        value.length > 256 ||
        value.trim().length === 0 ||
        ENTRY_KEY_FORBIDDEN.test(value) ||
        (value.includes('@') && !/^[1-9][0-9]{0,31}(?:-[1-9][0-9]{0,31})?@g\.us$/.test(value))) {
        throw new errors_js_1.SignalError('invalid-record', 'a group sender-key holders key must be a group id of at most 256 characters');
    }
    return value;
};
/**
 * Same guard for numeric ids (HB-625 addendum 1, extended by
 * addendum 2 to every id-bearing save): an id must be a non-negative
 * safe integer — the adapter's `reqId` domain. NaN, a fraction, or a
 * numeric string stored verbatim would only surface much later as a
 * misleading failure at load — or, for the pre-key high-water mark,
 * as a string-concatenated startId when the engine re-seeds and
 * mints (`ownPreKeyBundle` throws `signal/prekey-failed` for the
 * resulting keyId) — so the save boundary rejects it here. (The
 * engine's narrower 14-bit range is still enforced when the identity
 * is loaded for use.)
 */
// HB-625 addendum 10: the range is per field, mirroring the
// provider's load guards — a sender keyId past the u32 wire field,
// an iteration past MAX_KEY_ID, a pre-key id of 0, or a
// registrationId past the 14-bit domain used to be accepted here,
// overwrite a healthy slot, and then be refused on every provider
// load with no in-API recovery.
const reqId = (value, what, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        // HB-1004 addendum 85: echoing the rejected value must
        // not itself throw (a toString-throwing id escaped as
        // that raw throw instead of this structured refusal).
        // HB-982 addendum 177: the echo is also capped at 512
        // well-formed code units.
        let echoed;
        try {
            echoed = (0, safe_render_js_1.sliceWellFormed)(String(value), 512);
        }
        catch {
            echoed = `<${value === null ? 'null' : typeof value}>`;
        }
        throw new errors_js_1.SignalError('invalid-record', `${what} must be an integer in [${min}, ${max}], got ${echoed}`);
    }
    return value;
};
// HB-609 addendum 76: the save domain is [1, 0x3fff] — 0 names no
// installation. Loads still answer a legacy stored 0 so the
// provider bootstrap can heal it by re-mint.
const reqRegistrationId = (value) => reqId(value, 'a registration id', 1, 0x3fff);
/**
 * HB-625 addendum 10: a 33-byte public key without the 0x05 type
 * prefix is not a curve public key — the provider's load guard
 * (isPublicKey) refuses it every time, so the save boundary
 * refuses it first, like the exact-length rule above.
 */
const reqPublicKey = (value, what) => {
    const measured = reqBytes(value, what, 33);
    // HB-1004 addenda 263/271: judge an intrinsic copy. The
    // caller's subarray() could throw through a hostile
    // species (escaping raw) or lie — answering a genuine
    // u-coordinate for a small-order intrinsic key, which
    // poisoned the slot with a pin the load guard refuses.
    // The copy's bytes are the bytes the checks below read.
    const bytes = new Uint8Array(measured);
    if (bytes[0] !== 0x05) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must carry the 0x05 public-key prefix`, { what });
    }
    // HB-974 addendum 16: the all-zero point is not a curve
    // public key — the provider refuses it at load, so the
    // save boundary refuses it first instead of storing a
    // record no load can ever use.
    let allZero = true;
    for (let index = 1; index < 33; index += 1) {
        if (bytes[index] !== 0) {
            allZero = false;
            break;
        }
    }
    if (allZero) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must not be the all-zero curve point`, { what });
    }
    // HB-609 addendum 91: a non-canonical spelling (u >= p) is
    // the same point to the engine but a different byte string
    // to the pin and every compare — the provider refuses it
    // at load, so the save boundary refuses it first.
    if (!(0, signal_store_js_1.isCanonicalCurvePoint)(bytes.subarray(1, 33))) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be the canonical encoding of its curve point`, { what });
    }
    // HB-609 addendum 75: neither is any other small-order point.
    if ((0, signal_store_js_1.isLowOrderCurvePoint)(bytes.subarray(1, 33))) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must not be a small-order curve point`, { what });
    }
    return bytes;
};
// HB-729 addendum 34: the save-side closed key sets for
// identity/pre-key records — the copy rebuild below used
// to drop an unknown key silently while the save
// resolved, so the host believed the extra field landed.
const IDENTITY_SAVE_KEYS = new Set(['publicKey', 'privateKey']);
const KEY_PAIR_SAVE_KEYS = new Set(['publicKey', 'privateKey']);
const PRE_KEY_SAVE_KEYS = new Set(['keyId', 'keyPair']);
const SIGNED_PRE_KEY_SAVE_KEYS = new Set(['keyId', 'keyPair', 'signature']);
const copyPreKey = (record, signed = false) => {
    // HB-1004 addendum 15: every field is read exactly once into a
    // local. Re-reading `record.keyPair` for the guard, the public
    // key and the private key let a changing getter store a
    // mismatched pair (public from one pair, private from another).
    if (record && typeof record === 'object' && !isArrayValue(record)) {
        assertSaveRecordKeys(record, signed ? SIGNED_PRE_KEY_SAVE_KEYS : PRE_KEY_SAVE_KEYS, signed ? 'a signed pre-key record' : 'a pre-key record');
    }
    const keyId = hostRead(() => (record && typeof record === 'object' && !isArrayValue(record) ? record.keyId : undefined));
    const keyPair = hostRead(() => (record && typeof record === 'object' && !isArrayValue(record) ? record.keyPair : undefined));
    if (!keyPair || typeof keyPair !== 'object' || isArrayValue(keyPair)) {
        throw new errors_js_1.SignalError('invalid-record', 'a pre-key record needs a keyPair object');
    }
    assertSaveRecordKeys(keyPair, KEY_PAIR_SAVE_KEYS, 'a pre-key keyPair');
    const publicKey = hostRead(() => keyPair.publicKey);
    const privateKey = hostRead(() => keyPair.privateKey);
    const copied = {
        keyId: reqId(keyId, 'pre-key id', 1, 0x7fffffff),
        keyPair: {
            publicKey: copy(reqPublicKey(publicKey, 'pre-key public key')),
            privateKey: copy(reqBytes(privateKey, 'pre-key private key', 32))
        }
    };
    // HB-625 addendum 15: shape is not consistency — a mismatched
    // pair would poison the slot for every provider load.
    (0, signal_store_js_1.assertKeyPairConsistent)(copied.keyPair.publicKey, copied.keyPair.privateKey, (reason) => {
        throw new errors_js_1.SignalError('invalid-record', `a pre-key record is inconsistent: ${reason}`);
    }, 'pre-key');
    return copied;
};
const copySignedPreKey = (record) => {
    const signature = hostRead(() => (record && typeof record === 'object' && !isArrayValue(record) ? record.signature : undefined));
    return {
        ...copyPreKey(record, true),
        signature: copy(reqBytes(signature, 'signed pre-key signature', 64))
    };
};
// HB-729 addendum 29: the save-side closed key set — an
// unknown key on a record handed to a save was silently
// dropped by the copy rebuild while the save resolved.
const assertSaveRecordKeys = (record, allowed, what) => {
    for (const recordKey of hostRead(() => Object.keys(record))) {
        if (!allowed.has(recordKey)) {
            // HB-982 addendum 174: the refused key is host
            // text of unbounded length — cap its echo at
            // 512 well-formed code units so a 100.000-char
            // key cannot ride whole into the error message
            // and every log line that prints it.
            throw new errors_js_1.SignalError('invalid-record', `${what} carries an unknown key "${(0, safe_render_js_1.sliceWellFormed)(recordKey, 512)}"`);
        }
    }
};
const SENDER_KEY_STATE_SAVE_KEYS = new Set([
    'keyId',
    'iteration',
    'chainKey',
    'signingPublicKey',
    'skippedMessageKeys',
    'skippedEvictedThrough',
    'skippedEvictedRanges',
    'signingPrivateKey',
    'distributionMessage'
]);
const EVICTED_RANGE_SAVE_KEYS = new Set(['from', 'through']);
/** HB-627 addenda 19/20: validate and copy one evicted-ranges list at a save boundary. */
const copyEvictedRanges = (raw, what, maxThrough) => {
    // fix2273 (HB-625 addendum 33): a lawful ranges array
    // carrying a definitive field is a list declared
    // failed, not an eviction record to store.
    // fix2387/fix2388 (HB-625 addenda 42/43): the array is
    // refused by its definitive name, and each entry is
    // judged below — an entry's definitive field previously
    // refused only as an unknown key when enumerable, and
    // saved cleanly when it was not.
    if (!isArrayValue(raw)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be an array of evicted ranges`);
    }
    if (hasDefinitiveRefusalFields(raw)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} carry a definitive refusal`);
    }
    const copied = [];
    let previousThrough = -1;
    try {
        for (const entry of raw) {
            if (copied.length >= signal_store_js_1.MAX_EVICTED_RANGES) {
                throw new errors_js_1.SignalError('invalid-record', `${what} exceed the written range cap`);
            }
            if (!entry || typeof entry !== 'object' || isArrayValue(entry)) {
                throw new errors_js_1.SignalError('invalid-record', `${what} entries must be objects`);
            }
            if (hasDefinitiveRefusalFields(entry)) {
                throw new errors_js_1.SignalError('invalid-record', `${what} entry carries a definitive refusal`);
            }
            assertSaveRecordKeys(entry, EVICTED_RANGE_SAVE_KEYS, `${what} entry`);
            const from = reqId(hostRead(() => entry.from), `${what} range start`, 0, maxThrough);
            const through = reqId(hostRead(() => entry.through), `${what} range end`, 0, maxThrough);
            if (from > through || from <= previousThrough) {
                throw new errors_js_1.SignalError('invalid-record', `${what} are not sorted evicted ranges`);
            }
            previousThrough = through;
            copied.push({ from, through });
        }
    }
    catch (error) {
        if (isSignalError(error))
            throw error;
        throw new errors_js_1.SignalError('invalid-record', `${what} could not be read (an accessor threw)`);
    }
    return copied;
};
const SKIPPED_ENTRY_SAVE_KEYS = new Set(['iteration', 'messageKey']);
const HOLDERS_SAVE_KEYS = new Set(['keyId', 'holders', 'previousHolders', 'holderAccounts']);
const TOMBSTONE_SAVE_KEYS = new Set(['chainId', 'evictedThrough', 'wholeChain', 'evictedRanges']);
const copySenderKeyState = (state) => {
    if (!state || typeof state !== 'object' || isArrayValue(state)) {
        throw new errors_js_1.SignalError('invalid-record', 'a sender-key state must be an object');
    }
    assertSaveRecordKeys(state, SENDER_KEY_STATE_SAVE_KEYS, 'a sender-key state');
    // HB-1004 addenda 19/39: every field is read exactly once into
    // a local and validated from that local. Checking
    // `state.skippedMessageKeys` with Array.isArray and then
    // re-reading it for the map let a changing getter throw a raw
    // TypeError; checking `signingPrivateKey !== undefined` and
    // then re-reading it stored bytes that were never the ones
    // checked (the same for distributionMessage).
    const keyId = hostRead(() => state.keyId);
    const iteration = hostRead(() => state.iteration);
    const chainKey = hostRead(() => state.chainKey);
    const signingPublicKey = hostRead(() => state.signingPublicKey);
    const signingPrivateKey = hostRead(() => state.signingPrivateKey);
    const distributionMessage = hostRead(() => state.distributionMessage);
    const skippedEvictedThrough = hostRead(() => state.skippedEvictedThrough);
    const skippedEvictedRangesRaw = hostRead(() => state.skippedEvictedRanges);
    const skippedRaw = hostRead(() => state.skippedMessageKeys);
    // fix2273 (HB-625 addendum 33): a lawful skipped list
    // carrying a definitive field is a list declared
    // failed, not retained message keys to store.
    if (!isArrayValue(skippedRaw) || hasDefinitiveRefusalFields(skippedRaw)) {
        throw new errors_js_1.SignalError('invalid-record', 'a sender-key state needs a skippedMessageKeys array');
    }
    // HB-982 addendum 12: the cap binds BEFORE the snapshot spread
    // materialises the whole caller array — a 20.000-entry list was
    // read element by element only to be refused whole.
    if (hostRead(() => skippedRaw.length) > MAX_SKIPPED_MESSAGE_KEYS) {
        throw new errors_js_1.SignalError('invalid-record', `a sender-key state holds at most ${MAX_SKIPPED_MESSAGE_KEYS} skipped message keys`);
    }
    // HB-1004 addendum 76: the length claim is not the bound — a
    // Proxy answering length 1 with a 5.000-entry iterator passed
    // it and stored a state no load accepts. Pull at most cap+1
    // entries; the snapshot below describes the same bounded list
    // the cap measured.
    const skippedEntries = [];
    try {
        for (const entry of skippedRaw) {
            skippedEntries.push(entry);
            if (skippedEntries.length > MAX_SKIPPED_MESSAGE_KEYS) {
                throw new errors_js_1.SignalError('invalid-record', `a sender-key state holds at most ${MAX_SKIPPED_MESSAGE_KEYS} skipped message keys`);
            }
        }
    }
    catch (error) {
        if (isSignalError(error)) {
            throw error;
        }
        throw new errors_js_1.SignalError('invalid-record', 'a sender-key state skippedMessageKeys list could not be read (an accessor threw)');
    }
    const out = {
        keyId: reqId(keyId, 'sender-key id', 0, 0xffffffff),
        iteration: reqId(iteration, 'sender-key iteration', 0, 0x7fffffff),
        chainKey: copy(reqBytes(chainKey, 'sender-key chain key', 32)),
        signingPublicKey: copy(reqPublicKey(signingPublicKey, 'sender-key signing public key')),
        skippedMessageKeys: (() => {
            // HB-625 addendum 10: duplicate skipped iterations are
            // a replay hole the provider refuses at load (HB-936
            // addendum 1) — refuse them at save instead of
            // persisting a state no load will accept.
            const seen = new Set();
            return skippedEntries.map((entry) => {
                if (!entry || typeof entry !== 'object' || isArrayValue(entry)) {
                    throw new errors_js_1.SignalError('invalid-record', 'a skipped message key entry must be an object');
                }
                assertSaveRecordKeys(entry, SKIPPED_ENTRY_SAVE_KEYS, 'a skipped message key entry');
                const entryIteration = hostRead(() => entry.iteration);
                const entryMessageKey = hostRead(() => entry.messageKey);
                const validIteration = reqId(entryIteration, 'skipped message-key iteration', 0, 0x7fffffff);
                if (seen.has(validIteration)) {
                    throw new errors_js_1.SignalError('invalid-record', 'skippedMessageKeys holds two entries for one iteration');
                }
                seen.add(validIteration);
                return {
                    iteration: validIteration,
                    messageKey: copy(reqBytes(entryMessageKey, 'skipped message key', 32))
                };
            });
        })()
    };
    if (skippedEvictedThrough !== undefined) {
        out.skippedEvictedThrough = reqId(skippedEvictedThrough, 'sender-key skipped eviction watermark', 0, 0x7fffffff);
    }
    if (skippedEvictedRangesRaw !== undefined) {
        out.skippedEvictedRanges = copyEvictedRanges(skippedEvictedRangesRaw, 'sender-key skipped eviction ranges', 0x7fffffff);
    }
    if (signingPrivateKey !== undefined) {
        out.signingPrivateKey = copy(reqBytes(signingPrivateKey, 'sender-key signing private key', 32));
    }
    if (distributionMessage !== undefined) {
        out.distributionMessage = copy(reqBytes(distributionMessage, 'sender-key distribution message', undefined, MAX_DISTRIBUTION_MESSAGE_LENGTH));
    }
    // HB-625 addendum 12: shape is not consistency — refuse a state
    // the provider would refuse on every load, before it can
    // overwrite a healthy slot.
    (0, signal_store_js_1.assertSenderKeyStateConsistent)(out, (reason) => {
        throw new errors_js_1.SignalError('invalid-record', `a sender-key state is inconsistent: ${reason}`);
    });
    return out;
};
/**
 * Sets a map entry, evicting oldest entries while the cap is
 * exceeded, and returns the evicted keys. Victims are collected
 * first and the hook is notified only AFTER the eviction loop
 * completes (HB-759 site 2, mirroring BoundedMap and the
 * auth-state adapter): calling the hook from inside the loop let
 * a hook that writes an evicted entry back re-enter the loop
 * mid-flight and cascade through thousands of recursive
 * evictions, losing the entry that was just inserted.
 */
const setBounded = (map, cap, key, value) => {
    map.delete(key);
    map.set(key, value);
    const evicted = [];
    while (map.size > cap) {
        const oldest = map.keys().next();
        if (oldest.done)
            break;
        const evictedKey = oldest.value;
        const evictedValue = map.get(evictedKey);
        map.delete(evictedKey);
        evicted.push({ key: evictedKey, value: evictedValue });
    }
    return evicted;
};
/**
 * HB-695 addendum 10: sender-key slot eviction protects the
 * CURRENT chain. Slot keys are the provider's naming —
 * `own:`/`peer:` hold the live chain, `peer-previous:` the
 * retained fallback — and plain insertion-order eviction
 * dropped a quiet group's CURRENT slot while its fallback
 * survived, leaving the live chain gone. Previous slots
 * evict first (oldest first); a CURRENT slot is a victim
 * only when no previous slot remains. The just-inserted
 * entry is never its own save's victim. Keys outside the
 * provider's naming count as CURRENT-class.
 */
const setBoundedSenderKeyStates = (map, cap, key, value) => {
    map.delete(key);
    map.set(key, value);
    const evicted = [];
    while (map.size > cap) {
        let victim;
        for (const candidate of map.keys()) {
            if (candidate !== key && candidate.startsWith('peer-previous:')) {
                victim = candidate;
                break;
            }
        }
        if (victim === undefined) {
            for (const candidate of map.keys()) {
                if (candidate !== key) {
                    victim = candidate;
                    break;
                }
            }
        }
        if (victim === undefined)
            break;
        const evictedValue = map.get(victim);
        map.delete(victim);
        evicted.push({ key: victim, value: evictedValue });
    }
    return evicted;
};
/**
 * HB-1046 addendum 5: the numeric collections (pre-keys,
 * signed pre-keys) evict by ascending id, not insertion
 * order. Ids are minted monotonically, so the smallest id is
 * the oldest generation — and the highest id is the current
 * signed pre-key loadSignedPreKey answers. Insertion-order
 * eviction let a bulk save that wrote the current key before
 * lower ids (a restore/import) evict that current key first
 * while the auth-state adapter's post-restart trim kept it:
 * one contract, two policies. The just-inserted entry is
 * never its own save's victim (the adapter's protected-key
 * rule), so re-saving the smallest id at the cap evicts the
 * next-smallest instead of the record just written.
 */
const setBoundedById = (map, cap, key, value) => {
    map.delete(key);
    map.set(key, value);
    const evicted = [];
    while (map.size > cap) {
        let smallest;
        for (const candidate of map.keys()) {
            if (candidate !== key && (smallest === undefined || candidate < smallest)) {
                smallest = candidate;
            }
        }
        if (smallest === undefined)
            break;
        const evictedValue = map.get(smallest);
        map.delete(smallest);
        evicted.push({ key: smallest, value: evictedValue });
    }
    return evicted;
};
/**
 * HB-759 addendum 4: a content fingerprint of one stored
 * value, for the rescue-hop judgement in noteEvictions. The
 * hook receives kind+key only, never the evicted value, so a
 * rescue re-save arrives as a fresh object carrying the same
 * content — identity must be judged by content, not by
 * Object.is (which is all BoundedMap needs, since its hook
 * receives the value). The digest is stored, never the value:
 * an evicted session blob or key pair must not be retained
 * past its eviction. Values here are this store's own
 * validated copies, so the walk reads plain fields only.
 */
// HB-759 addendum 5: every node carries a type tag AND a
// length frame. The unframed form was type-blind (boolean,
// null and undefined all serialized as 'u:', so records
// differing only in a boolean shared a fingerprint and a
// fresh reuse was misjudged a rescue hop, losing its
// eviction notice) and boundary-blind (a string holding the
// separator text — a holder id with a comma — serialized
// identically to the split form, with the same lost notice).
// Length-framed fields make the serialization injective over
// the value shapes this store fingerprints.
const serializeForFingerprint = (value) => {
    if (value instanceof Uint8Array) {
        const bytes = new Uint8Array(value);
        return `b:${bytes.length}:${Buffer.from(bytes).toString('base64')}`;
    }
    if (typeof value === 'string') {
        return `s:${value.length}:${value}`;
    }
    if (typeof value === 'number') {
        return `n:${value}`;
    }
    if (typeof value === 'boolean') {
        return `t:${value}`;
    }
    if (value === null) {
        return 'z:';
    }
    if (Array.isArray(value)) {
        return `a:${value.length}:[${value.map((entry) => serializeForFingerprint(entry)).join(',')}]`;
    }
    if (value !== null && typeof value === 'object') {
        const record = value;
        const fields = Object.keys(record)
            .sort()
            .map((field) => `${field.length}:${field}=${serializeForFingerprint(record[field])}`);
        return `o:${fields.length}:{${fields.join(',')}}`;
    }
    return 'u:';
};
const valueFingerprint = (value) => (0, node_crypto_1.createHash)('sha256').update(serializeForFingerprint(value)).digest('hex');
class InMemorySignalStore {
    onEvict;
    evictionCountsByKind = new Map();
    identity;
    registration;
    preKeyHighWater;
    preKeys = new Map();
    signedPreKeys = new Map();
    sessions = new Map();
    peerIdentities = new Map();
    senderKeyStates = new Map();
    retiredSenderKeyIds = new Map();
    groupSenderKeyHolders = new Map();
    sessionPruneTombstones = new Map();
    messageSecrets = new Map();
    // HB-625 addendum 21: fingerprint of the identity each signed
    // pre-key verified against at save, mirroring the adapter's
    // stamp. A load under a different identity returns the
    // superseded record for the provider's re-mint sweep; a load
    // under the stamped identity — or with no stamp, like a
    // record saved before any identity existed — must verify or
    // be refused. Bounded by the signed-pre-key collection: a
    // stamp is pruned with its record.
    signedPreKeyIdentityStamps = new Map();
    constructor(options = {}) {
        // HB-774: the default parameter only covers `undefined`; a
        // null (or otherwise non-object) options value would deref
        // into a raw TypeError below, before the onEvict guard runs.
        // HB-1004 addendum 214: an options value that cannot
        // answer its own shape (a revoked Proxy) is an
        // invalid-options verdict here, not a hook verdict from
        // the read below.
        let optionsIsArray;
        try {
            optionsIsArray = Array.isArray(options);
        }
        catch {
            optionsIsArray = undefined;
        }
        if (options === null || typeof options !== 'object' || optionsIsArray !== false) {
            throw new errors_js_1.ConfigError('invalid-options', 'InMemorySignalStore options must be an object', {
                received: options === null ? 'null' : typeof options
            });
        }
        // HB-729 addendum 19: an unknown option key is a
        // typo that silently dropped what it named — an
        // `onEvic` hook never fired while the host
        // believed evictions were surfaced.
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-options', 'InMemorySignalStore options could not be read');
        }
        for (const optionKey of optionKeys) {
            if (optionKey !== 'onEvict') {
                // HB-982 addendum 174: cap the refused
                // key's echo in message and context alike.
                throw new errors_js_1.ConfigError('invalid-options', `InMemorySignalStore options carry an unknown key "${(0, safe_render_js_1.sliceWellFormed)(optionKey, 512)}"`, {
                    key: (0, safe_render_js_1.sliceWellFormed)(optionKey, 512)
                });
            }
        }
        // HB-1004 addendum 15: read the hook exactly once — the
        // guard and the assignment must describe the same value, or
        // a changing getter silently drops the eviction hook.
        // HB-1004 addendum 128: a throwing onEvict getter is the
        // invalid-eviction-hook verdict, never a raw escape.
        let onEvict;
        try {
            onEvict = options.onEvict;
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'InMemorySignalStore onEvict could not be read');
        }
        if (onEvict !== undefined && (typeof onEvict !== 'function' || !isLiveCallable(onEvict))) {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'InMemorySignalStore onEvict must be a function', {
                received: typeof onEvict
            });
        }
        // fix2270 (HB-775 addendum 37): a lawful hook carrying
        // a definitive field is a hook the host declared
        // failed, not one to bind.
        if (onEvict !== undefined && hasDefinitiveRefusalFields(onEvict)) {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'InMemorySignalStore onEvict carries a definitive refusal');
        }
        // HB-775 addendum 17 (fix1817): bind the hook to the
        // options object it was read from — a method hook
        // keeping its counter on `this` wrote to the store.
        // fix1956 (HB-775 addendum 31): a hook whose bind throws
        // (a throwing bind getter / shadowed bind) earns the same
        // structured verdict as the BoundedMap and auth-state
        // copies, never the host's raw Error.
        try {
            this.onEvict =
                onEvict === undefined
                    ? undefined
                    : onEvict.bind(options);
        }
        catch {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'InMemorySignalStore onEvict could not be bound to its options');
        }
    }
    /**
     * Capacity evictions so far, per collection kind. A read-only
     * snapshot for hosts that poll instead of registering a hook.
     */
    evictionCounts() {
        return {
            preKey: this.evictionCountsByKind.get('preKey') ?? 0,
            signedPreKey: this.evictionCountsByKind.get('signedPreKey') ?? 0,
            session: this.evictionCountsByKind.get('session') ?? 0,
            peerIdentity: this.evictionCountsByKind.get('peerIdentity') ?? 0,
            senderKey: this.evictionCountsByKind.get('senderKey') ?? 0,
            messageSecret: this.evictionCountsByKind.get('messageSecret') ?? 0
        };
    }
    notifyingEvictions = false;
    // HB-759 addendum 2: sticky suppression, the BoundedMap /
    // auth-state adapter pattern. The during-delivery flag alone
    // cannot stop a hook that defers its rescue write (microtask /
    // async): the write lands after delivery returns and the flag
    // has cleared, so each rescue eviction was notified again and
    // the ping-pong ran without bound. Suppression therefore holds
    // after a delivered batch until a later save fits within its
    // cap, or a save whose key was not in the last delivered batch
    // (not a rescue hop) arrives.
    evictionNoticeSuppressed = false;
    // HB-759 addendum 4: the last delivered batch by key AND
    // value fingerprint (see valueFingerprint). Key membership
    // alone judged a freed key reused with a fresh value as a
    // rescue hop and suppressed its victim's notice whole.
    lastNotifiedEvictedValues = new Map();
    isRescueHop(kind, insertedKey, insertedValue) {
        const batchKey = `${kind}:${String(insertedKey)}`;
        return this.lastNotifiedEvictedValues.has(batchKey) && this.lastNotifiedEvictedValues.get(batchKey) === valueFingerprint(insertedValue);
    }
    noteEvictions(kind, insertedKey, insertedValue, evicted, 
    // HB-788 addendum 2 (fix1757): collections sharing a
    // kind (sender-key state / retired ids / holders, and
    // tombstones under session) prefix their event keys
    // with the collection name, exactly like the
    // auth-state adapter, so the events are distinguishable.
    keyPrefix = '') {
        if (keyPrefix !== '') {
            insertedKey = `${keyPrefix}${String(insertedKey)}`;
            evicted = evicted.map((entry) => ({ key: `${keyPrefix}${String(entry.key)}`, value: entry.value }));
        }
        if (evicted.length > 0) {
            this.evictionCountsByKind.set(kind, (this.evictionCountsByKind.get(kind) ?? 0) + evicted.length);
        }
        if (evicted.length === 0) {
            // A save that fits breaks any rescue chain.
            this.evictionNoticeSuppressed = false;
            this.lastNotifiedEvictedValues = new Map();
            return;
        }
        if (this.evictionNoticeSuppressed && !this.isRescueHop(kind, insertedKey, insertedValue)) {
            // Not a rescue hop: a rescue writes back the very
            // value just evicted (HB-759 addendum 4), so any
            // other save — a fresh key, or a freed key reused
            // with a fresh value — is a fresh event the hook
            // must hear.
            this.evictionNoticeSuppressed = false;
        }
        // Re-entrancy guard (HB-759 site 2): while a notification is
        // being delivered, evictions caused by the hook's own
        // re-entrant writes are counted but NOT notified — otherwise
        // a rescue/pin hook that writes an evicted entry back would
        // ping-pong evictions without bound.
        if (this.onEvict === undefined || this.notifyingEvictions || this.evictionNoticeSuppressed) {
            return;
        }
        this.notifyingEvictions = true;
        try {
            for (const { key } of evicted) {
                try {
                    // HB-676 add. 22: an async hook's rejection must be
                    // swallowed like its sync throw, not left unhandled.
                    const returned = this.onEvict({ kind, key });
                    // HB-676 addendum 36: assimilate the return value
                    // through Promise.resolve instead of hunting for a
                    // .catch — a thenable without catch, or a catch
                    // that itself returns a rejected promise, escaped
                    // the isolation as an unhandled rejection.
                    // HB-676 addendum 43: settleThenable also settles
                    // whatever the thenable's then() returns.
                    // HB-676 addendum 88: settle directly, with no
                    // pre-read of `then` at this call site — the
                    // pre-read consumed a flipping getter's one
                    // rejecting answer and the helper's own read
                    // then saw a non-thenable, so the rejection
                    // was never settled. The helper's single
                    // read is the only read, and plain results
                    // settle trivially inside it.
                    (0, thenable_js_1.settleThenable)(returned);
                }
                catch {
                    // The count above already recorded the eviction; a
                    // failing hook must not break the save in progress.
                }
            }
        }
        finally {
            this.notifyingEvictions = false;
            this.evictionNoticeSuppressed = true;
            this.lastNotifiedEvictedValues = new Map(evicted.map((entry) => [`${kind}:${String(entry.key)}`, valueFingerprint(entry.value)]));
        }
    }
    async loadIdentity() {
        if (!this.identity)
            return undefined;
        return { publicKey: copy(this.identity.publicKey), privateKey: copy(this.identity.privateKey) };
    }
    async saveIdentity(identity) {
        // HB-625 addendum 1: guard before copying — `new Uint8Array(x)`
        // on a string silently yields a zero-length array, so an
        // unguarded copy would overwrite a valid stored identity with
        // empty bytes instead of failing.
        if (!identity || typeof identity !== 'object' || isArrayValue(identity)) {
            throw new errors_js_1.SignalError('invalid-record', 'an identity key pair must be an object');
        }
        assertSaveRecordKeys(identity, IDENTITY_SAVE_KEYS, 'an identity key pair');
        // HB-1004 addendum 122: a throwing key getter is the
        // invalid-record verdict, never a raw escape.
        const publicKey = hostRead(() => identity.publicKey);
        const privateKey = hostRead(() => identity.privateKey);
        const copied = {
            publicKey: copy(reqPublicKey(publicKey, 'identity public key')),
            privateKey: copy(reqBytes(privateKey, 'identity private key', 32))
        };
        // HB-625 addendum 15: refuse a mismatched pair before it
        // can overwrite a healthy identity slot.
        (0, signal_store_js_1.assertKeyPairConsistent)(copied.publicKey, copied.privateKey, (reason) => {
            throw new errors_js_1.SignalError('invalid-record', `an identity key pair is inconsistent: ${reason}`);
        }, 'identity');
        this.identity = copied;
    }
    async loadRegistrationId() {
        return this.registration;
    }
    async saveRegistrationId(registrationId) {
        this.registration = reqRegistrationId(registrationId);
    }
    async loadPreKey(keyId) {
        // HB-1015 addendum 19: id 0 is the read-side sentinel
        // for "no one-time pre-key" (a pkmsg built when the
        // server had none to offer), not a bogus id — the
        // engine asks for it expecting undefined. Mirroring
        // the save domain here made every SPK-only pkmsg
        // undecryptable with the bundled store. Every other
        // out-of-domain id keeps the addendum-11 refusal.
        if (keyId === 0)
            return undefined;
        // HB-1015 addendum 11: the load boundary mirrors the
        // save domain — a bogus id answered a silent
        // undefined instead of the structured refusal the
        // adapter gives for the same input.
        const id = reqId(keyId, 'pre-key id', 1, 0x7fffffff);
        const record = this.preKeys.get(id);
        return record ? copyPreKey(record) : undefined;
    }
    async savePreKey(record) {
        // Validate/copy first: a malformed record must fail with the
        // structured error before anything dereferences its fields.
        const copied = copyPreKey(record);
        this.noteEvictions('preKey', copied.keyId, copied, setBoundedById(this.preKeys, MAX_PRE_KEYS, copied.keyId, copied));
    }
    async removePreKey(keyId) {
        // HB-1015 addendum 19: removing the 0 sentinel is a
        // no-op — there is no record under it to remove, and
        // the engine's SPK-only path must not fail on it.
        if (keyId === 0)
            return;
        // HB-1015 addendum 14: mirror the save domain on
        // removal too — a bogus id resolved silently while
        // the record it meant to remove stayed.
        this.preKeys.delete(reqId(keyId, 'pre-key id', 1, 0x7fffffff));
    }
    async preKeyIds() {
        return [...this.preKeys.keys()];
    }
    // HB-625 addendum 21: the load-side signature mirror, the
    // adapter's assertStoredSignedPreKey in this store's
    // vocabulary. Without it a garbage-signature record saved
    // before any identity existed loaded verbatim after the
    // identity landed, and only the provider's per-use guard
    // refused it — the two stores answered the same load
    // differently.
    assertStoredSignedPreKeySignature(record) {
        if (this.identity === undefined) {
            return record;
        }
        const stamped = this.signedPreKeyIdentityStamps.get(record.keyId);
        if (stamped !== undefined && stamped !== valueFingerprint(this.identity.publicKey)) {
            return record;
        }
        (0, signal_store_js_1.assertSignedPreKeySignatureConsistent)(record.keyPair.publicKey, record.signature, this.identity.publicKey, (reason) => {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', `a stored signed pre-key record is inconsistent: ${reason}`);
        });
        return record;
    }
    async loadSignedPreKey(keyId) {
        if (keyId !== undefined) {
            // HB-1015 addendum 14: mirror the save domain.
            const record = this.signedPreKeys.get(reqId(keyId, 'signed pre-key id', 1, 0x7fffffff));
            return record ? this.assertStoredSignedPreKeySignature(copySignedPreKey(record)) : undefined;
        }
        // "Current" is the record with the highest keyId, per the
        // SignalStore contract (HB-620/HB-624): ids are minted
        // monotonically, so the highest id is the latest generation,
        // and a deliberate re-save of an older id must not silently
        // un-rotate it. This matches the key/value adapter exactly.
        let newest;
        for (const record of this.signedPreKeys.values()) {
            if (newest === undefined || record.keyId > newest.keyId)
                newest = record;
        }
        return newest ? this.assertStoredSignedPreKeySignature(copySignedPreKey(newest)) : undefined;
    }
    async saveSignedPreKey(record) {
        const copied = copySignedPreKey(record);
        // HB-625 addendum 15: a garbage signature must not poison
        // the slot when an identity is already stored to check it.
        (0, signal_store_js_1.assertSignedPreKeySignatureConsistent)(copied.keyPair.publicKey, copied.signature, this.identity?.publicKey, (reason) => {
            throw new errors_js_1.SignalError('invalid-record', `a signed pre-key record is inconsistent: ${reason}`);
        });
        // HB-625 addendum 21: stamp the identity this record
        // verified against (or clear the stamp when none is
        // stored), so the load mirror can tell a superseded
        // record from a corrupt one.
        if (this.identity === undefined) {
            this.signedPreKeyIdentityStamps.delete(copied.keyId);
        }
        else {
            this.signedPreKeyIdentityStamps.set(copied.keyId, valueFingerprint(this.identity.publicKey));
        }
        const evicted = setBoundedById(this.signedPreKeys, MAX_SIGNED_PRE_KEYS, copied.keyId, copied);
        for (const { key } of evicted) {
            this.signedPreKeyIdentityStamps.delete(key);
        }
        this.noteEvictions('signedPreKey', copied.keyId, copied, evicted);
    }
    /** HB-864: enumerate the stored signed pre-key ids instead of probing. */
    async signedPreKeyIds() {
        return [...this.signedPreKeys.keys()];
    }
    /** HB-890: enumerate the stored session addresses for a reseed sweep. */
    async sessionAddresses() {
        return [...this.sessions.keys()];
    }
    /** HB-890: enumerate the pinned peer identifiers for a reseed sweep. */
    async peerIdentityIds() {
        return [...this.peerIdentities.keys()];
    }
    async loadPreKeyHighWater() {
        return this.preKeyHighWater;
    }
    async savePreKeyHighWater(mark) {
        // HB-625 addendum 2: validate before comparing — a string
        // mark passes the `>` check against a number and is then
        // stored, so the engine later re-seeds from it and mints
        // with a string-concatenated startId.
        const value = reqId(mark, 'pre-key high-water mark', 0, 0x7fffffff);
        // Monotonic: a stale writer must never move the mark backwards.
        if (this.preKeyHighWater === undefined || value > this.preKeyHighWater) {
            this.preKeyHighWater = value;
        }
    }
    async loadSession(address) {
        // HB-1015 addendum 11: mirror the save-boundary key
        // guard (reqEntryKey) on load/remove.
        const validAddress = reqEntryKey(address, 'a session address');
        const serialized = this.sessions.get(validAddress);
        if (serialized === undefined) {
            return undefined;
        }
        // HB-1046 addendum 8: refresh recency on every hit,
        // like loadPeerIdentity — failed/duplicate decrypts
        // and provider snapshot reads load a session without
        // saving it, so a load-hot, save-cold peer kept its
        // insertion position and was evicted first past the
        // cap.
        this.sessions.delete(validAddress);
        this.sessions.set(validAddress, serialized);
        return serialized;
    }
    async removeSession(address) {
        this.sessions.delete(reqEntryKey(address, 'a session address'));
    }
    async removePeerIdentity(identifier) {
        // HB-1015 addendum 14: mirror the save-boundary key guard.
        this.peerIdentities.delete(reqEntryKey(identifier, 'a peer identifier'));
    }
    async saveSession(address, serialized) {
        // HB-625 addendum 2: an empty address would key the session
        // under '' and never match a real peer address at load.
        // Addendum 9: whitespace-only addresses too. Addendum 11:
        // over-cap addresses too (reqEntryKey).
        const validAddress = reqEntryKey(address, 'a session address');
        // HB-625 addendum 1: a non-string record stored verbatim would
        // only fail later, inside the engine adapter's JSON.parse, as
        // a misleading corrupt-session error — reject it at the save
        // boundary instead, like the auth-state adapter does.
        // HB-625 addenda 5/6: an EMPTY or whitespace-only string
        // passes that typeof check
        // and poisons the slot in exactly the same way (JSON.parse('')
        // throws), overwriting a working session — reject it too.
        // HB-982 addendum 16: the value ceiling binds before trim
        // scans a multi-megabyte caller string whole.
        // HB-1018 addendum 60: a serialized record carrying a
        // lone surrogate cannot round-trip UTF-8 — it overwrote
        // a healthy session with text no backend can store
        // faithfully. Refuse it at the save boundary.
        if (typeof serialized !== 'string' || serialized.length > MAX_SESSION_VALUE_LENGTH || serialized.trim().length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(serialized)) {
            if (typeof serialized === 'string' && serialized.length > MAX_SESSION_VALUE_LENGTH) {
                throw new errors_js_1.SignalError('invalid-record', `a session record must be at most ${MAX_SESSION_VALUE_LENGTH} characters`);
            }
            throw new errors_js_1.SignalError('invalid-record', 'a session record must be a non-empty serialized string');
        }
        // HB-625 addendum 17: a non-JSON or wrong-shaped string
        // passed the checks above, overwrote a healthy session,
        // and only failed later as a misleading corrupt-session
        // at encrypt time. The serialized form is a JSON object
        // holding a non-empty `_sessions` map of session
        // records; anything else is refused at this boundary,
        // before the slot is touched.
        let parsedSession;
        try {
            parsedSession = JSON.parse(serialized);
        }
        catch {
            throw new errors_js_1.SignalError('invalid-record', 'a session record must be a serialized session object');
        }
        // HB-1015 addendum 25 (batch 3.0.23 adjudication): the
        // auth-state store refuses duplicate-key record text;
        // this store mirrors it so a duplicate-key session text
        // cannot enter through the signal save boundary either.
        if ((0, stored_json_js_1.storedJsonHasDuplicateKeys)(serialized)) {
            throw new errors_js_1.SignalError('invalid-record', 'a session record must not carry a duplicate JSON key');
        }
        const sessions = parsedSession !== null && typeof parsedSession === 'object' && !Array.isArray(parsedSession)
            ? parsedSession['_sessions']
            : undefined;
        if (sessions === null ||
            typeof sessions !== 'object' ||
            Array.isArray(sessions) ||
            Object.keys(sessions).length === 0 ||
            !Object.values(sessions).every((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))) {
            throw new errors_js_1.SignalError('invalid-record', 'a session record must hold a non-empty _sessions map of session records');
        }
        // HB-625 addendum 19: the envelope above is not the
        // record — a deep shape the load guard refuses
        // (entry without indexInfo, >128 entries, closed 0,
        // fractional counter, inconsistent ephemeral pair)
        // still overwrote a healthy session here. Run the
        // load guard's own checks before the slot is touched.
        (0, signal_store_js_1.assertSerializedSessionConsistent)(parsedSession, (reason) => {
            throw new errors_js_1.SignalError('invalid-record', reason);
        });
        this.noteEvictions('session', validAddress, serialized, setBounded(this.sessions, MAX_SESSIONS, validAddress, serialized));
    }
    async loadPeerIdentity(identifier) {
        const validIdentifier = reqEntryKey(identifier, 'a peer identifier');
        const key = this.peerIdentities.get(validIdentifier);
        if (key === undefined)
            return undefined;
        // HB-1046: a pin is saved once at first contact and only
        // read afterwards, so insertion-order eviction dropped
        // the pins of the most active peers first — and once a
        // pin was gone, a different identity bundle for that
        // established peer was accepted as first contact. Refresh
        // recency on every hit (the same delete+set setBounded
        // performs on save) so eviction tracks last use, not
        // first contact. Sender-key states refresh on load
        // too (HB-695 addendum 10), as do sessions since
        // HB-1046 addendum 8 — loads without a following
        // save are real paths, so insertion order alone
        // evicted the most active peers first.
        this.peerIdentities.delete(validIdentifier);
        this.peerIdentities.set(validIdentifier, key);
        return copy(key);
    }
    async savePeerIdentity(identifier, identityKey) {
        // HB-625 addendum 2: an empty identifier would pin the key
        // under '' and never match a real peer at trust-check time.
        // Addendum 9: whitespace-only identifiers too. Addendum 11:
        // over-cap identifiers too (reqEntryKey).
        const validIdentifier = reqEntryKey(identifier, 'a peer identifier');
        // HB-625 addendum 1: same zero-length trap as saveIdentity —
        // a string key would be stored as a 0-byte pin and every trust
        // check for that peer would then fail without naming the cause.
        // fix2222 (HB-625 addendum 30): lawful pin bytes carrying
        // a definitive field are material declared failed, not a
        // pin to store.
        if (hasDefinitiveRefusalFields(identityKey)) {
            throw new errors_js_1.SignalError('invalid-record', 'peer identity key carries a definitive refusal', { what: 'peer identity key' });
        }
        const copiedPin = copy(reqPublicKey(identityKey, 'peer identity key'));
        this.noteEvictions('peerIdentity', validIdentifier, copiedPin, setBounded(this.peerIdentities, MAX_PEER_IDENTITIES, validIdentifier, copiedPin));
    }
    /** HB-975 addendum 60: enumerate the stored sender-key state keys for a migration emptiness proof. */
    async senderKeyStateKeys() {
        return [...this.senderKeyStates.keys()];
    }
    // HB-795 addendum 93: the message-secret slot key. Chat
    // and message ids are entry keys in their own right, and
    // neither may carry the ':' separator — the composite
    // `<chatId>:<messageId>` id the enumeration answers must
    // split back unambiguously for the chat purge.
    messageSecretKey(chatId, messageId) {
        const validChatId = reqEntryKey(chatId, 'a message-secret chat id');
        const validMessageId = reqEntryKey(messageId, 'a message-secret message id');
        if (validChatId.includes(':') || validMessageId.includes(':')) {
            throw new errors_js_1.SignalError('invalid-record', 'message-secret chat and message ids must not contain ":"');
        }
        return `${validChatId}:${validMessageId}`;
    }
    async saveMessageSecret(chatId, messageId, secret, expiresAtMs) {
        const key = this.messageSecretKey(chatId, messageId);
        const copied = copy(reqBytes(secret, 'message secret', 32));
        // HB-795 addendum 127 (fix1784): a zero or erased-flash
        // fill is refused at this save boundary too, mirroring
        // the provider — storing it overwrote a healthy secret
        // with material every load then refused as corrupt.
        if ((0, signal_store_js_1.isZeroOrErasedFillBytes)(copied)) {
            throw new errors_js_1.SignalError('invalid-record', 'message secret must not be a zero or erased-flash fill');
        }
        // HB-795 addendum 91: the expiry takes the epoch-ms
        // domain — a fractional, negative or unsafe stamp
        // would poison the load-time verdict below.
        // HB-974 addendum 82: the domain carries the tree's
        // year-2100 ceiling — a stamp past it retained the
        // secret effectively forever.
        if (expiresAtMs !== undefined && (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0 || expiresAtMs > 4_102_444_800_000)) {
            throw new errors_js_1.SignalError('invalid-record', 'message secret expiresAtMs must be a positive epoch-millisecond integer when present');
        }
        // HB-795 addendum 125 (fix1755): an already-expired
        // secret is a no-op — inserting the dead record at cap
        // evicted the oldest live secret for a record no load
        // would ever hand back.
        // HB-795 addendum 143 (fix1970): overwrite-to-dead —
        // an expired re-save over a live record under the
        // same ids drops that record instead of leaving it
        // loadable past the intended expiry. Deleting an
        // absent key stays a no-op and evicts nothing.
        if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
            this.messageSecrets.delete(key);
            return;
        }
        const record = { secret: copied, ...(expiresAtMs !== undefined ? { expiresAtMs } : {}) };
        this.noteEvictions('messageSecret', key, copied, setBounded(this.messageSecrets, MAX_MESSAGE_SECRETS, key, record));
    }
    async loadMessageSecret(chatId, messageId) {
        const key = this.messageSecretKey(chatId, messageId);
        const record = this.messageSecrets.get(key);
        if (record === undefined) {
            return undefined;
        }
        // HB-795 addendum 91: an expired secret is dropped,
        // not handed back — its message is gone, and an
        // edit/revoke proof built on it would outlive the
        // surface it protects.
        if (record.expiresAtMs !== undefined && Date.now() >= record.expiresAtMs) {
            this.messageSecrets.delete(key);
            return undefined;
        }
        // HB-1046 addendum 10 (fix1783): refresh recency on a
        // hit, like every capped sibling collection — a secret
        // read for repeated edits/revokes must not evict ahead
        // of colder, newer secrets.
        this.messageSecrets.delete(key);
        this.messageSecrets.set(key, record);
        return copy(record.secret);
    }
    async removeMessageSecret(chatId, messageId) {
        this.messageSecrets.delete(this.messageSecretKey(chatId, messageId));
    }
    // HB-795 addendum 93: ids-only enumeration per key type.
    // 'sender-key' answers current slots only — the
    // `peer-previous:` fallback prefix is disambiguated into
    // its own type so a mass operation over current chains
    // never sweeps retained fallback chains with it.
    async listIds(type) {
        switch (type) {
            case 'pre-key':
                return [...this.preKeys.keys()].map((id) => String(id));
            case 'signed-pre-key':
                return [...this.signedPreKeys.keys()].map((id) => String(id));
            case 'session':
                return [...this.sessions.keys()];
            case 'peer-identity':
                return [...this.peerIdentities.keys()];
            case 'sender-key':
                return [...this.senderKeyStates.keys()].filter((key) => !key.startsWith('peer-previous:'));
            case 'sender-key-previous':
                return [...this.senderKeyStates.keys()].filter((key) => key.startsWith('peer-previous:'));
            case 'message-secret':
                return [...this.messageSecrets.keys()];
            default:
                // HB-1015 addendum 44: an unrecognised
                // type fell through the switch and
                // answered undefined silently — the
                // enumeration refuses it structured,
                // like the adapter.
                throw new errors_js_1.SignalError('invalid-key-type', 'a signal store key type must be one of pre-key, signed-pre-key, session, peer-identity, sender-key, sender-key-previous, message-secret');
        }
    }
    async loadSenderKeyState(stateKey) {
        // HB-1015 addendum 14: mirror the save-boundary key guard.
        const validStateKey = reqEntryKey(stateKey, 'a sender-key state key');
        const state = this.senderKeyStates.get(validStateKey);
        if (state === undefined)
            return undefined;
        // HB-695 addendum 10: refresh recency on a hit, like
        // loadPeerIdentity — the CURRENT slot is read on
        // every group decrypt, and insertion-order eviction
        // dropped the most active groups' live chains first.
        this.senderKeyStates.delete(validStateKey);
        this.senderKeyStates.set(validStateKey, state);
        return copySenderKeyState(state);
    }
    async saveSenderKeyState(stateKey, state) {
        // HB-625 addendum 9: whitespace-only state keys too.
        // Addendum 11: over-cap state keys too (reqEntryKey).
        // HB-625 addendum 4: the state key itself is a save-boundary
        // value too — a non-string or empty key would be stored
        // silently under a key no engine path can ever look up (the
        // auth-state adapter rejects the same shapes with
        // `auth-state/invalid-id`), so reject it here like every
        // other malformed save parameter.
        const validStateKey = reqEntryKey(stateKey, 'a sender-key state key');
        const copiedState = copySenderKeyState(state);
        this.noteEvictions('senderKey', validStateKey, copiedState, setBoundedSenderKeyStates(this.senderKeyStates, MAX_SENDER_KEY_STATES, validStateKey, copiedState), 'sender-key:');
    }
    async loadRetiredSenderKeyIds(stateKey) {
        const validStateKey = reqEntryKey(stateKey, 'a retired sender-key state key');
        const ids = this.retiredSenderKeyIds.get(validStateKey);
        if (!ids)
            return undefined;
        // HB-1046 addendum 4: retired ids are written only on
        // rotation and read on every hydration, so
        // insertion-order eviction dropped the most active
        // slots first — and a forgotten retirement re-accepts a
        // stale distribution as a rotation. Refresh recency on
        // every hit, exactly like loadPeerIdentity.
        this.retiredSenderKeyIds.delete(validStateKey);
        this.retiredSenderKeyIds.set(validStateKey, ids);
        return [...ids];
    }
    async saveRetiredSenderKeyIds(stateKey, keyIds) {
        // HB-625 addendum 9: whitespace-only state keys too.
        // Addendum 11: over-cap state keys too (reqEntryKey).
        const validStateKey = reqEntryKey(stateKey, 'a retired sender-key state key');
        // fix2222 (HB-625 addendum 30): a lawful retired-id
        // array carrying a definitive field is a list declared
        // failed, not a retirement record to store.
        if (!isArrayValue(keyIds) || hasDefinitiveRefusalFields(keyIds)) {
            throw new errors_js_1.SignalError('invalid-record', 'retired sender-key ids must be an array');
        }
        // HB-625 addendum 7: cap the list at the provider's bound —
        // an unbounded array used to overwrite a healthy slot whole.
        // HB-982 addendum 38: dedupe during the walk and cap the
        // UNIQUE ids — 64 copies of one id were stored verbatim,
        // and a 65th copy of the same id was refused although the
        // stored set never grows. A separate examined budget
        // keeps a lying iterator bounded (HB-1004 addendum 76: a
        // Proxy length claim under the cap with a longer iterator
        // stored thousands of retired ids past it).
        const copied = [];
        const seen = new Set();
        let examined = 0;
        // HB-1004 addendum 150: iterating a Proxy-array whose
        // element read throws escaped raw — unreadable is
        // this site's invalid-record verdict.
        try {
            for (const entry of keyIds) {
                examined += 1;
                if (examined > MAX_RETIRED_SENDER_KEY_IDS * 64) {
                    throw new errors_js_1.SignalError('invalid-record', `retired sender-key ids hold at most ${MAX_RETIRED_SENDER_KEY_IDS} entries`);
                }
                const id = reqId(entry, 'retired sender-key id', 0, 0xffffffff);
                if (seen.has(id)) {
                    continue;
                }
                if (copied.length >= MAX_RETIRED_SENDER_KEY_IDS) {
                    throw new errors_js_1.SignalError('invalid-record', `retired sender-key ids hold at most ${MAX_RETIRED_SENDER_KEY_IDS} entries`);
                }
                seen.add(id);
                copied.push(id);
            }
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('invalid-record', 'retired sender-key ids could not be read');
        }
        // HB-788 add. 1: the eviction hook rides along, exactly as
        // saveSenderKeyState above — a retired-id eviction used to
        // be silent here (no count, no hook) while the auth-state
        // adapter counts the same collection's evictions.
        this.noteEvictions('senderKey', validStateKey, copied, setBounded(this.retiredSenderKeyIds, MAX_SENDER_KEY_STATES, validStateKey, copied), 'retired-sender-key-ids:');
    }
    async loadGroupSenderKeyHolders(groupId) {
        const validGroupId = reqGroupHoldersKey(groupId);
        const holders = this.groupSenderKeyHolders.get(validGroupId);
        if (!holders) {
            return undefined;
        }
        // HB-1046 addendum 2: holders are saved once and only read
        // afterwards (one read per group send), so write-order
        // eviction dropped the most active groups first and their
        // departure-detection baseline with them. Refresh recency
        // on every hit, exactly like loadPeerIdentity.
        this.groupSenderKeyHolders.delete(validGroupId);
        this.groupSenderKeyHolders.set(validGroupId, holders);
        return {
            keyId: holders.keyId,
            holders: [...holders.holders],
            ...(holders.previousHolders !== undefined ? { previousHolders: [...holders.previousHolders] } : {}),
            ...(holders.holderAccounts !== undefined ? { holderAccounts: [...holders.holderAccounts] } : {})
        };
    }
    async saveGroupSenderKeyHolders(groupId, holders) {
        const validGroupId = reqGroupHoldersKey(groupId);
        if (holders === null || typeof holders !== 'object' || isArrayValue(holders)) {
            throw new errors_js_1.SignalError('invalid-record', 'group sender-key holders must be an object');
        }
        assertSaveRecordKeys(holders, HOLDERS_SAVE_KEYS, 'group sender-key holders');
        // One-read snapshot (HB-1004 addendum 43): the validated
        // copy below is built from these exact field values.
        const keyIdRaw = hostRead(() => holders.keyId);
        const holdersRaw = hostRead(() => holders.holders);
        const previousRaw = hostRead(() => holders.previousHolders);
        const accountsRaw = hostRead(() => holders.holderAccounts);
        const keyId = reqId(keyIdRaw, 'group sender-key holders keyId', 0, 0xffffffff);
        // Dedupe during the walk and cap the UNIQUE holders (the
        // HB-982 addendum 38 discipline), with a separate examined
        // budget for a lying iterator.
        // HB-729 addendum 47: the holder domain is the
        // provider's canonical peer-id domain (mirrored
        // here like the length cap) — a channel JID, a
        // leading-zero ghost spelling or user "0" is a
        // record the provider refuses on every load.
        const isCanonicalHolderId = (holder, accounts) => {
            const match = /^([A-Za-z0-9_-]{1,64})(?:\.(\d{1,3}))?$/.exec(holder);
            if (!match)
                return false;
            const rawName = match[1];
            const name = /^[0-9]+$/.test(rawName) ? rawName.replace(/^0+(?=[0-9])/, '') : rawName;
            if (/^[0-9]+$/.test(name) && (name === '0' || name.length > 32))
                return false;
            if (accounts)
                return holder === name;
            const deviceId = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
            if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 255)
                return false;
            return holder === `${name}.${deviceId}`;
        };
        const validateList = (raw, what, accounts = false) => {
            // fix2273 (HB-625 addendum 33): a lawful holders
            // list carrying a definitive field is a list
            // declared failed, not a departure baseline.
            // fix2388 (HB-625 addendum 43): refused by its
            // definitive name on every arm, previousHolders
            // and holderAccounts included.
            if (!isArrayValue(raw)) {
                throw new errors_js_1.SignalError('invalid-record', `${what} must be an array`);
            }
            if (hasDefinitiveRefusalFields(raw)) {
                throw new errors_js_1.SignalError('invalid-record', `${what} carry a definitive refusal`);
            }
            const copied = [];
            const seen = new Set();
            let examined = 0;
            try {
                for (const entry of raw) {
                    examined += 1;
                    if (examined > MAX_GROUP_HOLDERS * 64) {
                        throw new errors_js_1.SignalError('invalid-record', `${what} hold at most ${MAX_GROUP_HOLDERS} entries`);
                    }
                    // HB-1044 addendum 3: the holder domain is the
                    // provider's 256-character cap, not the generic
                    // entry-key cap — the same verdict the adapter
                    // gives for the same holder.
                    if (typeof entry !== 'string' ||
                        entry.length > MAX_GROUP_HOLDER_ID_LENGTH ||
                        entry.trim().length === 0 ||
                        ENTRY_KEY_FORBIDDEN.test(entry)) {
                        throw new errors_js_1.SignalError('invalid-record', `a group sender-key holder must be a non-empty string of at most ${MAX_GROUP_HOLDER_ID_LENGTH} characters`);
                    }
                    const holder = entry;
                    if (!isCanonicalHolderId(holder, accounts)) {
                        throw new errors_js_1.SignalError('invalid-record', 'a group sender-key holder is not a canonical peer id');
                    }
                    if (seen.has(holder)) {
                        continue;
                    }
                    if (copied.length >= MAX_GROUP_HOLDERS) {
                        throw new errors_js_1.SignalError('invalid-record', `${what} hold at most ${MAX_GROUP_HOLDERS} entries`);
                    }
                    seen.add(holder);
                    copied.push(holder);
                }
            }
            catch (err) {
                if (isSignalError(err))
                    throw err;
                throw new errors_js_1.SignalError('invalid-record', `${what} could not be read`);
            }
            return copied;
        };
        const copied = {
            keyId,
            holders: validateList(holdersRaw, 'group sender-key holders'),
            ...(previousRaw !== undefined
                ? { previousHolders: validateList(previousRaw, 'group sender-key previous holders') }
                : {}),
            ...(accountsRaw !== undefined
                ? { holderAccounts: validateList(accountsRaw, 'group sender-key holder accounts', true) }
                : {})
        };
        // HB-1044 addendum 15: the departure baseline must
        // cover every account holding the chain — a baseline
        // missing an account never re-adds it, so that
        // account's later departure rotates nothing and it
        // keeps decrypting the unrotated chain.
        if (copied.holderAccounts !== undefined) {
            const baseline = new Set(copied.holderAccounts);
            for (const holder of copied.holders) {
                if (!baseline.has(holder.replace(/\.\d+$/, ''))) {
                    throw new errors_js_1.SignalError('invalid-record', 'group sender-key holder accounts do not cover every holder account');
                }
            }
            // HB-1044 addendum 20 (fix1969): mirror the
            // provider — a previous holder whose account is
            // absent from the baseline blinds departure
            // detection for that account once the per-device
            // previous list is pruned, so the save boundary
            // refuses it like a current holder.
            for (const holder of copied.previousHolders ?? []) {
                if (!baseline.has(holder.replace(/\.\d+$/, ''))) {
                    throw new errors_js_1.SignalError('invalid-record', 'group sender-key holder accounts do not cover every previous holder account');
                }
            }
        }
        this.noteEvictions('senderKey', validGroupId, copied, setBounded(this.groupSenderKeyHolders, MAX_SENDER_KEY_STATES, validGroupId, copied), 'group-sender-key-holders:');
    }
    async loadSessionPruneTombstones(address) {
        const validAddress = reqEntryKey(address, 'a session prune tombstone address');
        const tombstones = this.sessionPruneTombstones.get(validAddress);
        if (!tombstones)
            return undefined;
        // Read on every decrypt pre-check, written only when the
        // prune evicts: refresh recency on a hit so the active
        // session's mirror survives the address cap.
        this.sessionPruneTombstones.delete(validAddress);
        this.sessionPruneTombstones.set(validAddress, tombstones);
        return tombstones.map((tombstone) => ({
            ...tombstone,
            ...(tombstone.evictedRanges !== undefined
                ? { evictedRanges: tombstone.evictedRanges.map((range) => ({ ...range })) }
                : {})
        }));
    }
    async saveSessionPruneTombstones(address, tombstones) {
        const validAddress = reqEntryKey(address, 'a session prune tombstone address');
        // fix2222 (HB-625 addendum 30): a lawful tombstone
        // array carrying a definitive field is a list declared
        // failed, not a prune record to store.
        if (!isArrayValue(tombstones) || hasDefinitiveRefusalFields(tombstones)) {
            throw new errors_js_1.SignalError('invalid-record', 'session prune tombstones must be an array');
        }
        const copied = [];
        const indexByChainId = new Map();
        let examined = 0;
        try {
            for (const entry of tombstones) {
                examined += 1;
                if (examined > MAX_PRUNE_TOMBSTONES_PER_ADDRESS * 64) {
                    throw new errors_js_1.SignalError('invalid-record', `session prune tombstones hold at most ${MAX_PRUNE_TOMBSTONES_PER_ADDRESS} entries`);
                }
                if (!entry || typeof entry !== 'object' || isArrayValue(entry)) {
                    throw new errors_js_1.SignalError('invalid-record', 'a session prune tombstone must be an object');
                }
                assertSaveRecordKeys(entry, TOMBSTONE_SAVE_KEYS, 'a session prune tombstone');
                const chainId = hostRead(() => entry.chainId);
                const evictedThrough = hostRead(() => entry.evictedThrough);
                const wholeChain = hostRead(() => entry.wholeChain);
                const evictedRangesRaw = hostRead(() => entry.evictedRanges);
                if (typeof chainId !== 'string' ||
                    chainId.length === 0 ||
                    chainId.length > 256 ||
                    ENTRY_KEY_FORBIDDEN.test(chainId) ||
                    typeof wholeChain !== 'boolean') {
                    throw new errors_js_1.SignalError('invalid-record', 'a session prune tombstone is malformed');
                }
                // HB-627 addendum 17: the chainId IS a receiving
                // chain's ratchet public key, looked up by its
                // canonical base64 spelling. A surplus-padding or
                // otherwise non-canonical spelling decoded to a
                // real key yet named a slot no lookup can reach —
                // the entry ate one of the 64 tombstone slots and
                // never classified anything. Require the canonical
                // spelling of a 33-byte prefixed public key.
                const chainKeyBytes = Buffer.from(chainId, 'base64');
                if (chainKeyBytes.toString('base64') !== chainId ||
                    chainKeyBytes.length !== 33 ||
                    chainKeyBytes[0] !== 0x05 ||
                    !(0, signal_store_js_1.isCanonicalCurvePoint)(new Uint8Array(chainKeyBytes.subarray(1, 33))) ||
                    (0, signal_store_js_1.isLowOrderCurvePoint)(new Uint8Array(chainKeyBytes.subarray(1, 33)))) {
                    throw new errors_js_1.SignalError('invalid-record', 'a session prune tombstone chainId is not the canonical base64 encoding of a public key');
                }
                const validCounter = reqId(evictedThrough, 'session prune tombstone counter', 0, 0xffffffff);
                const validRanges = evictedRangesRaw === undefined
                    ? undefined
                    : copyEvictedRanges(evictedRangesRaw, 'session prune tombstone evicted ranges', 0xffffffff);
                if (validRanges !== undefined && validRanges.some((range) => range.through > validCounter)) {
                    throw new errors_js_1.SignalError('invalid-record', 'a session prune tombstone evicted range runs past its eviction watermark');
                }
                // HB-627 addendum 26: a partial prune's ranges
                // must reach its watermark — classification
                // reads the ranges, so ranges ending below the
                // watermark answer replay for counters the
                // watermark says were pruned unused.
                if (!(0, signal_store_js_1.tombstoneEvictionCoherent)(validRanges, validCounter, wholeChain)) {
                    throw new errors_js_1.SignalError('invalid-record', 'a session prune tombstone evicted ranges do not reach its eviction watermark');
                }
                // HB-627 addendum 12: a duplicate chainId merges
                // (max watermark, OR whole-chain) exactly like
                // the provider's own merge — first-wins dedupe
                // discarded the wider verdict, and a pruned
                // message classified as replayed after restart.
                const existingIndex = indexByChainId.get(chainId);
                if (existingIndex !== undefined) {
                    const existing = copied[existingIndex];
                    // HB-627 addendum 20: ranges union with
                    // the merge (a legacy side stands for
                    // its scalar span).
                    const mergedRanges = existing.evictedRanges === undefined && validRanges === undefined
                        ? undefined
                        : (0, signal_store_js_1.mergeEvictedRanges)([
                            ...(existing.evictedRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(existing.evictedThrough)),
                            ...(validRanges ?? (0, signal_store_js_1.legacyEvictedRanges)(validCounter))
                        ]);
                    copied[existingIndex] = {
                        chainId,
                        evictedThrough: Math.max(existing.evictedThrough, validCounter),
                        wholeChain: existing.wholeChain || wholeChain,
                        ...(mergedRanges !== undefined ? { evictedRanges: mergedRanges } : {})
                    };
                    continue;
                }
                if (copied.length >= MAX_PRUNE_TOMBSTONES_PER_ADDRESS) {
                    throw new errors_js_1.SignalError('invalid-record', `session prune tombstones hold at most ${MAX_PRUNE_TOMBSTONES_PER_ADDRESS} entries`);
                }
                indexByChainId.set(chainId, copied.length);
                copied.push({
                    chainId,
                    evictedThrough: validCounter,
                    wholeChain,
                    ...(validRanges !== undefined ? { evictedRanges: validRanges } : {})
                });
            }
        }
        catch (err) {
            if (isSignalError(err))
                throw err;
            throw new errors_js_1.SignalError('invalid-record', 'session prune tombstones could not be read');
        }
        this.noteEvictions('session', validAddress, copied, setBounded(this.sessionPruneTombstones, MAX_SESSIONS, validAddress, copied), 'session-prune-tombstones:');
    }
}
exports.InMemorySignalStore = InMemorySignalStore;
//# sourceMappingURL=memory-store.js.map