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
const copyPreKey = (record) => ({
    keyId: record.keyId,
    keyPair: { publicKey: copy(record.keyPair.publicKey), privateKey: copy(record.keyPair.privateKey) }
});
const copySignedPreKey = (record) => ({
    ...copyPreKey(record),
    signature: copy(record.signature)
});
const copySenderKeyState = (state) => {
    const out = {
        keyId: state.keyId,
        iteration: state.iteration,
        chainKey: copy(state.chainKey),
        signingPublicKey: copy(state.signingPublicKey),
        skippedMessageKeys: state.skippedMessageKeys.map((entry) => ({
            iteration: entry.iteration,
            messageKey: copy(entry.messageKey)
        }))
    };
    if (state.signingPrivateKey) {
        out.signingPrivateKey = copy(state.signingPrivateKey);
    }
    if (state.distributionMessage) {
        out.distributionMessage = copy(state.distributionMessage);
    }
    return out;
};
/** Sets a map entry, evicting oldest entries while the cap is exceeded. */
const setBounded = (map, cap, key, value, onEvict) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > cap) {
        const oldest = map.keys().next();
        if (oldest.done)
            break;
        const evictedKey = oldest.value;
        map.delete(evictedKey);
        if (onEvict !== undefined) {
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
    preKeys = new Map();
    signedPreKeys = new Map();
    sessions = new Map();
    peerIdentities = new Map();
    senderKeyStates = new Map();
    constructor(options = {}) {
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
    noteEviction(kind, key) {
        this.evictionCountsByKind.set(kind, (this.evictionCountsByKind.get(kind) ?? 0) + 1);
        if (this.onEvict !== undefined) {
            try {
                this.onEvict({ kind, key });
            }
            catch {
                // The count above already recorded the eviction; a
                // failing hook must not break the save in progress.
            }
        }
    }
    async loadIdentity() {
        if (!this.identity)
            return undefined;
        return { publicKey: copy(this.identity.publicKey), privateKey: copy(this.identity.privateKey) };
    }
    async saveIdentity(identity) {
        this.identity = { publicKey: copy(identity.publicKey), privateKey: copy(identity.privateKey) };
    }
    async loadRegistrationId() {
        return this.registration;
    }
    async saveRegistrationId(registrationId) {
        this.registration = registrationId;
    }
    async loadPreKey(keyId) {
        const record = this.preKeys.get(keyId);
        return record ? copyPreKey(record) : undefined;
    }
    async savePreKey(record) {
        setBounded(this.preKeys, MAX_PRE_KEYS, record.keyId, copyPreKey(record), (key) => this.noteEviction('preKey', key));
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
        // Map preserves insertion order: the last value is the newest.
        let newest;
        for (const record of this.signedPreKeys.values())
            newest = record;
        return newest ? copySignedPreKey(newest) : undefined;
    }
    async saveSignedPreKey(record) {
        setBounded(this.signedPreKeys, MAX_SIGNED_PRE_KEYS, record.keyId, copySignedPreKey(record), (key) => this.noteEviction('signedPreKey', key));
    }
    async loadSession(address) {
        return this.sessions.get(address);
    }
    async saveSession(address, serialized) {
        setBounded(this.sessions, MAX_SESSIONS, address, serialized, (key) => this.noteEviction('session', key));
    }
    async loadPeerIdentity(identifier) {
        const key = this.peerIdentities.get(identifier);
        return key ? copy(key) : undefined;
    }
    async savePeerIdentity(identifier, identityKey) {
        setBounded(this.peerIdentities, MAX_PEER_IDENTITIES, identifier, copy(identityKey), (key) => this.noteEviction('peerIdentity', key));
    }
    async loadSenderKeyState(stateKey) {
        const state = this.senderKeyStates.get(stateKey);
        return state ? copySenderKeyState(state) : undefined;
    }
    async saveSenderKeyState(stateKey, state) {
        setBounded(this.senderKeyStates, MAX_SENDER_KEY_STATES, stateKey, copySenderKeyState(state), (key) => this.noteEviction('senderKey', key));
    }
}
exports.InMemorySignalStore = InMemorySignalStore;
//# sourceMappingURL=memory-store.js.map