"use strict";
// Engine-backed SignalProvider (L3).
//
// A real signal engine (GPL-3.0, see NOTICE) is connected behind the
// SignalProvider contract through the narrow typings in engine-api.ts.
// Every engine error is wrapped in a structured SignalError before it
// can cross this boundary — raw dependency errors never leak.
//
// The installed engine covers identity, pre-keys and the 1:1 double
// ratchet, but ships no group sender-key API at all. The group half of
// the contract is therefore implemented in this file on top of the
// engine's own curve/crypto primitives, following the sender-key
// design: a per-sender symmetric chain (message key = HMAC(chain,0x01),
// next chain = HMAC(chain,0x02)), AES-256-CBC under keys derived from
// the message key, and a curve signature over header+ciphertext from
// the sender's signing key. Distribution messages and group ciphertext
// framing are this layer's own JSON envelope (version field `v: 1`).
Object.defineProperty(exports, "__esModule", { value: true });
exports.EngineSignalProvider = exports.parsePeerId = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const engine_api_js_1 = require("./engine-api.js");
const memory_store_js_1 = require("./memory-store.js");
const MAX_REGISTRATION_ID = 0x3fff;
const MAX_KEY_ID = 0x7fffffff;
const MAX_PRE_KEY_COUNT = 1_000;
const INITIAL_SIGNED_PRE_KEY_ID = 1;
const INITIAL_PRE_KEY_START_ID = 1;
const INITIAL_PRE_KEY_COUNT = 30;
const MAX_GROUP_ID_LENGTH = 256;
const MAX_SKIPPED_MESSAGE_KEYS = 200;
const MAX_CHAIN_JUMP = 1_000;
/**
 * Bound on one serialised signal operation and on the identity
 * bootstrap (HB-577): the same 30s default the per-chat locks and
 * the handshake use elsewhere in this tree. A host store call that
 * never settles must surface as `signal/lock-timeout`, not wedge a
 * chain (or the whole provider, via the bootstrap memo) forever.
 */
const DEFAULT_OPERATION_TIMEOUT_MS = 30_000;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isBytes = (value) => value instanceof Uint8Array;
const isIntegerInRange = (value, min, max) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
/** Engine public keys are 33 bytes: a 0x05 type prefix plus 32 key bytes. */
const isPublicKey = (value) => isBytes(value) && value.byteLength === 33 && value[0] === 0x05;
const describe = (err) => (err instanceof Error ? err.message : String(err));
function invalidBundle(reason) {
    throw new errors_js_1.SignalError('invalid-bundle', `peer pre-key bundle is invalid: ${reason}`);
}
function invalidGroupCiphertext(reason) {
    throw new errors_js_1.SignalError('invalid-ciphertext', `group ciphertext is invalid: ${reason}`);
}
/**
 * Peer address format for this layer: `<name>` or `<name>.<device>`,
 * where name is 1–64 chars of [A-Za-z0-9_-] and device is an integer
 * 0–255. A missing device means device 1 (the primary device). The
 * normalized form handed to the engine is always `name.device`.
 */
const PEER_ID_PATTERN = /^([A-Za-z0-9_-]{1,64})(?:\.(\d{1,3}))?$/;
const parsePeerId = (peerId) => {
    if (typeof peerId !== 'string') {
        throw new errors_js_1.SignalError('invalid-peer-id', 'peerId must be a string in the form "name" or "name.device"', {
            peerId: String(peerId)
        });
    }
    const match = PEER_ID_PATTERN.exec(peerId);
    if (!match) {
        throw new errors_js_1.SignalError('invalid-peer-id', `peerId "${peerId}" is not a valid protocol address (expected "name" or "name.device")`, { peerId });
    }
    const name = match[1];
    const deviceId = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 255) {
        throw new errors_js_1.SignalError('invalid-peer-id', `peerId "${peerId}" has an out-of-range device id`, { peerId });
    }
    return { name, deviceId, address: `${name}.${deviceId}` };
};
exports.parsePeerId = parsePeerId;
/**
 * Canonical key for peer trust records: the engine's storage calls
 * hand the trust check the bare peer name on the outgoing and cipher
 * paths but the fully qualified `name.device` form on the incoming
 * pre-key path, so keying pins by the verbatim identifier would pin
 * one peer twice and enforce trust inconsistently per direction
 * (HB-550). Every identifier is normalised to the canonical
 * `name.device` form before a pin is read or written.
 *
 * An identifier that already carries a device suffix is used as-is.
 * A bare name is ambiguous on its own — it belongs to whichever
 * device the current operation addresses — so it is completed with
 * the adapter's per-operation device hint (HB-612/HB-618): assuming
 * device 1 unconditionally would pin a companion device's key under
 * device 1's key, check device 1's pin against device 2's key, and
 * stage pins the commit sites (which key by the operation's full
 * `name.device` address) never find. With no hint set, a bare name
 * defaults to device 1, as in parsePeerId. Identifiers that are not
 * protocol addresses at all keep their verbatim form — the engine
 * never produces those, and rejecting them here would break its flow
 * instead of the caller's.
 */
const canonicalPeerIdentifier = (identifier, deviceHint) => {
    const match = PEER_ID_PATTERN.exec(identifier);
    if (!match)
        return identifier;
    if (match[2] !== undefined) {
        try {
            return (0, exports.parsePeerId)(identifier).address;
        }
        catch {
            return identifier;
        }
    }
    return `${match[1]}.${deviceHint ?? 1}`;
};
const validateGroupId = (groupId) => {
    if (typeof groupId !== 'string' || groupId.length === 0 || groupId.length > MAX_GROUP_ID_LENGTH) {
        throw new errors_js_1.SignalError('invalid-group-id', 'groupId must be a non-empty string of at most 256 characters', {
            groupId: String(groupId)
        });
    }
    return groupId;
};
const validatePlaintext = (value, operation) => {
    if (!isBytes(value)) {
        throw new errors_js_1.SignalError('invalid-argument', `${operation}: plaintext must be a Uint8Array`, { operation });
    }
    return value;
};
const validateCiphertextBody = (value, operation) => {
    if (!isBytes(value) || value.byteLength === 0) {
        throw new errors_js_1.SignalError('invalid-ciphertext', `${operation}: ciphertext body must be a non-empty Uint8Array`, {
            operation
        });
    }
    return value;
};
const MAX_PENDING_PEER_IDENTITIES = 10_000;
/** Adapter from our pluggable SignalStore to the engine's storage shape. */
class EngineStorageAdapter {
    store;
    ensureIdentity;
    /**
     * TOFU pins staged by isTrustedIdentity but not yet committed
     * (HB-550 facet). The engine asks the trust question in the
     * middle of building or opening a session; committing the pin at
     * that moment would let a FAILED init permanently pin an identity
     * no session was ever built with. A staged pin is visible to
     * later trust checks in the same operation, and the provider
     * commits it to the store only after the operation that asked
     * succeeds — on failure it is discarded, so a transient failure
     * never locks a peer out of a later legitimate reinstall.
     * Bounded like every other collection (invariant A); entries are
     * short-lived (one operation), so the cap is never approached in
     * practice.
     */
    pendingPeerIdentities = new Map();
    /**
     * Device of the peer the provider is currently running an engine
     * operation for (HB-612/HB-618). The engine's trust check receives
     * only a bare peer name on the outgoing/cipher paths, so the
     * provider sets this hint around each engine call and restores it
     * afterwards; the provider serialises hinted engine calls through
     * a single chain, so one hint field can never be observed by a
     * different peer's operation.
     */
    deviceHint;
    /** Set the current operation's device hint; returns the previous one. */
    setDeviceHint(deviceId) {
        const previous = this.deviceHint;
        this.deviceHint = deviceId;
        return previous;
    }
    constructor(store, ensureIdentity) {
        this.store = store;
        this.ensureIdentity = ensureIdentity;
    }
    /** Persist a staged pin after the operation that asked for it succeeded. */
    async commitPendingPeerIdentity(canonical) {
        const pending = this.pendingPeerIdentities.get(canonical);
        if (pending === undefined)
            return;
        await this.store.savePeerIdentity(canonical, new Uint8Array(pending));
        this.pendingPeerIdentities.delete(canonical);
    }
    /** Drop a staged pin without persisting it (failed operation, or resetPeer). */
    discardPendingPeerIdentity(canonical) {
        this.pendingPeerIdentities.delete(canonical);
    }
    async loadSession(id) {
        const serialized = await this.store.loadSession(id);
        if (serialized === undefined)
            return null;
        let parsed;
        try {
            parsed = JSON.parse(serialized);
        }
        catch (err) {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not valid serialized data`, {
                address: id,
                cause: describe(err)
            });
        }
        // JSON-valid is not record-valid (HB-636): a structurally
        // malformed record makes the engine's deserialiser dereference
        // unchecked fields and throw a raw TypeError, which the caller
        // then misreports as a generic decrypt/encrypt failure and —
        // because the throw precedes any session rebuild — can never
        // self-heal. Any failure here, or a result that is not a usable
        // record, is the same corruption the parse guard above reports.
        let record;
        try {
            record = engine_api_js_1.engine.SessionRecord.deserialize(parsed);
        }
        catch (err) {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record`, {
                address: id,
                cause: describe(err)
            });
        }
        if (!record || typeof record !== 'object' || typeof record.serialize !== 'function') {
            throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record`, {
                address: id,
                cause: 'deserialised session record has no serialize method'
            });
        }
        return record;
    }
    async storeSession(id, session) {
        await this.store.saveSession(id, JSON.stringify(session.serialize()));
    }
    async isTrustedIdentity(identifier, identityKey) {
        // Trust on first use: the first key seen for a peer is pinned;
        // a different key later is rejected by the engine. The pin is
        // keyed by the canonical identifier so both engine call forms
        // (bare name, name.device) share the one pin (HB-550). A first
        // key is only STAGED here — the provider commits it once the
        // session operation succeeds (HB-550 facet) — while a staged
        // pin already answers later checks within the same operation.
        const canonical = canonicalPeerIdentifier(identifier, this.deviceHint);
        const stored = await this.store.loadPeerIdentity(canonical);
        const known = stored ?? this.pendingPeerIdentities.get(canonical);
        if (known === undefined) {
            if (this.pendingPeerIdentities.size >= MAX_PENDING_PEER_IDENTITIES) {
                const oldest = this.pendingPeerIdentities.keys().next();
                if (!oldest.done)
                    this.pendingPeerIdentities.delete(oldest.value);
            }
            this.pendingPeerIdentities.set(canonical, new Uint8Array(identityKey));
            return true;
        }
        if (known.byteLength !== identityKey.byteLength)
            return false;
        return known.every((byte, index) => byte === identityKey[index]);
    }
    async loadPreKey(id) {
        const keyId = typeof id === 'string' ? Number.parseInt(id, 10) : id;
        if (!Number.isInteger(keyId))
            return undefined;
        const record = await this.store.loadPreKey(keyId);
        if (!record)
            return undefined;
        return { privKey: Buffer.from(record.keyPair.privateKey), pubKey: Buffer.from(record.keyPair.publicKey) };
    }
    async removePreKey(id) {
        await this.store.removePreKey(id);
    }
    async loadSignedPreKey(id) {
        const record = await this.store.loadSignedPreKey(id);
        if (!record) {
            throw new errors_js_1.SignalError('missing-signed-pre-key', 'no signed pre-key is stored for this identity', {
                keyId: id ?? null
            });
        }
        return { privKey: Buffer.from(record.keyPair.privateKey), pubKey: Buffer.from(record.keyPair.publicKey) };
    }
    async getOurRegistrationId() {
        const { registrationId } = await this.ensureIdentity();
        return registrationId;
    }
    async getOurIdentity() {
        const { identity } = await this.ensureIdentity();
        return { privKey: Buffer.from(identity.privateKey), pubKey: Buffer.from(identity.publicKey) };
    }
}
const encodeBase64 = (bytes) => Buffer.from(bytes).toString('base64');
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const decodeBase64Field = (value, expectedLength, field) => {
    if (typeof value !== 'string' || !BASE64_PATTERN.test(value)) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" is not valid base64`, {
            field
        });
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.byteLength !== expectedLength) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" must decode to ${expectedLength} bytes`, { field, actualLength: bytes.byteLength });
    }
    return new Uint8Array(bytes);
};
/**
 * Stored identity material comes back from a host store that may have
 * persisted damaged bytes. It is validated at the single load point so
 * a malformed key pair or an out-of-range registration id fails loudly
 * here instead of silently flowing into signatures and bundles.
 */
const assertStoredIdentity = (identity) => {
    if (!isRecord(identity) ||
        !isPublicKey(identity.publicKey) ||
        !isBytes(identity.privateKey) ||
        identity.privateKey.byteLength !== 32) {
        throw new errors_js_1.SignalError('corrupt-identity', 'stored identity key pair is malformed (expected a 33-byte prefixed public key and a 32-byte private key)');
    }
};
const assertStoredRegistrationId = (registrationId) => {
    if (!isIntegerInRange(registrationId, 0, MAX_REGISTRATION_ID)) {
        throw new errors_js_1.SignalError('corrupt-identity', `stored registration id ${String(registrationId)} is out of range`, {
            registrationId
        });
    }
};
/**
 * Same guard for sender-key states: every field the group paths are
 * about to feed into curve/HMAC primitives is shape-checked at load,
 * so damaged store data produces a structured error instead of a raw
 * TypeError from a Buffer helper or, worse, a silently wrong chain.
 */
const assertSenderKeyState = (state, stateKey) => {
    const fail = (reason) => {
        throw new errors_js_1.SignalError('corrupt-sender-key-state', `stored sender-key state "${stateKey}" is malformed: ${reason}`, {
            stateKey
        });
    };
    if (!isRecord(state))
        fail('state is not an object');
    if (!isIntegerInRange(state.keyId, 0, 0xffffffff))
        fail('keyId is out of range');
    if (!isIntegerInRange(state.iteration, 0, MAX_KEY_ID))
        fail('iteration is out of range');
    if (!isBytes(state.chainKey) || state.chainKey.byteLength !== 32)
        fail('chainKey must be 32 bytes');
    if (!isPublicKey(state.signingPublicKey))
        fail('signingPublicKey must be a 33-byte prefixed curve public key');
    if (state.signingPrivateKey !== undefined &&
        (!isBytes(state.signingPrivateKey) || state.signingPrivateKey.byteLength !== 32)) {
        fail('signingPrivateKey must be 32 bytes');
    }
    if (!Array.isArray(state.skippedMessageKeys) || state.skippedMessageKeys.length > MAX_SKIPPED_MESSAGE_KEYS) {
        fail(`skippedMessageKeys must be an array of at most ${MAX_SKIPPED_MESSAGE_KEYS} entries`);
    }
    for (const entry of state.skippedMessageKeys) {
        if (!isRecord(entry) ||
            !isIntegerInRange(entry.iteration, 0, MAX_KEY_ID) ||
            !isBytes(entry.messageKey) ||
            entry.messageKey.byteLength !== 32) {
            fail('a skipped message key entry is malformed');
        }
    }
    if (state.distributionMessage !== undefined &&
        (!isBytes(state.distributionMessage) || state.distributionMessage.byteLength === 0)) {
        fail('distributionMessage must be non-empty bytes');
    }
};
/**
 * Deep copy of a sender-key state. The SignalStore contract allows a
 * store to hand out live references to its stored objects, so the
 * group paths copy the loaded state before mutating it: chain
 * advances and skipped-key consumption must reach the store only
 * through the save that follows a successful encrypt/decrypt, never
 * by aliasing side effect when the operation then fails (HB-559).
 */
const copySenderKeyState = (state) => {
    const out = {
        keyId: state.keyId,
        iteration: state.iteration,
        chainKey: new Uint8Array(state.chainKey),
        signingPublicKey: new Uint8Array(state.signingPublicKey),
        skippedMessageKeys: state.skippedMessageKeys.map((entry) => ({
            iteration: entry.iteration,
            messageKey: new Uint8Array(entry.messageKey)
        }))
    };
    if (state.signingPrivateKey) {
        out.signingPrivateKey = new Uint8Array(state.signingPrivateKey);
    }
    if (state.distributionMessage) {
        out.distributionMessage = new Uint8Array(state.distributionMessage);
    }
    return out;
};
/**
 * Copies of key records handed back to callers (HB-559 facet): the
 * SignalStore contract allows a store to keep a saved record by
 * reference, so returning the very object that was saved would let a
 * caller mutate stored key material by mutating its result. Every
 * provider return value carrying key material or a snapshot is a
 * fresh copy — the same pattern createSignedPreKeyRaw already used.
 */
const copyPreKeyRecord = (record) => ({
    keyId: record.keyId,
    keyPair: {
        publicKey: new Uint8Array(record.keyPair.publicKey),
        privateKey: new Uint8Array(record.keyPair.privateKey)
    }
});
const copySignedPreKeyRecord = (record) => ({
    ...copyPreKeyRecord(record),
    signature: new Uint8Array(record.signature)
});
class EngineSignalProvider {
    kind = 'engine';
    store;
    storage;
    identityReady;
    /**
     * Per-key operation chains serialising load-modify-save cycles over
     * shared store state (peer sessions, sender-key chains, pre-key
     * minting). Without them, two concurrent operations on the same
     * key snapshot the same state and the later save silently rolls
     * the chain back: group sends then reuse one message key for two
     * ciphertexts, group receives resurrect already-consumed message
     * keys (replay), and concurrent pre-key mints hand out the same
     * key ids with different key material (HB-528 addendum, run-1445).
     * An entry deletes itself when its chain drains, so the map only
     * ever holds keys with work in flight — it cannot grow unboundedly.
     */
    opChains = new Map();
    /**
     * Serialises engine calls that run under a device hint
     * (HB-612/HB-618). The per-peer chains above key by address, so
     * operations for DIFFERENT peers may run concurrently — a single
     * hint field on the storage adapter would be clobbered between a
     * peer's hint-set and the engine's trust check. Hinted engine
     * calls therefore also pass through this one chain, which makes
     * the hint stable for the whole engine operation that reads it.
     * The tail never rejects, so one failed operation cannot poison
     * the next caller's hint window.
     */
    hintChain = Promise.resolve();
    /**
     * Highest one-time pre-key id this provider has minted or observed
     * in the store (HB-528 addendum facet 2). The engine deletes a
     * one-time pre-key after a successful pkmsg decrypt, so the stored
     * max can SHRINK below an id already published in an earlier
     * bundle; allocating from the stored max alone would re-mint that
     * id with different material while the old bundle is still out
     * there, and a peer building a session from the stale bundle
     * encrypts to a private key the store no longer holds. The mark
     * only ever advances. It is also persisted through the store's
     * optional high-water slot whenever a batch is minted (HB-528
     * facet 3), so a fresh instance over the same store re-seeds it
     * from the persisted value — including ids that were consumed in
     * a previous life and are no longer visible in the stored id set.
     * With a store that omits the slot the mark is in-memory only and
     * does not survive a restart; the bundled store implements it.
     */
    oneTimePreKeyHighWater = INITIAL_PRE_KEY_START_ID - 1;
    /**
     * Highest one-time pre-key id handed out through a PUBLISHING
     * entry point — the public generator or a published bundle
     * (HB-619). The bootstrap seed batch is deliberately not counted:
     * those ids are unpublished inventory, never placed in a bundle,
     * so re-minting one cannot strand a peer holding it. Ids from the
     * publishing paths, by contrast, may already be in a peer's hands;
     * re-minting one overwrites the private key a live bundle points
     * at, so the public generator refuses any range that overlaps a
     * still-stored published id at or below this mark. An id that has
     * been consumed (removed from the store by a successful decrypt)
     * may be minted again: no live bundle can still reference it.
     */
    publishedPreKeyHighWater = INITIAL_PRE_KEY_START_ID - 1;
    operationTimeoutMs;
    // The default store carries no onEvict hook by design: eviction
    // observability is a host seam, not a provider default. A host
    // that needs to know when a session or pre-key is evicted
    // constructs its own InMemorySignalStore({ onEvict }) — for
    // example forwarding into its BlackBox — and passes it here; the
    // client invents no default sink for it (no fitting client event
    // exists, and BlackBox is host-attached). The default path still
    // counts every eviction, readable via evictionCounts().
    constructor(store = new memory_store_js_1.InMemorySignalStore(), options = {}) {
        this.store = store;
        this.storage = new EngineStorageAdapter(store, () => this.ensureIdentity());
        const configured = options.operationTimeoutMs;
        this.operationTimeoutMs =
            configured !== undefined && Number.isFinite(configured) && configured > 0
                ? Math.min(Math.round(configured), MAX_TIMER_MS)
                : DEFAULT_OPERATION_TIMEOUT_MS;
    }
    /**
     * Race `operation` against the operation timeout (HB-577). The
     * underlying operation is NOT cancelled — a store call cannot be
     * un-called — so the serial chain still waits for its real
     * settlement before the next operation runs; only the caller's
     * wait is bounded, with a structured `signal/lock-timeout`. The
     * timer is cleared on settlement, so no timer outlives its call.
     */
    withOperationTimeout(operation, label) {
        let timer;
        const timeout = new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
                reject(new errors_js_1.SignalError('lock-timeout', `signal operation "${label}" did not settle within ${this.operationTimeoutMs}ms`, {
                    operation: label,
                    timeoutMs: this.operationTimeoutMs
                }));
            }, this.operationTimeoutMs);
        });
        return Promise.race([operation, timeout]).finally(() => {
            if (timer !== undefined)
                clearTimeout(timer);
        });
    }
    /**
     * Run an engine operation with the storage adapter's device hint
     * set to `deviceId`, restoring the previous hint afterwards
     * (HB-612/HB-618). The engine asks its trust question with a bare
     * peer name on the outgoing/cipher paths; the hint is what lets
     * the adapter key the staged pin by the device this operation
     * actually addresses, so staging, commit and discard all agree on
     * `name.<operation device>`.
     */
    withPeerDeviceHint(deviceId, operation) {
        const run = this.hintChain.then(async () => {
            const previous = this.storage.setDeviceHint(deviceId);
            try {
                return await operation();
            }
            finally {
                this.storage.setDeviceHint(previous);
            }
        });
        this.hintChain = run.then(() => undefined, () => undefined);
        return run;
    }
    /** Run `operation` after every previously queued operation for `key` settles. */
    serializeOp(key, operation) {
        const previous = this.opChains.get(key) ?? Promise.resolve();
        const result = previous.then(operation);
        // The stored tail never rejects, so one failed operation cannot
        // poison the chain for the next caller; the failure itself is
        // delivered through `result` only.
        const tail = result.then(() => undefined, () => undefined);
        this.opChains.set(key, tail);
        void tail.then(() => {
            if (this.opChains.get(key) === tail) {
                this.opChains.delete(key);
            }
        });
        return this.withOperationTimeout(result, `chain:${key}`);
    }
    /**
     * Raw signed pre-key creation: generate, sign with the identity key,
     * save. Shared by ensureIdentity and the public methods — it must
     * never call ensureIdentity itself, because ensureIdentity runs it
     * from inside its own memoised bootstrap promise and awaiting that
     * promise from within would deadlock.
     */
    async createSignedPreKeyRaw(identity, keyId) {
        try {
            const generated = engine_api_js_1.engine.keyhelper.generateSignedPreKey({ pubKey: Buffer.from(identity.publicKey), privKey: Buffer.from(identity.privateKey) }, keyId);
            const record = {
                keyId: generated.keyId,
                keyPair: {
                    publicKey: new Uint8Array(generated.keyPair.pubKey),
                    privateKey: new Uint8Array(generated.keyPair.privKey)
                },
                signature: new Uint8Array(generated.signature)
            };
            await this.store.saveSignedPreKey(record);
            return {
                keyId: record.keyId,
                keyPair: {
                    publicKey: new Uint8Array(record.keyPair.publicKey),
                    privateKey: new Uint8Array(record.keyPair.privateKey)
                },
                signature: new Uint8Array(record.signature)
            };
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to generate signed pre-key: ${describe(err)}`);
        }
    }
    /** Raw one-time pre-key batch creation; same no-ensureIdentity rule as above. */
    async createPreKeysRaw(startId, count) {
        const records = [];
        try {
            for (let offset = 0; offset < count; offset += 1) {
                const generated = engine_api_js_1.engine.keyhelper.generatePreKey(startId + offset);
                const record = {
                    keyId: generated.keyId,
                    keyPair: {
                        publicKey: new Uint8Array(generated.keyPair.pubKey),
                        privateKey: new Uint8Array(generated.keyPair.privKey)
                    }
                };
                await this.store.savePreKey(record);
                // The caller gets a copy, never the saved object itself
                // (HB-559 facet): with a live-reference store the two
                // would otherwise be the same record.
                records.push(copyPreKeyRecord(record));
            }
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to generate pre-keys: ${describe(err)}`);
        }
        // Every minted id counts as published, whichever entry point
        // asked for it — the high-water mark advances past the whole
        // batch so no later bundle can re-mint any of these ids. The
        // advanced mark is persisted through the store's optional slot
        // (HB-528 facet 3) so it survives a provider restart; a store
        // without the slot keeps the in-memory behaviour only.
        if (count > 0 && startId + count - 1 > this.oneTimePreKeyHighWater) {
            this.oneTimePreKeyHighWater = startId + count - 1;
            if (typeof this.store.savePreKeyHighWater === 'function') {
                await this.store.savePreKeyHighWater(this.oneTimePreKeyHighWater);
            }
        }
        return records;
    }
    /** Identity material is generated once, through the store, then reused. */
    ensureIdentity() {
        if (!this.identityReady) {
            const attempt = (async () => {
                let identity = await this.store.loadIdentity();
                if (!identity) {
                    const generated = engine_api_js_1.engine.keyhelper.generateIdentityKeyPair();
                    identity = {
                        publicKey: new Uint8Array(generated.pubKey),
                        privateKey: new Uint8Array(generated.privKey)
                    };
                    await this.store.saveIdentity(identity);
                }
                else {
                    assertStoredIdentity(identity);
                }
                let registrationId = await this.store.loadRegistrationId();
                if (registrationId !== undefined) {
                    assertStoredRegistrationId(registrationId);
                }
                if (registrationId === undefined) {
                    registrationId = engine_api_js_1.engine.keyhelper.generateRegistrationId();
                    await this.store.saveRegistrationId(registrationId);
                }
                // A fresh identity must be reachable for a first inbound
                // pre-key message: the engine's incoming-session path
                // loads our signed pre-key and fails without one, and a
                // publishable bundle needs one-time pre-keys. Bootstrap
                // both here, through the raw helpers only — the public
                // generators await this very promise.
                const signedPreKey = await this.store.loadSignedPreKey();
                if (!signedPreKey) {
                    await this.createSignedPreKeyRaw(identity, INITIAL_SIGNED_PRE_KEY_ID);
                }
                const preKeyIds = await this.store.preKeyIds();
                if (preKeyIds.length === 0) {
                    await this.createPreKeysRaw(INITIAL_PRE_KEY_START_ID, INITIAL_PRE_KEY_COUNT);
                }
                return { identity, registrationId };
            })().catch((err) => {
                throw err instanceof errors_js_1.SignalError
                    ? err
                    : new errors_js_1.SignalError('identity-failed', `failed to initialise signal identity: ${describe(err)}`);
            });
            this.identityReady = attempt;
            // A bootstrap that FAILS frees the memo so the next call
            // starts a fresh attempt — but only once the attempt has
            // actually settled, so a retry can never interleave its
            // writes with a still-running attempt.
            void attempt.then(undefined, () => {
                if (this.identityReady === attempt) {
                    this.identityReady = undefined;
                }
            });
        }
        // The caller's wait is bounded by the same operation timeout
        // (HB-577): a store call that never settles must not freeze a
        // caller behind a promise that can neither resolve nor reject,
        // so a slow attempt surfaces as `signal/lock-timeout`. The
        // timeout bounds the WAIT, not the attempt's life (HB-577
        // addendum): the attempt keeps running, the memo keeps pointing
        // at it, and a later call joins the SAME attempt instead of
        // starting a second bootstrap. The earlier claim that the
        // writes are "idempotent" was wrong — identity generation is
        // random, so a concurrent second bootstrap followed by the
        // first attempt's late saveIdentity landing left the store
        // holding identity A with a signed pre-key signed by B.
        return this.withOperationTimeout(this.identityReady, 'identity-bootstrap');
    }
    async identityKeyPair() {
        const { identity } = await this.ensureIdentity();
        return { publicKey: new Uint8Array(identity.publicKey), privateKey: new Uint8Array(identity.privateKey) };
    }
    async registrationId() {
        const { registrationId } = await this.ensureIdentity();
        return registrationId;
    }
    async generatePreKeys(startId, count) {
        if (!isIntegerInRange(startId, 0, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', 'generatePreKeys: startId must be an integer in [0, 2147483647]', {
                startId
            });
        }
        if (!isIntegerInRange(count, 1, MAX_PRE_KEY_COUNT)) {
            throw new errors_js_1.SignalError('invalid-argument', `generatePreKeys: count must be an integer in [1, ${MAX_PRE_KEY_COUNT}]`, {
                count
            });
        }
        if (startId + count - 1 > MAX_KEY_ID) {
            throw new errors_js_1.SignalError('invalid-argument', 'generatePreKeys: key id range overflows the maximum key id', {
                startId,
                count
            });
        }
        // Pre-key minting is a load-modify-save over shared store state
        // (the one-time id space): two concurrent batches must not
        // compute their start ids from the same snapshot (HB-528
        // addendum, run-1445). The 'prekeys' chain serialises all three
        // minting entry points against each other.
        return this.serializeOp('prekeys', () => this.generatePreKeysLocked(startId, count));
    }
    async generatePreKeysLocked(startId, count) {
        await this.ensureIdentity();
        // Never re-mint an already-published id whose private key is
        // still in the store (HB-619): a peer holding the earlier
        // bundle would encrypt to material this call just overwrote,
        // and its pre-key messages would fail to decrypt with no hint
        // that the cause was a local re-mint. The internal raw path
        // stays unguarded for bootstrap and bundle assembly, which
        // allocate strictly above the total high-water mark.
        if (startId <= this.publishedPreKeyHighWater) {
            const storedIds = new Set(await this.store.preKeyIds());
            const overlapEnd = Math.min(startId + count - 1, this.publishedPreKeyHighWater);
            for (let id = startId; id <= overlapEnd; id += 1) {
                if (storedIds.has(id)) {
                    throw new errors_js_1.SignalError('invalid-argument', `generatePreKeys: startId ${startId} overlaps one-time pre-key id ${id}, which was already issued and is still stored; start above the highest issued id (${this.publishedPreKeyHighWater})`, { startId, count, highWater: this.publishedPreKeyHighWater });
                }
            }
        }
        const records = await this.createPreKeysRaw(startId, count);
        if (count > 0 && startId + count - 1 > this.publishedPreKeyHighWater) {
            this.publishedPreKeyHighWater = startId + count - 1;
        }
        return records;
    }
    async generateSignedPreKey(keyId) {
        if (!isIntegerInRange(keyId, 0, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', 'generateSignedPreKey: keyId must be an integer in [0, 2147483647]', {
                keyId
            });
        }
        return this.serializeOp('prekeys', () => this.generateSignedPreKeyLocked(keyId));
    }
    async generateSignedPreKeyLocked(keyId) {
        const { identity } = await this.ensureIdentity();
        return this.createSignedPreKeyRaw(identity, keyId);
    }
    /**
     * Assemble our publishable bundle: the current signed pre-key
     * (rotated to the next key id on request) plus a fresh batch of
     * one-time pre-keys continuing after the highest stored id.
     */
    async ownPreKeyBundle(options) {
        // The whole bundle assembly is one load-modify-save unit (read
        // the stored signed pre-key, maybe rotate it, read the one-time
        // id space, mint the next batch): it runs inside the 'prekeys'
        // chain, so two concurrent bundles can never mint the same ids
        // with different material (HB-528 addendum, run-1445).
        return this.serializeOp('prekeys', () => this.ownPreKeyBundleLocked(options));
    }
    async ownPreKeyBundleLocked(options) {
        const oneTimeCount = options?.oneTimeCount;
        if (!isIntegerInRange(oneTimeCount, 0, MAX_PRE_KEY_COUNT)) {
            throw new errors_js_1.SignalError('invalid-argument', `ownPreKeyBundle: oneTimeCount must be an integer in [0, ${MAX_PRE_KEY_COUNT}]`, { oneTimeCount: oneTimeCount ?? null });
        }
        const { identity } = await this.ensureIdentity();
        let current = await this.store.loadSignedPreKey();
        if (!current) {
            // ensureIdentity bootstraps a signed pre-key, so reaching
            // this means the store lost it in between — a loud failure,
            // never a bundle with a fabricated key.
            throw new errors_js_1.SignalError('missing-signed-pre-key', 'no signed pre-key is stored for this identity');
        }
        // The bundle is published verbatim, so a damaged stored record
        // must fail here rather than ship malformed key material.
        if (!isRecord(current) ||
            !isIntegerInRange(current.keyId, 0, MAX_KEY_ID) ||
            !isRecord(current.keyPair) ||
            !isPublicKey(current.keyPair.publicKey) ||
            !isBytes(current.keyPair.privateKey) ||
            current.keyPair.privateKey.byteLength !== 32 ||
            !isBytes(current.signature) ||
            current.signature.byteLength !== 64) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record is malformed', {
                keyId: isRecord(current) ? current.keyId : null
            });
        }
        // Shape is not consistency (HB-577 addendum): a stored signed
        // pre-key whose signature does not verify against the stored
        // identity key means the two halves of the bootstrap landed
        // from different attempts, and publishing the pair would hand
        // peers a bundle every one of them rejects. Fail loudly here
        // instead of shipping the corrupt pair.
        let storedSignatureValid = false;
        try {
            storedSignatureValid = engine_api_js_1.engine.curve.verifySignature(Buffer.from(identity.publicKey), Buffer.from(current.keyPair.publicKey), Buffer.from(current.signature));
        }
        catch {
            storedSignatureValid = false;
        }
        if (!storedSignatureValid) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key signature does not verify against the stored identity key', { keyId: current.keyId });
        }
        let signedPreKeyChanged = false;
        if (options.rotateSignedPreKey) {
            const nextKeyId = current.keyId + 1;
            if (!isIntegerInRange(nextKeyId, 0, MAX_KEY_ID)) {
                throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: signed pre-key id cannot rotate past the maximum key id', {
                    keyId: current.keyId
                });
            }
            current = await this.createSignedPreKeyRaw(identity, nextKeyId);
            signedPreKeyChanged = true;
        }
        let preKeys = [];
        if (oneTimeCount > 0) {
            const ids = await this.store.preKeyIds();
            let storeMax = INITIAL_PRE_KEY_START_ID - 1;
            for (const id of ids) {
                if (id > storeMax)
                    storeMax = id;
            }
            // Never allocate from the stored max alone: the engine
            // deletes a consumed one-time key, so the stored max can
            // sit below an id already published (HB-528 addendum
            // facet 2). The mark also absorbs ids minted by other
            // entry points that this instance has observed. Ids from
            // an earlier life of this store are covered ONLY through
            // the persisted mark (HB-528 facet 3): a consumed id is
            // absent from the stored id set, so re-seeding from
            // storeMax alone cannot see it — the persisted slot is
            // what stops a fresh instance over a restored store from
            // re-minting it. With a store that omits the slot, ids
            // consumed before a restart can still be re-minted.
            if (storeMax > this.oneTimePreKeyHighWater) {
                this.oneTimePreKeyHighWater = storeMax;
            }
            if (typeof this.store.loadPreKeyHighWater === 'function') {
                const persisted = await this.store.loadPreKeyHighWater();
                if (persisted !== undefined && persisted > this.oneTimePreKeyHighWater) {
                    this.oneTimePreKeyHighWater = persisted;
                }
            }
            const startId = this.oneTimePreKeyHighWater + 1;
            // Same range guard as the public generator: minting past
            // MAX_KEY_ID would produce an id the provider's own
            // bundle validation rejects.
            if (startId + oneTimeCount - 1 > MAX_KEY_ID) {
                throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: one-time pre-key id range overflows the maximum key id', {
                    startId,
                    oneTimeCount
                });
            }
            // Raw helper, not the public generator: this body already
            // runs inside the 'prekeys' chain, and re-entering the
            // chain for the same key would wait on itself forever.
            preKeys = await this.createPreKeysRaw(startId, oneTimeCount);
            // These ids are about to be published in the returned
            // bundle, so they join the issued set the public generator
            // must never re-mint while they are live (HB-619).
            if (startId + oneTimeCount - 1 > this.publishedPreKeyHighWater) {
                this.publishedPreKeyHighWater = startId + oneTimeCount - 1;
            }
        }
        // The signed pre-key is copied on the way out (HB-559 facet):
        // `current` may be a live reference into a host store.
        return { signedPreKey: copySignedPreKeyRecord(current), preKeys, signedPreKeyChanged };
    }
    /** Full structural validation of a peer bundle before the engine sees it. */
    validateBundle(bundle) {
        const fail = invalidBundle;
        if (!isRecord(bundle))
            fail('bundle must be an object');
        const candidate = bundle;
        if (!isIntegerInRange(candidate['registrationId'], 0, MAX_REGISTRATION_ID)) {
            fail(`registrationId must be an integer in [0, ${MAX_REGISTRATION_ID}]`);
        }
        if (!isPublicKey(candidate['identityKey'])) {
            fail('identityKey must be a 33-byte prefixed curve public key');
        }
        const signedRaw = candidate['signedPreKey'];
        if (!isRecord(signedRaw))
            fail('signedPreKey must be an object');
        const signed = signedRaw;
        if (!isIntegerInRange(signed['keyId'], 0, MAX_KEY_ID))
            fail('signedPreKey.keyId is out of range');
        if (!isPublicKey(signed['publicKey']))
            fail('signedPreKey.publicKey must be a 33-byte prefixed curve public key');
        if (!isBytes(signed['signature']) || signed['signature'].byteLength !== 64) {
            fail('signedPreKey.signature must be 64 bytes');
        }
        const validated = {
            registrationId: candidate['registrationId'],
            identityKey: candidate['identityKey'],
            signedPreKey: {
                keyId: signed['keyId'],
                publicKey: signed['publicKey'],
                signature: signed['signature']
            }
        };
        const oneTimeRaw = candidate['oneTimePreKey'];
        if (oneTimeRaw !== undefined) {
            if (!isRecord(oneTimeRaw))
                fail('oneTimePreKey must be an object');
            const oneTime = oneTimeRaw;
            if (!isIntegerInRange(oneTime['keyId'], 0, MAX_KEY_ID))
                fail('oneTimePreKey.keyId is out of range');
            if (!isPublicKey(oneTime['publicKey']))
                fail('oneTimePreKey.publicKey must be a 33-byte prefixed curve public key');
            validated.oneTimePreKey = {
                keyId: oneTime['keyId'],
                publicKey: oneTime['publicKey']
            };
        }
        return validated;
    }
    async processPeerBundle(peerId, bundle) {
        const { address } = (0, exports.parsePeerId)(peerId);
        return this.serializeOp(`peer:${address}`, () => this.processPeerBundleLocked(peerId, bundle));
    }
    async processPeerBundleLocked(peerId, bundle) {
        const { name, deviceId, address } = (0, exports.parsePeerId)(peerId);
        const validated = this.validateBundle(bundle);
        // The signed pre-key signature binds the bundle's identity key
        // to its signed pre-key, and it must be verified HERE: the
        // engine's outgoing-session path invokes its curve verify
        // helper in an initialisation fast-path mode that returns true
        // without checking anything, so without this explicit call the
        // signature is never verified at all (HB-564). Calling the
        // helper without that extra argument performs the real check.
        let signatureValid = false;
        try {
            signatureValid = engine_api_js_1.engine.curve.verifySignature(Buffer.from(validated.identityKey), Buffer.from(validated.signedPreKey.publicKey), Buffer.from(validated.signedPreKey.signature));
        }
        catch {
            signatureValid = false;
        }
        if (!signatureValid) {
            invalidBundle('signedPreKey.signature does not verify against identityKey');
        }
        await this.ensureIdentity();
        try {
            const builder = new engine_api_js_1.engine.SessionBuilder(this.storage, new engine_api_js_1.engine.ProtocolAddress(name, deviceId));
            // The engine insists on Buffer instances at its boundary, so
            // contract-level Uint8Arrays are converted here and only here.
            const engineBundle = {
                registrationId: validated.registrationId,
                identityKey: Buffer.from(validated.identityKey),
                signedPreKey: {
                    keyId: validated.signedPreKey.keyId,
                    publicKey: Buffer.from(validated.signedPreKey.publicKey),
                    signature: Buffer.from(validated.signedPreKey.signature)
                }
            };
            if (validated.oneTimePreKey) {
                engineBundle.preKey = {
                    keyId: validated.oneTimePreKey.keyId,
                    publicKey: Buffer.from(validated.oneTimePreKey.publicKey)
                };
            }
            await this.withPeerDeviceHint(deviceId, () => builder.initOutgoing(engineBundle));
            // The session exists now: only now may the staged TOFU pin
            // become durable (HB-550 facet).
            await this.storage.commitPendingPeerIdentity(address);
        }
        catch (err) {
            // A failed init commits nothing: drop the staged pin so a
            // later legitimate reinstall is not locked out by it.
            this.storage.discardPendingPeerIdentity(address);
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('session-init-failed', `failed to build a session from the peer bundle: ${describe(err)}`, {
                peerId
            });
        }
    }
    /**
     * HB-570 recovery surface — see the SignalProvider contract for
     * the full semantics. Runs on the peer's serial chain so it can
     * never interleave with an in-flight bundle/decrypt for the same
     * peer.
     */
    async resetPeer(peerId) {
        const { address } = (0, exports.parsePeerId)(peerId);
        return this.serializeOp(`peer:${address}`, () => this.resetPeerLocked(address));
    }
    async resetPeerLocked(address) {
        if (typeof this.store.removeSession !== 'function' || typeof this.store.removePeerIdentity !== 'function') {
            throw new errors_js_1.SignalError('reset-unsupported', 'resetPeer: the configured signal store does not implement removeSession/removePeerIdentity, so peer recovery is unavailable', { peerId: address });
        }
        try {
            this.storage.discardPendingPeerIdentity(address);
            await this.store.removeSession(address);
            await this.store.removePeerIdentity(address);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('reset-failed', `failed to reset peer state: ${describe(err)}`, { peerId: address });
        }
    }
    cipherFor(peerId) {
        const { name, deviceId } = (0, exports.parsePeerId)(peerId);
        return new engine_api_js_1.engine.SessionCipher(this.storage, new engine_api_js_1.engine.ProtocolAddress(name, deviceId));
    }
    async encryptForPeer(peerId, plaintext) {
        const { address } = (0, exports.parsePeerId)(peerId);
        return this.serializeOp(`peer:${address}`, () => this.encryptForPeerLocked(peerId, plaintext));
    }
    async encryptForPeerLocked(peerId, plaintext) {
        const data = validatePlaintext(plaintext, 'encryptForPeer');
        await this.ensureIdentity();
        const { address, deviceId } = (0, exports.parsePeerId)(peerId);
        let result;
        try {
            result = await this.withPeerDeviceHint(deviceId, () => this.cipherFor(peerId).encrypt(Buffer.from(data)));
            await this.storage.commitPendingPeerIdentity(address);
        }
        catch (err) {
            this.storage.discardPendingPeerIdentity(address);
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('encrypt-failed', `failed to encrypt for peer: ${describe(err)}`, { peerId });
        }
        // Engine ciphertext types: 3 = pre-key message, 1 = ratchet message.
        if (result.type !== 3 && result.type !== 1) {
            throw new errors_js_1.SignalError('encrypt-failed', `engine returned an unknown ciphertext type ${result.type}`, {
                peerId
            });
        }
        const kind = result.type === 3 ? 'pkmsg' : 'msg';
        if (!isBytes(result.body)) {
            throw new errors_js_1.SignalError('encrypt-failed', 'engine returned a non-binary ciphertext body', { peerId });
        }
        return { kind, body: new Uint8Array(result.body) };
    }
    async decryptFromPeer(peerId, kind, body) {
        const { address } = (0, exports.parsePeerId)(peerId);
        return this.serializeOp(`peer:${address}`, () => this.decryptFromPeerLocked(peerId, kind, body));
    }
    async decryptFromPeerLocked(peerId, kind, body) {
        if (kind === 'skmsg') {
            throw new errors_js_1.SignalError('unsupported-kind', 'decryptFromPeer: sender-key ciphertext (skmsg) is not valid on the 1:1 path; use decryptFromGroup', { peerId });
        }
        if (kind !== 'pkmsg' && kind !== 'msg') {
            throw new errors_js_1.SignalError('unsupported-kind', `decryptFromPeer: unknown ciphertext kind "${String(kind)}"`, {
                peerId
            });
        }
        const data = validateCiphertextBody(body, 'decryptFromPeer');
        await this.ensureIdentity();
        const { address, deviceId } = (0, exports.parsePeerId)(peerId);
        try {
            const cipher = this.cipherFor(peerId);
            const plaintext = await this.withPeerDeviceHint(deviceId, () => kind === 'pkmsg'
                ? cipher.decryptPreKeyWhisperMessage(Buffer.from(data))
                : cipher.decryptWhisperMessage(Buffer.from(data)));
            // A first-contact pkmsg stages the sender's pin during
            // the engine's incoming-session build; it becomes durable
            // only now that the decrypt succeeded (HB-550 facet).
            await this.storage.commitPendingPeerIdentity(address);
            return new Uint8Array(plaintext);
        }
        catch (err) {
            this.storage.discardPendingPeerIdentity(address);
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('decrypt-failed', `failed to decrypt message from peer: ${describe(err)}`, { peerId });
        }
    }
    ownSenderKeyId(groupId) {
        return `own:${groupId}`;
    }
    peerSenderKeyId(groupId, senderAddress) {
        return `peer:${groupId}:${senderAddress}`;
    }
    encodeDistribution(state) {
        const payload = {
            v: 1,
            keyId: state.keyId,
            iteration: state.iteration,
            chainKey: encodeBase64(state.chainKey),
            signingPublicKey: encodeBase64(state.signingPublicKey)
        };
        return new TextEncoder().encode(JSON.stringify(payload));
    }
    decodeDistribution(bytes) {
        let parsed;
        try {
            parsed = JSON.parse(new TextDecoder().decode(bytes));
        }
        catch (err) {
            throw new errors_js_1.SignalError('invalid-distribution', `group distribution message is not valid data: ${describe(err)}`);
        }
        if (!isRecord(parsed) || parsed['v'] !== 1) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message has an unsupported shape or version');
        }
        if (!isIntegerInRange(parsed['keyId'], 0, 0xffffffff)) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution keyId is out of range');
        }
        if (!isIntegerInRange(parsed['iteration'], 0, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution iteration is out of range');
        }
        const chainKey = decodeBase64Field(parsed['chainKey'], 32, 'chainKey');
        const signingField = parsed['signingPublicKey'];
        if (typeof signingField !== 'string' || !BASE64_PATTERN.test(signingField)) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution signingPublicKey is not valid base64');
        }
        const signingPublicKey = new Uint8Array(Buffer.from(signingField, 'base64'));
        if (!isPublicKey(signingPublicKey)) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution signingPublicKey is not a valid curve public key');
        }
        return {
            keyId: parsed['keyId'],
            iteration: parsed['iteration'],
            chainKey,
            signingPublicKey,
            skippedMessageKeys: []
        };
    }
    async createGroupSession(groupId) {
        const group = validateGroupId(groupId);
        return this.serializeOp(`own-group:${group}`, () => this.createGroupSessionLocked(group));
    }
    async createGroupSessionLocked(group) {
        await this.ensureIdentity();
        const stateKey = this.ownSenderKeyId(group);
        const existing = await this.store.loadSenderKeyState(stateKey);
        if (existing) {
            assertSenderKeyState(existing, stateKey);
        }
        if (existing && existing.signingPrivateKey) {
            // The distribution is the one captured at creation: the
            // current state has advanced past the messages a late
            // recipient missed, so a fresh encoding would be useless
            // to them. States predating the snapshot field fall back
            // to an encoding of the loaded state.
            return {
                // A copy, never the stored snapshot itself (HB-559 facet).
                distributionMessage: new Uint8Array(existing.distributionMessage ?? this.encodeDistribution(existing)),
                keyId: existing.keyId
            };
        }
        const signing = engine_api_js_1.engine.curve.generateKeyPair();
        const state = {
            keyId: (0, node_crypto_1.randomInt)(0, 0xffffffff),
            iteration: 0,
            chainKey: new Uint8Array((0, node_crypto_1.randomBytes)(32)),
            signingPublicKey: new Uint8Array(signing.pubKey),
            signingPrivateKey: new Uint8Array(signing.privKey),
            skippedMessageKeys: []
        };
        state.distributionMessage = this.encodeDistribution(state);
        await this.store.saveSenderKeyState(stateKey, state);
        // A copy, never the saved snapshot object itself (HB-559 facet).
        return { distributionMessage: new Uint8Array(state.distributionMessage), keyId: state.keyId };
    }
    async processGroupDistribution(groupId, senderId, distributionMessage) {
        const group = validateGroupId(groupId);
        const sender = (0, exports.parsePeerId)(senderId);
        return this.serializeOp(`peer-group:${group}:${sender.address}`, () => this.processGroupDistributionLocked(group, senderId, distributionMessage));
    }
    async processGroupDistributionLocked(group, senderId, distributionMessage) {
        const sender = (0, exports.parsePeerId)(senderId);
        if (!isBytes(distributionMessage) || distributionMessage.byteLength === 0) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message must be a non-empty Uint8Array');
        }
        const state = this.decodeDistribution(distributionMessage);
        const stateKey = this.peerSenderKeyId(group, sender.address);
        const existing = await this.store.loadSenderKeyState(stateKey);
        if (existing) {
            assertSenderKeyState(existing, stateKey);
            if (existing.keyId === state.keyId) {
                // One key id, one signing identity: a different signing
                // key under the same id is a forgery attempt, not a
                // rotation — rotations carry a fresh key id.
                if (existing.signingPublicKey.byteLength !== state.signingPublicKey.byteLength ||
                    !existing.signingPublicKey.every((byte, index) => byte === state.signingPublicKey[index])) {
                    throw new errors_js_1.SignalError('distribution-mismatch', 'group distribution reuses an existing sender key id with a different signing key', { groupId: group, senderId });
                }
                // A distribution older than the stored chain is a
                // rollback: the chain only moves forward.
                if (state.iteration < existing.iteration) {
                    throw new errors_js_1.SignalError('distribution-stale', 'group distribution iteration is behind the stored chain', {
                        groupId: group,
                        senderId,
                        iteration: state.iteration
                    });
                }
                // Same key, same signer, iteration at or ahead: a
                // re-delivery of the current chain. Accept it.
            }
            // A different keyId from the same sender is a rotation and
            // replaces the chain. That is only safe because the caller
            // guarantees the channel: distributions reach this method
            // solely after decryption from the sender's authenticated
            // 1:1 session (MessagesService rejects a distribution that
            // arrives in the clear and never passes it here).
        }
        await this.store.saveSenderKeyState(stateKey, state);
    }
    /** One sender-key chain step: message key for the current position, then advance. */
    stepChain(chainKey) {
        const key = Buffer.from(chainKey);
        return {
            messageKey: engine_api_js_1.engine.crypto.calculateMAC(key, Buffer.from([0x01])),
            nextChainKey: engine_api_js_1.engine.crypto.calculateMAC(key, Buffer.from([0x02]))
        };
    }
    messageKeysFor(messageKey) {
        const derived = engine_api_js_1.engine.crypto.deriveSecrets(messageKey, Buffer.alloc(32), Buffer.from('WhisperMessageKeys'));
        const cipherKey = derived[0];
        const ivSource = derived[2];
        if (!cipherKey || !ivSource) {
            throw new errors_js_1.SignalError('group-crypto-failed', 'engine key derivation returned an incomplete result');
        }
        return { cipherKey, iv: Buffer.from(ivSource.subarray(0, 16)) };
    }
    async encryptForGroup(groupId, plaintext) {
        const group = validateGroupId(groupId);
        return this.serializeOp(`own-group:${group}`, () => this.encryptForGroupLocked(group, plaintext));
    }
    async encryptForGroupLocked(group, plaintext) {
        const data = validatePlaintext(plaintext, 'encryptForGroup');
        const stateKey = this.ownSenderKeyId(group);
        const loaded = await this.store.loadSenderKeyState(stateKey);
        if (loaded) {
            assertSenderKeyState(loaded, stateKey);
        }
        // Copy before mutating (HB-559): the chain advance below must
        // not leak into a live-reference store if the encrypt or its
        // save then throws.
        const state = loaded ? copySenderKeyState(loaded) : undefined;
        if (!state || !state.signingPrivateKey) {
            throw new errors_js_1.SignalError('no-sender-key', 'encryptForGroup: no sender-key state exists for this group; call createGroupSession first', { groupId: group });
        }
        try {
            const iteration = state.iteration;
            const { messageKey, nextChainKey } = this.stepChain(state.chainKey);
            const { cipherKey, iv } = this.messageKeysFor(messageKey);
            const ciphertext = engine_api_js_1.engine.crypto.encrypt(cipherKey, Buffer.from(data), iv);
            const header = Buffer.alloc(8);
            header.writeUInt32BE(state.keyId, 0);
            header.writeUInt32BE(iteration, 4);
            const signature = engine_api_js_1.engine.curve.calculateSignature(Buffer.from(state.signingPrivateKey), Buffer.concat([header, ciphertext]));
            state.chainKey = new Uint8Array(nextChainKey);
            state.iteration = iteration + 1;
            await this.store.saveSenderKeyState(stateKey, state);
            const envelope = {
                v: 1,
                keyId: state.keyId,
                iteration,
                ciphertext: encodeBase64(ciphertext),
                signature: encodeBase64(signature)
            };
            return new TextEncoder().encode(JSON.stringify(envelope));
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('group-encrypt-failed', `failed to encrypt for group: ${describe(err)}`, {
                groupId: group
            });
        }
    }
    decodeGroupMessage(body) {
        const fail = invalidGroupCiphertext;
        let parsed;
        try {
            parsed = JSON.parse(new TextDecoder().decode(body));
        }
        catch {
            fail('not valid group ciphertext data');
        }
        if (!isRecord(parsed) || parsed['v'] !== 1)
            fail('unsupported shape or version');
        const record = parsed;
        if (!isIntegerInRange(record['keyId'], 0, 0xffffffff))
            fail('keyId is out of range');
        if (!isIntegerInRange(record['iteration'], 0, MAX_KEY_ID))
            fail('iteration is out of range');
        const ciphertextField = record['ciphertext'];
        const signatureField = record['signature'];
        if (typeof ciphertextField !== 'string' || !BASE64_PATTERN.test(ciphertextField))
            fail('ciphertext is not base64');
        if (typeof signatureField !== 'string' || !BASE64_PATTERN.test(signatureField))
            fail('signature is not base64');
        const ciphertext = new Uint8Array(Buffer.from(ciphertextField, 'base64'));
        const signature = new Uint8Array(Buffer.from(signatureField, 'base64'));
        if (ciphertext.byteLength === 0)
            fail('ciphertext is empty');
        if (signature.byteLength !== 64)
            fail('signature must be 64 bytes');
        return {
            keyId: record['keyId'],
            iteration: record['iteration'],
            ciphertext,
            signature
        };
    }
    async decryptFromGroup(groupId, senderId, body) {
        const group = validateGroupId(groupId);
        const sender = (0, exports.parsePeerId)(senderId);
        return this.serializeOp(`peer-group:${group}:${sender.address}`, () => this.decryptFromGroupLocked(group, senderId, body));
    }
    async decryptFromGroupLocked(group, senderId, body) {
        const sender = (0, exports.parsePeerId)(senderId);
        const data = validateCiphertextBody(body, 'decryptFromGroup');
        const envelope = this.decodeGroupMessage(data);
        const stateKey = this.peerSenderKeyId(group, sender.address);
        const loaded = await this.store.loadSenderKeyState(stateKey);
        if (loaded) {
            assertSenderKeyState(loaded, stateKey);
        }
        if (!loaded) {
            throw new errors_js_1.SignalError('no-sender-key', 'decryptFromGroup: no sender-key state for this sender in this group; process their distribution message first', { groupId: group, senderId });
        }
        // Copy before mutating (HB-559): the skipped-key splice and
        // chain advance below run before the decrypt, and a failed
        // decrypt throws without saving — with a live-reference store
        // the in-place mutations would already have consumed the key,
        // making the genuine message unretryable.
        const state = copySenderKeyState(loaded);
        if (envelope.keyId !== state.keyId) {
            throw new errors_js_1.SignalError('decrypt-failed', 'group ciphertext was made under a different sender key than the stored one', {
                groupId: group,
                senderId
            });
        }
        try {
            const header = Buffer.alloc(8);
            header.writeUInt32BE(envelope.keyId, 0);
            header.writeUInt32BE(envelope.iteration, 4);
            const signed = Buffer.concat([header, Buffer.from(envelope.ciphertext)]);
            if (!engine_api_js_1.engine.curve.verifySignature(Buffer.from(state.signingPublicKey), signed, Buffer.from(envelope.signature))) {
                throw new errors_js_1.SignalError('decrypt-failed', 'group ciphertext signature does not verify', {
                    groupId: group,
                    senderId
                });
            }
            let messageKey;
            const skippedIndex = state.skippedMessageKeys.findIndex((entry) => entry.iteration === envelope.iteration);
            if (skippedIndex >= 0) {
                const skipped = state.skippedMessageKeys[skippedIndex];
                messageKey = Buffer.from(skipped.messageKey);
                state.skippedMessageKeys.splice(skippedIndex, 1);
            }
            else if (envelope.iteration < state.iteration) {
                throw new errors_js_1.SignalError('decrypt-failed', 'group ciphertext iteration was already consumed', {
                    groupId: group,
                    senderId,
                    iteration: envelope.iteration
                });
            }
            else {
                if (envelope.iteration - state.iteration > MAX_CHAIN_JUMP) {
                    throw new errors_js_1.SignalError('decrypt-failed', 'group ciphertext iteration is too far ahead of the stored chain', {
                        groupId: group,
                        senderId,
                        iteration: envelope.iteration
                    });
                }
                let chainKey = state.chainKey;
                let derived;
                for (let at = state.iteration; at <= envelope.iteration; at += 1) {
                    derived = this.stepChain(chainKey);
                    if (at < envelope.iteration) {
                        state.skippedMessageKeys.push({ iteration: at, messageKey: new Uint8Array(derived.messageKey) });
                        while (state.skippedMessageKeys.length > MAX_SKIPPED_MESSAGE_KEYS) {
                            state.skippedMessageKeys.shift();
                        }
                    }
                    chainKey = new Uint8Array(derived.nextChainKey);
                }
                if (!derived) {
                    throw new errors_js_1.SignalError('decrypt-failed', 'could not derive a message key for the group ciphertext');
                }
                messageKey = derived.messageKey;
                state.chainKey = chainKey;
                state.iteration = envelope.iteration + 1;
            }
            const { cipherKey, iv } = this.messageKeysFor(messageKey);
            const plaintext = engine_api_js_1.engine.crypto.decrypt(cipherKey, Buffer.from(envelope.ciphertext), iv);
            await this.store.saveSenderKeyState(stateKey, state);
            return new Uint8Array(plaintext);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('decrypt-failed', `failed to decrypt group message: ${describe(err)}`, {
                groupId: group,
                senderId
            });
        }
    }
}
exports.EngineSignalProvider = EngineSignalProvider;
//# sourceMappingURL=engine-provider.js.map