"use strict";
// Default in-memory SignalStore.
//
// Every collection is bounded (design invariant A): when a cap is hit
// the oldest entry is evicted. Key material is copied on the way in
// and out so callers can never mutate stored bytes by aliasing.
Object.defineProperty(exports, "__esModule", { value: true });
exports.InMemorySignalStore = void 0;
const errors_js_1 = require("../kernel/errors.js");
const MAX_PRE_KEYS = 10_000;
const MAX_SIGNED_PRE_KEYS = 1_000;
// Session-map budget: spec/resource-budget.md Bagian 4 sets 2.000
// entries per client session.
const MAX_SESSIONS = 2_000;
const MAX_PEER_IDENTITIES = 10_000;
const MAX_SENDER_KEY_STATES = 1_000;
const copy = (bytes) => new Uint8Array(bytes);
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
const reqBytes = (value, what) => {
    if (!(value instanceof Uint8Array)) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be a byte array`, { what });
    }
    if (value.byteLength === 0) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must not be empty`, { what });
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
const reqId = (value, what) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new errors_js_1.SignalError('invalid-record', `${what} must be a non-negative safe integer, got ${String(value)}`);
    }
    return value;
};
const reqRegistrationId = (value) => reqId(value, 'a registration id');
const copyPreKey = (record) => {
    if (!record || typeof record !== 'object' || !record.keyPair || typeof record.keyPair !== 'object') {
        throw new errors_js_1.SignalError('invalid-record', 'a pre-key record needs a keyPair object');
    }
    return {
        keyId: reqId(record.keyId, 'pre-key id'),
        keyPair: {
            publicKey: copy(reqBytes(record.keyPair.publicKey, 'pre-key public key')),
            privateKey: copy(reqBytes(record.keyPair.privateKey, 'pre-key private key'))
        }
    };
};
const copySignedPreKey = (record) => ({
    ...copyPreKey(record),
    signature: copy(reqBytes(record?.signature, 'signed pre-key signature'))
});
const copySenderKeyState = (state) => {
    if (!state || typeof state !== 'object') {
        throw new errors_js_1.SignalError('invalid-record', 'a sender-key state must be an object');
    }
    if (!Array.isArray(state.skippedMessageKeys)) {
        throw new errors_js_1.SignalError('invalid-record', 'a sender-key state needs a skippedMessageKeys array');
    }
    const out = {
        keyId: reqId(state.keyId, 'sender-key id'),
        iteration: reqId(state.iteration, 'sender-key iteration'),
        chainKey: copy(reqBytes(state.chainKey, 'sender-key chain key')),
        signingPublicKey: copy(reqBytes(state.signingPublicKey, 'sender-key signing public key')),
        skippedMessageKeys: state.skippedMessageKeys.map((entry) => {
            if (!entry || typeof entry !== 'object') {
                throw new errors_js_1.SignalError('invalid-record', 'a skipped message key entry must be an object');
            }
            return {
                iteration: reqId(entry.iteration, 'skipped message-key iteration'),
                messageKey: copy(reqBytes(entry.messageKey, 'skipped message key'))
            };
        })
    };
    if (state.signingPrivateKey !== undefined) {
        out.signingPrivateKey = copy(reqBytes(state.signingPrivateKey, 'sender-key signing private key'));
    }
    if (state.distributionMessage !== undefined) {
        out.distributionMessage = copy(reqBytes(state.distributionMessage, 'sender-key distribution message'));
    }
    return out;
};
/**
 * Sets a map entry, evicting oldest entries while the cap is
 * exceeded. Victims are collected first and the hook is notified
 * only AFTER the eviction loop completes (HB-759 site 2, mirroring
 * BoundedMap and the auth-state adapter): calling the hook from
 * inside the loop let a hook that writes an evicted entry back
 * re-enter the loop mid-flight and cascade through thousands of
 * recursive evictions, losing the entry that was just inserted.
 * The store's own notification guard (noteEviction) suppresses
 * hook delivery for evictions caused by those re-entrant writes.
 */
const setBounded = (map, cap, key, value, onEvict) => {
    map.delete(key);
    map.set(key, value);
    const evicted = [];
    while (map.size > cap) {
        const oldest = map.keys().next();
        if (oldest.done)
            break;
        const evictedKey = oldest.value;
        map.delete(evictedKey);
        evicted.push(evictedKey);
    }
    if (onEvict !== undefined) {
        for (const evictedKey of evicted) {
            try {
                onEvict(evictedKey);
            }
            catch {
                // Eviction already happened; a failing hook must not
                // break the save or leave the map over its cap.
            }
        }
    }
};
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
    constructor(options = {}) {
        // HB-774: the default parameter only covers `undefined`; a
        // null (or otherwise non-object) options value would deref
        // into a raw TypeError below, before the onEvict guard runs.
        if (options === null || typeof options !== 'object') {
            throw new errors_js_1.ConfigError('invalid-options', 'InMemorySignalStore options must be an object', {
                received: options === null ? 'null' : typeof options
            });
        }
        if (options.onEvict !== undefined && typeof options.onEvict !== 'function') {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'InMemorySignalStore onEvict must be a function', {
                received: typeof options.onEvict
            });
        }
        this.onEvict = options.onEvict;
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
            senderKey: this.evictionCountsByKind.get('senderKey') ?? 0
        };
    }
    notifyingEvictions = false;
    noteEviction(kind, key) {
        this.evictionCountsByKind.set(kind, (this.evictionCountsByKind.get(kind) ?? 0) + 1);
        // Re-entrancy guard (HB-759 site 2): while a notification is
        // being delivered, evictions caused by the hook's own
        // re-entrant writes are counted but NOT notified — otherwise
        // a rescue/pin hook that writes an evicted entry back would
        // ping-pong evictions without bound.
        if (this.onEvict !== undefined && !this.notifyingEvictions) {
            this.notifyingEvictions = true;
            try {
                this.onEvict({ kind, key });
            }
            catch {
                // The count above already recorded the eviction; a
                // failing hook must not break the save in progress.
            }
            finally {
                this.notifyingEvictions = false;
            }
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
        if (!identity || typeof identity !== 'object') {
            throw new errors_js_1.SignalError('invalid-record', 'an identity key pair must be an object');
        }
        this.identity = {
            publicKey: copy(reqBytes(identity.publicKey, 'identity public key')),
            privateKey: copy(reqBytes(identity.privateKey, 'identity private key'))
        };
    }
    async loadRegistrationId() {
        return this.registration;
    }
    async saveRegistrationId(registrationId) {
        this.registration = reqRegistrationId(registrationId);
    }
    async loadPreKey(keyId) {
        const record = this.preKeys.get(keyId);
        return record ? copyPreKey(record) : undefined;
    }
    async savePreKey(record) {
        // Validate/copy first: a malformed record must fail with the
        // structured error before anything dereferences its fields.
        const copied = copyPreKey(record);
        setBounded(this.preKeys, MAX_PRE_KEYS, copied.keyId, copied, (key) => this.noteEviction('preKey', key));
    }
    async removePreKey(keyId) {
        this.preKeys.delete(keyId);
    }
    async preKeyIds() {
        return [...this.preKeys.keys()];
    }
    async loadSignedPreKey(keyId) {
        if (keyId !== undefined) {
            const record = this.signedPreKeys.get(keyId);
            return record ? copySignedPreKey(record) : undefined;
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
        return newest ? copySignedPreKey(newest) : undefined;
    }
    async saveSignedPreKey(record) {
        const copied = copySignedPreKey(record);
        setBounded(this.signedPreKeys, MAX_SIGNED_PRE_KEYS, copied.keyId, copied, (key) => this.noteEviction('signedPreKey', key));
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
        const value = reqId(mark, 'pre-key high-water mark');
        // Monotonic: a stale writer must never move the mark backwards.
        if (this.preKeyHighWater === undefined || value > this.preKeyHighWater) {
            this.preKeyHighWater = value;
        }
    }
    async loadSession(address) {
        return this.sessions.get(address);
    }
    async removeSession(address) {
        this.sessions.delete(address);
    }
    async removePeerIdentity(identifier) {
        this.peerIdentities.delete(identifier);
    }
    async saveSession(address, serialized) {
        // HB-625 addendum 2: an empty address would key the session
        // under '' and never match a real peer address at load.
        if (typeof address !== 'string' || address.length === 0) {
            throw new errors_js_1.SignalError('invalid-record', 'a session address must be a non-empty string');
        }
        // HB-625 addendum 1: a non-string record stored verbatim would
        // only fail later, inside the engine adapter's JSON.parse, as
        // a misleading corrupt-session error — reject it at the save
        // boundary instead, like the auth-state adapter does.
        // HB-625 addendum 5: an EMPTY string passes that typeof check
        // and poisons the slot in exactly the same way (JSON.parse('')
        // throws), overwriting a working session — reject it too.
        if (typeof serialized !== 'string' || serialized.length === 0) {
            throw new errors_js_1.SignalError('invalid-record', 'a session record must be a non-empty serialized string');
        }
        setBounded(this.sessions, MAX_SESSIONS, address, serialized, (key) => this.noteEviction('session', key));
    }
    async loadPeerIdentity(identifier) {
        const key = this.peerIdentities.get(identifier);
        return key ? copy(key) : undefined;
    }
    async savePeerIdentity(identifier, identityKey) {
        // HB-625 addendum 2: an empty identifier would pin the key
        // under '' and never match a real peer at trust-check time.
        if (typeof identifier !== 'string' || identifier.length === 0) {
            throw new errors_js_1.SignalError('invalid-record', 'a peer identifier must be a non-empty string');
        }
        // HB-625 addendum 1: same zero-length trap as saveIdentity —
        // a string key would be stored as a 0-byte pin and every trust
        // check for that peer would then fail without naming the cause.
        setBounded(this.peerIdentities, MAX_PEER_IDENTITIES, identifier, copy(reqBytes(identityKey, 'peer identity key')), (key) => this.noteEviction('peerIdentity', key));
    }
    async loadSenderKeyState(stateKey) {
        const state = this.senderKeyStates.get(stateKey);
        return state ? copySenderKeyState(state) : undefined;
    }
    async saveSenderKeyState(stateKey, state) {
        // HB-625 addendum 4: the state key itself is a save-boundary
        // value too — a non-string or empty key would be stored
        // silently under a key no engine path can ever look up (the
        // auth-state adapter rejects the same shapes with
        // `auth-state/invalid-id`), so reject it here like every
        // other malformed save parameter.
        if (typeof stateKey !== 'string' || stateKey.length === 0) {
            throw new errors_js_1.SignalError('invalid-record', 'a sender-key state key must be a non-empty string');
        }
        setBounded(this.senderKeyStates, MAX_SENDER_KEY_STATES, stateKey, copySenderKeyState(state), (key) => this.noteEviction('senderKey', key));
    }
    async loadRetiredSenderKeyIds(stateKey) {
        const ids = this.retiredSenderKeyIds.get(stateKey);
        return ids ? [...ids] : undefined;
    }
    async saveRetiredSenderKeyIds(stateKey, keyIds) {
        if (typeof stateKey !== 'string' || stateKey.length === 0) {
            throw new errors_js_1.SignalError('invalid-record', 'a retired sender-key state key must be a non-empty string');
        }
        if (!Array.isArray(keyIds)) {
            throw new errors_js_1.SignalError('invalid-record', 'retired sender-key ids must be an array');
        }
        const copied = keyIds.map((id) => reqId(id, 'retired sender-key id'));
        // HB-788 add. 1: the eviction hook rides along, exactly as
        // saveSenderKeyState above — a retired-id eviction used to
        // be silent here (no count, no hook) while the auth-state
        // adapter counts the same collection's evictions.
        setBounded(this.retiredSenderKeyIds, MAX_SENDER_KEY_STATES, stateKey, copied, (key) => this.noteEviction('senderKey', key));
    }
}
exports.InMemorySignalStore = InMemorySignalStore;
//# sourceMappingURL=memory-store.js.map