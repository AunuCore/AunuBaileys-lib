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
const node_async_hooks_1 = require("node:async_hooks");
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const proto_js_1 = require("../kernel/session/proto.js");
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
/** Enumeration caps mirroring the bundled store (HB-982 addendum 6). */
const MAX_PRE_KEY_ID_ENUMERATION = 10_000;
const MAX_SIGNED_PRE_KEY_ID_ENUMERATION = 1_000;
/** Load-side session-record budgets (HB-1025 addendum 2). */
const MAX_SESSION_ENTRIES_PER_RECORD = 128;
const MAX_CHAINS_PER_SESSION_ENTRY = 256;
const MAX_MESSAGE_KEYS_PER_CHAIN_LOAD = 2_000;
const MAX_CHAIN_JUMP = 1_000;
/**
 * How many receiving chains one stored 1:1 session entry may hold
 * (HB-1025). Every direction switch is a ratchet step that adds a
 * receiving chain, and the engine only closes the previous one
 * (its key material is deleted) without ever removing it, so an
 * alternating conversation grew the stored record by ~105 bytes
 * per round forever — loaded, shape-checked and re-serialised
 * whole on every message, until the auth-state value cap refused
 * the save outright. Sixty-four direction switches is far beyond
 * any plausible redelivery lag for a delayed message, while the
 * retained chains cost only a few kilobytes per peer record.
 * Chains that can still decrypt something — the current receiving
 * chain and any chain holding skipped message keys — are kept
 * ahead of empty closed chains inside this budget (see
 * pruneSerializedReceivingChains), so the cap bounds the record
 * without shortening the delayed-message window that matters.
 */
const MAX_RECEIVING_CHAINS_PER_SESSION = 64;
/**
 * How many replaced sender-key ids are remembered per
 * (group, sender) state key (HB-695 addendum 3): the retired list
 * is the only thing standing between a delayed backlog
 * distribution and a rollback onto an abandoned chain, so it must
 * outlast any plausible rotation burst — a sender reinstalling
 * nine times in a row already overflowed the original eight, and
 * the ninth rotation forgot the first id permanently, in memory
 * AND in the persisted slot. Sixty-four stays small next to the
 * 1_000 state-key budget of the maps holding the lists, so the
 * total footprint stays bounded (invariant A).
 */
const MAX_RETIRED_SENDER_KEY_IDS = 64;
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
/**
 * True byte length via the prototype getter (HB-1004 addendum 66):
 * an own-property `byteLength` can shadow the accessor and claim
 * 33 for a 100_000-byte array, so every exact-length validation in
 * this file measures through the intrinsic getter — the validated
 * length is the length a copy would actually carry.
 */
const uint8ArrayByteLengthGetter = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'byteLength')?.get;
const byteLengthOf = (value) => uint8ArrayByteLengthGetter ? uint8ArrayByteLengthGetter.call(value) : value.length;
const isIntegerInRange = (value, min, max) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
/** Engine public keys are 33 bytes: a 0x05 type prefix plus 32 key bytes. */
const isPublicKey = (value) => isBytes(value) && byteLengthOf(value) === 33 && value[0] === 0x05;
const describe = (err) => (err instanceof Error ? err.message : String(err));
/**
 * Yield to the macrotask queue (HB-864 addendum 1). A long scan
 * over a store whose reads resolve synchronously never yields on
 * its own — every await continues on a microtask — so timers
 * (including this provider's own operation timeout) starve for
 * the scan's whole duration. The timer is one-shot and fires
 * immediately, so it owns itself and leaves nothing to dispose.
 */
const yieldToEventLoop = () => new Promise((resolve) => {
    setTimeout(resolve, 0);
});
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
/**
 * Bound an identifier echoed into an error (HB-982 addendum 16):
 * a peer-supplied million-character id must not become a
 * million-character error message/context the host then logs.
 */
const truncateIdentifier = (value) => (value.length > 128 ? `${value.slice(0, 128)}…` : value);
const parsePeerId = (peerId) => {
    if (typeof peerId !== 'string') {
        throw new errors_js_1.SignalError('invalid-peer-id', 'peerId must be a string in the form "name" or "name.device"', {
            peerId: truncateIdentifier(String(peerId))
        });
    }
    // HB-982 addendum 16: length cap BEFORE the regex scan — the
    // longest valid peerId is 64 + 1 + 3 characters.
    const match = peerId.length <= 68 ? PEER_ID_PATTERN.exec(peerId) : null;
    if (!match) {
        throw new errors_js_1.SignalError('invalid-peer-id', `peerId "${truncateIdentifier(peerId)}" is not a valid protocol address (expected "name" or "name.device")`, { peerId: truncateIdentifier(peerId) });
    }
    const name = match[1];
    const deviceId = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 255) {
        throw new errors_js_1.SignalError('invalid-peer-id', `peerId "${truncateIdentifier(peerId)}" has an out-of-range device id`, {
            peerId: truncateIdentifier(peerId)
        });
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
    // HB-1018 addendum 8: a whitespace-only (or whitespace-bearing)
    // groupId names no group — it used to open a ghost group chain.
    // HB-1018 addendum 23: C0/DEL control characters are equally
    // ghost identifiers. HB-982 addendum 16: the length cap runs
    // before trim/regex scans and the echoed id is truncated.
    if (typeof groupId !== 'string' ||
        groupId.length > MAX_GROUP_ID_LENGTH ||
        groupId.trim().length === 0 ||
        /[\s\u0000-\u001f\u007f]/.test(groupId)) {
        throw new errors_js_1.SignalError('invalid-group-id', 'groupId must be a non-empty string of at most 256 characters', {
            groupId: truncateIdentifier(String(groupId))
        });
    }
    return groupId;
};
const validatePlaintext = (value, operation) => {
    if (!isBytes(value)) {
        throw new errors_js_1.SignalError('invalid-argument', `${operation}: plaintext must be a Uint8Array`, { operation });
    }
    // HB-1004 addendum 6: copy at the call boundary. The locked
    // body reads the plaintext after queueing and identity/store
    // awaits, so handing it the caller's live array let a mutation
    // after the call change what was encrypted.
    return new Uint8Array(value);
};
const validateCiphertextBody = (value, operation) => {
    if (!isBytes(value) || byteLengthOf(value) === 0) {
        throw new errors_js_1.SignalError('invalid-ciphertext', `${operation}: ciphertext body must be a non-empty Uint8Array`, {
            operation
        });
    }
    // HB-1004 addendum 48: copy at the call boundary, mirroring
    // validatePlaintext. The locked body reads the ciphertext
    // after queueing, so handing it the caller's live array let a
    // mutation after the call (body.fill(0)) turn a genuine
    // message into invalid-ciphertext.
    return new Uint8Array(value);
};
const MAX_PENDING_PEER_IDENTITIES = 10_000;
/**
 * Prune closed receiving chains from a serialised 1:1 session
 * record before it is stored (HB-1025), in place on the fresh
 * object serialize() (or JSON.parse) just produced — the engine's
 * live record is never touched, and the next load reads the
 * pruned record back. Per session entry, receiving chains
 * (chainType 2) above MAX_RECEIVING_CHAINS_PER_SESSION are
 * dropped oldest-first, except that retention inside the budget
 * is by decrypt value, not pure recency:
 *
 * - the chain keyed by currentRatchet.lastRemoteEphemeralKey and
 *   any receiving chain still holding chain-key material (the
 *   open chain; in an archived entry, its frozen last chain) are
 *   always kept — dropping one would break the live ratchet;
 * - closed chains still holding skipped message keys are kept
 *   next, newest first: they are the only way a delayed
 *   out-of-order message on that chain can still decrypt, so an
 *   old chain with a skipped key outranks a newer empty one;
 * - empty closed chains fill the rest of the budget, newest
 *   first. They decrypt nothing; they only let the decrypt
 *   pre-checks recognise a replayed old message as consumed
 *   instead of fresh, which is worth a bounded window, not
 *   unbounded growth.
 *
 * Sending chains (chainType 1) are never pruned: the engine
 * already deletes the old sending chain at each ratchet step, so
 * at most one exists per entry. Chain order in the serialised
 * map is insertion order — receiving chains are added once and
 * never re-added, so map order is oldest-to-newest; a record
 * written by another writer with a different order still ends up
 * bounded, with the value-based retention above protecting the
 * chains that matter. Any shape surprise leaves the record
 * verbatim: the load-time shape guard owns refusing corrupt
 * records, and pruning must never break a store the engine
 * asked for.
 */
const pruneSerializedReceivingChains = (serialized) => {
    if (!isRecord(serialized) || !isRecord(serialized['_sessions']))
        return serialized;
    for (const entry of Object.values(serialized['_sessions'])) {
        if (!isRecord(entry) || !isRecord(entry['_chains']))
            continue;
        const chains = entry['_chains'];
        // HB-1025 addendum 1: skipped message keys inside ONE
        // receiving chain were never pruned — a sparse peer (jump
        // 2000, send only the last) stacked ~1999 keys per message
        // forever. Keep the highest counters, the same 200 budget
        // the group path uses; older skipped keys are the least
        // likely to still be redelivered.
        for (const chain of Object.values(chains)) {
            if (!isRecord(chain) || chain['chainType'] !== 2 || !isRecord(chain['messageKeys']))
                continue;
            const counters = Object.keys(chain['messageKeys']);
            if (counters.length <= MAX_SKIPPED_MESSAGE_KEYS)
                continue;
            counters.sort((a, b) => Number(b) - Number(a));
            for (const counter of counters.slice(MAX_SKIPPED_MESSAGE_KEYS)) {
                delete chain['messageKeys'][counter];
            }
        }
        const receiving = Object.entries(chains).filter((entryPair) => isRecord(entryPair[1]) && entryPair[1]['chainType'] === 2);
        if (receiving.length <= MAX_RECEIVING_CHAINS_PER_SESSION)
            continue;
        const ratchet = isRecord(entry['currentRatchet']) ? entry['currentRatchet'] : undefined;
        const lastRemote = ratchet?.['lastRemoteEphemeralKey'];
        const keep = new Set();
        const holdsSkippedKeys = (chain) => isRecord(chain['messageKeys']) && Object.keys(chain['messageKeys']).length > 0;
        const holdsKeyMaterial = (chain) => isRecord(chain['chainKey']) &&
            typeof chain['chainKey']['key'] === 'string' &&
            chain['chainKey']['key'].length > 0;
        // Always-kept chains first, even if they alone were to
        // exceed the budget: correctness of the live ratchet
        // outranks the cap, and in a record the engine produced
        // there is at most one of each kind per entry.
        for (const [chainId, chain] of receiving) {
            if (isRecord(chain) && (chainId === lastRemote || holdsKeyMaterial(chain)))
                keep.add(chainId);
        }
        // Then skipped-key chains, then empty closed chains,
        // newest first in both passes, until the budget is full.
        for (const wantSkipped of [true, false]) {
            for (let index = receiving.length - 1; index >= 0 && keep.size < MAX_RECEIVING_CHAINS_PER_SESSION; index--) {
                const pair = receiving[index];
                if (keep.has(pair[0]) || !isRecord(pair[1]))
                    continue;
                if (holdsSkippedKeys(pair[1]) === wantSkipped)
                    keep.add(pair[0]);
            }
        }
        for (const [chainId] of receiving) {
            if (!keep.has(chainId))
                delete chains[chainId];
        }
    }
    return serialized;
};
/**
 * The one serialisation every stored 1:1 session record goes
 * through (HB-1025): prune, then stringify. The store-failure
 * capture in DeviceHintStorageView uses this too, so a retried
 * write can never resurrect the unpruned record.
 */
const serializeSessionRecordForStore = (session) => JSON.stringify(pruneSerializedReceivingChains(session.serialize()));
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
        let serialized;
        try {
            serialized = await this.store.loadSession(id);
        }
        catch (err) {
            // A host store that throws on the read is an
            // infrastructure failure (HB-660 addendum 6): surface
            // it as signal/store-failed, which the message layer
            // does not count toward session escalation — folding
            // it into a decrypt failure would punish a healthy
            // session for a store flake. A record that loads fine
            // but does not parse keeps the corrupt-session
            // diagnosis below.
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the stored session: ${describe(err)}`, {
                address: id
            });
        }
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
        // A record can also deserialize CLEANLY while carrying
        // wrong-typed or truncated fields the deserialiser copied
        // through unchecked (HB-636 addenda 2–13): the combined
        // shape guard refuses those here, with the same code,
        // instead of letting each surface later as a generic
        // per-operation failure.
        assertSessionRecordShape(record, id);
        return record;
    }
    async storeSession(id, session) {
        await this.store.saveSession(id, serializeSessionRecordForStore(session));
    }
    async isTrustedIdentity(identifier, identityKey) {
        // Direct calls carry no operation device, so a bare name
        // defaults to device 1 (canonicalPeerIdentifier). Engine
        // paths always go through DeviceHintStorageView (HB-719),
        // which binds the operation's device explicitly.
        return this.isTrustedIdentityWithHint(identifier, identityKey, undefined);
    }
    /**
     * The trust check bound to one operation's device (HB-719):
     * the engine asks with a bare peer name, and the device it
     * belongs to must be supplied by the caller, never read from a
     * shared mutable field — a concurrent operation for another
     * device would otherwise clobber the hint mid-flight.
     */
    async isTrustedIdentityWithHint(identifier, identityKey, deviceHint) {
        // Trust on first use: the first key seen for a peer is pinned;
        // a different key later is rejected by the engine. The pin is
        // keyed by the canonical identifier so both engine call forms
        // (bare name, name.device) share the one pin (HB-550). A first
        // key is only STAGED here — the provider commits it once the
        // session operation succeeds (HB-550 facet) — while a staged
        // pin already answers later checks within the same operation.
        const canonical = canonicalPeerIdentifier(identifier, deviceHint);
        let stored;
        try {
            stored = await this.store.loadPeerIdentity(canonical);
        }
        catch (err) {
            // A trust-check READ that fails is a store failure,
            // not a trust verdict and not a decrypt failure
            // (HB-660 addendum 5): the SignalError propagates
            // through the engine untouched on both the
            // provider-driven ratchet path — where the decrypt
            // has already succeeded by the time the engine asks —
            // and the engine-driven pre-key path, so neither
            // reports it as signal/decrypt-failed or counts it
            // toward session escalation. No pin is staged on a
            // guess: without the stored record there is no
            // verdict to give, and the delivery that hit the
            // flake is recoverable by redelivery once the store
            // answers again — the session record is only stored
            // after this check passes.
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the peer identity for the trust check: ${describe(err)}`, {
                peerId: canonical
            });
        }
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
        if (byteLengthOf(known) !== byteLengthOf(identityKey))
            return false;
        return known.every((byte, index) => byte === identityKey[index]);
    }
    async loadPreKey(id) {
        const keyId = typeof id === 'string' ? Number.parseInt(id, 10) : id;
        if (!Number.isInteger(keyId))
            return undefined;
        let record;
        try {
            record = await this.store.loadPreKey(keyId);
        }
        catch (err) {
            // Host store throw on the read: an infrastructure
            // failure, reported as signal/store-failed
            // (HB-660 addendum 6) — never folded into the
            // decrypt failure the engine caller would
            // otherwise misreport it as.
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the stored pre-key: ${describe(err)}`, { keyId });
        }
        if (!record)
            return undefined;
        // The record is shape-validated before its key pair is
        // dereferenced (HB-800 addendum 1): a malformed record
        // must fail with the corrupt-record diagnosis, not a
        // raw TypeError inside the engine's session build.
        const snapshot = assertStoredPreKey(record);
        // HB-1017: shape is not identity — a record whose keyId
        // differs from the requested id is a different key than
        // the one the peer named, and handing its private half to
        // the session build fails as an unexplained MAC error.
        if (snapshot.keyId !== keyId) {
            throw new errors_js_1.SignalError('corrupt-pre-key', 'stored pre-key record keyId does not match the requested id', {
                keyId: snapshot.keyId,
                requestedKeyId: keyId
            });
        }
        return { privKey: Buffer.from(snapshot.keyPair.privateKey), pubKey: Buffer.from(snapshot.keyPair.publicKey) };
    }
    async removePreKey(id) {
        await this.store.removePreKey(id);
    }
    async loadSignedPreKey(id) {
        let record;
        try {
            record = await this.store.loadSignedPreKey(id);
        }
        catch (err) {
            // Host store throw on the read: an infrastructure
            // failure, reported as signal/store-failed
            // (HB-660 addendum 6). A record that is simply
            // absent keeps the missing-signed-pre-key
            // diagnosis below.
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the stored signed pre-key: ${describe(err)}`, {
                keyId: id ?? null
            });
        }
        if (!record) {
            throw new errors_js_1.SignalError('missing-signed-pre-key', 'no signed pre-key is stored for this identity', {
                keyId: id ?? null
            });
        }
        // The record is shape-validated before its key pair is
        // dereferenced (HB-800 addendum 1): a malformed record
        // must fail with the corrupt-record diagnosis, not a
        // raw TypeError inside the engine's session build.
        const snapshot = assertStoredSignedPreKey(record);
        // HB-1017: when a specific id was requested, a record
        // naming a different id is corrupt, not a substitute —
        // the peer's envelope was built against the requested
        // key. An id-less load asks for the current record,
        // whatever id it carries.
        if (id !== undefined && snapshot.keyId !== id) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record keyId does not match the requested id', { keyId: snapshot.keyId, requestedKeyId: id });
        }
        return { privKey: Buffer.from(snapshot.keyPair.privateKey), pubKey: Buffer.from(snapshot.keyPair.publicKey) };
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
/**
 * A per-operation view of the shared storage adapter (HB-719): the
 * engine's trust question arrives with a bare peer name, so the
 * device it belongs to travels WITH the cipher/builder that asks it,
 * never in one shared mutable field on the adapter. A shared field
 * lets a concurrent operation for another device clobber the hint in
 * both directions — a slow predecessor overwrites the successor's
 * hint before the successor's trust check, and the predecessor's
 * restore clears the successor's hint mid-flight — so the trust check
 * consults the wrong device's TOFU pin. Every method delegates to
 * the shared adapter except the trust check, which is bound to this
 * operation's device; staged pins still land in the shared adapter's
 * map, so the provider's commit/discard sites (keyed by the
 * operation's full address) keep working unchanged. The view is
 * created fresh per engine call and never escapes the operation.
 *
 * The same per-operation view also carries the pkmsg capture sinks
 * (HB-660 addenda 2 and 3): the engine's atomic pkmsg decrypt stores
 * the session and then removes the one-time pre-key inside one call,
 * so a store failure in either step would otherwise surface as a
 * decrypt failure. The sinks let the provider capture both, return
 * the plaintext, and drain the writes afterwards.
 */
class DeviceHintStorageView {
    shared;
    deviceHint;
    sinks;
    constructor(shared, deviceHint, sinks) {
        this.shared = shared;
        this.deviceHint = deviceHint;
        this.sinks = sinks;
    }
    // Set when a session store failed inside this operation's engine
    // call (HB-660 addendum 3). While it is set, a one-time pre-key
    // removal is DEFERRED, not run: the session was not persisted,
    // so deleting the key would strand the message permanently —
    // the key is the only way back for a redelivery.
    storeSessionFailed = false;
    loadSession(id) {
        return this.shared.loadSession(id);
    }
    async storeSession(id, session) {
        try {
            return await this.shared.storeSession(id, session);
        }
        catch (err) {
            // A session-record write that fails INSIDE the engine's
            // atomic pkmsg decrypt (HB-660 addendum 3) must not fail
            // the decrypt: the session is never stored and the
            // one-time pre-key is intact, so a redelivery rebuilds
            // from the pre-key and recovers — the only harm is the
            // report. When the cipher's operation registered a
            // capture sink (pkmsg decrypt only), record the failure
            // with the exact bytes the engine tried to store and
            // return success; the provider retries the write and
            // surfaces it as signal/store-failed. Without a sink
            // the failure throws exactly as before.
            if (this.sinks?.onStoreSessionFailed === undefined)
                throw err;
            let payload;
            try {
                payload = serializeSessionRecordForStore(session);
            }
            catch {
                // The record itself cannot be serialised: there is
                // no faithful retry payload, so do not capture —
                // the original failure propagates as before.
                throw err;
            }
            this.storeSessionFailed = true;
            try {
                this.sinks.onStoreSessionFailed(id, payload, err);
            }
            catch {
                // The sink is the provider's own capture list; it must
                // never take a won plaintext back.
            }
        }
    }
    isTrustedIdentity(identifier, identityKey, _direction) {
        return this.shared.isTrustedIdentityWithHint(identifier, identityKey, this.deviceHint);
    }
    loadPreKey(id) {
        return this.shared.loadPreKey(id);
    }
    async removePreKey(id) {
        if (this.storeSessionFailed) {
            // The session store failed earlier in this same engine
            // call (HB-660 addendum 3): the session was NOT
            // persisted, so deleting the one-time pre-key now would
            // strand the message permanently — the key is the only
            // way back for a redelivery. Defer the removal instead:
            // the provider retries the store first and only removes
            // the key once the session is durably stored. Report
            // the deferral when a sink is registered; without one
            // the removal is still skipped — deleting here could
            // never be safe while the store is failing.
            try {
                this.sinks?.onPreKeyRemovalDeferred?.(id);
            }
            catch {
                // The sink is the provider's own capture list; it must
                // never take a won plaintext back.
            }
            return;
        }
        try {
            return await this.shared.removePreKey(id);
        }
        catch (err) {
            // A one-time pre-key removal that fails AFTER a successful
            // pkmsg decrypt (HB-660 addendum 2) must not fail the
            // decrypt: the plaintext is already won and the session
            // already stored, so throwing here discards the message
            // and strands it permanently — a byte-identical redelivery
            // can never decrypt again. When the cipher's operation
            // registered a capture sink (pkmsg decrypt only), report
            // the failure there and return success; the provider
            // retries the removal and surfaces it as
            // signal/store-failed. Without a sink the failure throws
            // exactly as before.
            if (this.sinks?.onRemovePreKeyFailed === undefined)
                throw err;
            try {
                this.sinks.onRemovePreKeyFailed(id, err);
            }
            catch {
                // The sink is the provider's own capture list; it must
                // never take a won plaintext back.
            }
        }
    }
    loadSignedPreKey(id) {
        return this.shared.loadSignedPreKey(id);
    }
    getOurRegistrationId() {
        return this.shared.getOurRegistrationId();
    }
    getOurIdentity() {
        return this.shared.getOurIdentity();
    }
}
const encodeBase64 = (bytes) => Buffer.from(bytes).toString('base64');
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const decodeBase64Field = (value, expectedLength, field) => {
    // HB-982 addendum 7: the exact decoded length is known, so the
    // longest legitimate encoding is known too — reject longer
    // fields before regex-scanning/decoding megabytes per stanza.
    if (typeof value === 'string' && value.length > Math.ceil(expectedLength / 3) * 4) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" exceeds the maximum encoded length for ${expectedLength} bytes`, { field });
    }
    if (typeof value !== 'string' || !BASE64_PATTERN.test(value)) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" is not valid base64`, {
            field
        });
    }
    const bytes = Buffer.from(value, 'base64');
    if (byteLengthOf(bytes) !== expectedLength) {
        throw new errors_js_1.SignalError('invalid-distribution', `group distribution field "${field}" must decode to ${expectedLength} bytes`, { field, actualLength: byteLengthOf(bytes) });
    }
    return new Uint8Array(bytes);
};
/**
 * Pair consistency probe (HB-936 addendum 3): shape alone cannot
 * tell that a stored private key is not the pair of the stored
 * public key — the record publishes cleanly and only the peer's
 * first decrypt fails, far from the corrupt slot. Prove the pair
 * by signing a fixed probe and verifying it under the public key,
 * the same probe the sender-key signing pair already uses
 * (HB-936 addendum 1). Callers run the shape guard first, so both
 * arguments are known to be well-formed bytes.
 */
const isKeyPairConsistent = (publicKey, privateKey) => {
    try {
        const probe = new TextEncoder().encode('stored key pair consistency probe');
        const signature = engine_api_js_1.engine.curve.calculateSignature(Buffer.from(privateKey), Buffer.from(probe));
        return engine_api_js_1.engine.curve.verifySignature(Buffer.from(publicKey), Buffer.from(probe), Buffer.from(signature));
    }
    catch {
        return false;
    }
};
/**
 * Stored identity material comes back from a host store that may have
 * persisted damaged bytes. It is validated at the single load point so
 * a malformed key pair or an out-of-range registration id fails loudly
 * here instead of silently flowing into signatures and bundles.
 */
const assertStoredIdentity = (identity) => {
    // HB-1004 addendum 43: each field is read exactly once into a
    // local. The shape check used to read `privateKey` twice (the
    // bytes check, then `byteLength`), so a host object whose
    // getter changed between reads escaped as a raw TypeError
    // instead of the structured corrupt-identity error, and every
    // caller re-read the fields again after validation. The
    // returned snapshot is the validated value; callers use it,
    // never the original object.
    const publicKey = isRecord(identity) ? identity.publicKey : undefined;
    const privateKey = isRecord(identity) ? identity.privateKey : undefined;
    if (!isPublicKey(publicKey) ||
        !isBytes(privateKey) ||
        byteLengthOf(privateKey) !== 32 ||
        !isKeyPairConsistent(publicKey, privateKey)) {
        throw new errors_js_1.SignalError('corrupt-identity', 'stored identity key pair is malformed (expected a 33-byte prefixed public key and its matching 32-byte private key)');
    }
    return { publicKey: new Uint8Array(publicKey), privateKey: new Uint8Array(privateKey) };
};
const assertStoredRegistrationId = (registrationId) => {
    if (!isIntegerInRange(registrationId, 0, MAX_REGISTRATION_ID)) {
        throw new errors_js_1.SignalError('corrupt-identity', `stored registration id ${String(registrationId)} is out of range`, {
            registrationId
        });
    }
    return registrationId;
};
/**
 * Shape guard for a one-time pre-key record loaded from a host
 * store (HB-800 addendum 1): the engine storage adapter hands the
 * record's key pair straight to the engine's session build, so a
 * damaged record — missing key pair, a private key stored as a
 * string — must fail here with a structured error instead of a raw
 * TypeError the caller then misreports as a decrypt failure.
 */
const assertStoredPreKey = (record) => {
    // HB-1004 addendum 24: read every field exactly once and
    // return the validated snapshot (bytes copied). Callers used
    // to re-read `record.keyPair` after this guard, so a changing
    // getter handed the engine a pair that was never validated.
    const keyId = isRecord(record) ? record.keyId : undefined;
    const keyPair = isRecord(record) ? record.keyPair : undefined;
    const publicKey = isRecord(keyPair) ? keyPair.publicKey : undefined;
    const privateKey = isRecord(keyPair) ? keyPair.privateKey : undefined;
    if (!isIntegerInRange(keyId, 0, MAX_KEY_ID) ||
        !isPublicKey(publicKey) ||
        !isBytes(privateKey) ||
        byteLengthOf(privateKey) !== 32 ||
        !isKeyPairConsistent(publicKey, privateKey)) {
        throw new errors_js_1.SignalError('corrupt-pre-key', 'stored pre-key record is malformed', {
            keyId: typeof keyId === 'number' ? keyId : null
        });
    }
    return {
        keyId,
        keyPair: { publicKey: new Uint8Array(publicKey), privateKey: new Uint8Array(privateKey) }
    };
};
/**
 * Shape guard for a signed pre-key record loaded from a host store,
 * shared by every path that consumes one (HB-800): the record is key
 * material a bundle will publish verbatim or a caller will trust, so
 * a damaged record — missing key pair, missing signature, wrong byte
 * lengths — must fail here with a structured error instead of
 * surfacing as a raw TypeError from the copy helpers or, worse,
 * being handed back as if it were valid.
 */
const assertStoredSignedPreKey = (record) => {
    // Each field is read once into a local (HB-1004 addendum 43):
    // validation and the error context must describe the same
    // values, and a getter that changes between reads must not
    // turn the guard itself into a raw TypeError.
    const keyId = isRecord(record) ? record.keyId : undefined;
    const keyPair = isRecord(record) ? record.keyPair : undefined;
    const publicKey = isRecord(keyPair) ? keyPair.publicKey : undefined;
    const privateKey = isRecord(keyPair) ? keyPair.privateKey : undefined;
    const signature = isRecord(record) ? record.signature : undefined;
    if (
    // HB-870 addendum 2: id 0 is corrupt in a STORED record
    // too, not only at mint and bundle-validation time — a
    // migrated or hand-written record with keyId 0 used to be
    // published verbatim by ownPreKeyBundle, and every peer
    // then rejected the bundle (or the pkmsg built from it)
    // with no retry receipt. The range matches the mint and
    // peer-bundle ranges: [1, MAX_KEY_ID].
    !isIntegerInRange(keyId, 1, MAX_KEY_ID) ||
        !isPublicKey(publicKey) ||
        !isBytes(privateKey) ||
        byteLengthOf(privateKey) !== 32 ||
        !isBytes(signature) ||
        byteLengthOf(signature) !== 64) {
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record is malformed', {
            keyId: typeof keyId === 'number' ? keyId : null
        });
    }
    // HB-936 addendum 3: the identity signature over the public
    // key proves nothing about the private half — a mismatched
    // private key published a bundle peers accepted and then
    // could never decrypt against.
    if (!isKeyPairConsistent(publicKey, privateKey)) {
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key private key is not the pair of its public key', {
            keyId: keyId
        });
    }
    // HB-1004 addendum 24: return the validated snapshot (bytes
    // copied) so signature verification and the caller's copy
    // describe the exact values this guard approved — never a
    // re-read of the stored object.
    return {
        keyId: keyId,
        keyPair: {
            publicKey: new Uint8Array(publicKey),
            privateKey: new Uint8Array(privateKey)
        },
        signature: new Uint8Array(signature)
    };
};
/**
 * One-read snapshot of a stored signed pre-key record (HB-1004
 * addendum 43): the rotation paths validated `current.keyId`
 * through the shape guard and then read it AGAIN to compute the
 * next id, so a record whose keyId getter changed between the
 * reads rotated onto an id that overwrote a live record. Every
 * field is read exactly once here; a malformed record snapshots
 * into the same malformed shape, so the guard still refuses it
 * with its structured error instead of this helper throwing raw.
 */
const snapshotSignedPreKeyRecord = (record) => {
    if (!isRecord(record))
        return record;
    const keyPair = record.keyPair;
    return {
        keyId: record.keyId,
        keyPair: (isRecord(keyPair)
            ? { publicKey: keyPair.publicKey, privateKey: keyPair.privateKey }
            : keyPair),
        signature: record.signature
    };
};
/**
 * Consistency companion to the shape guard (HB-577 addendum): a
 * stored signed pre-key whose signature does not verify against
 * the CURRENT stored identity is a corrupt pair — the two halves
 * landed from different bootstrap attempts — and every path that
 * hands the record out must refuse it, not only the bundle path:
 * publishing the pair hands peers a bundle every one of them
 * rejects. Runs after the shape guard, so the fields it reads are
 * known to be well-formed bytes.
 */
const assertStoredSignedPreKeySignature = (record, identity) => {
    // One read per field (HB-1004 addendum 24): the verified
    // values and the error context must be the same read.
    const keyId = isRecord(record) ? record.keyId : undefined;
    const keyPair = isRecord(record) ? record.keyPair : undefined;
    const publicKey = isRecord(keyPair) ? keyPair.publicKey : undefined;
    const signature = isRecord(record) ? record.signature : undefined;
    const identityPublicKey = isRecord(identity) ? identity.publicKey : undefined;
    let valid = false;
    try {
        valid =
            isBytes(identityPublicKey) &&
                isBytes(publicKey) &&
                isBytes(signature) &&
                engine_api_js_1.engine.curve.verifySignature(Buffer.from(identityPublicKey), Buffer.from(publicKey), Buffer.from(signature));
    }
    catch {
        valid = false;
    }
    if (!valid) {
        throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key signature does not verify against the stored identity key', { keyId: typeof keyId === 'number' ? keyId : null });
    }
};
/** Largest counter value the wire formats carry (an unsigned 32-bit field). */
const MAX_WIRE_COUNTER = 0xffffffff;
/**
 * A ratchet counter as the engine itself writes it: a fresh chain
 * starts at -1 (and previousCounter is -1 before the first ratchet
 * step), so -1 is a legitimate stored value; anything below that,
 * non-integral, or past the 32-bit wire field is not.
 */
const isWireCounter = (value) => typeof value === 'number' && Number.isInteger(value) && value >= -1 && value <= MAX_WIRE_COUNTER;
/**
 * Load-time shape guard for a deserialised 1:1 session record
 * (HB-636 addenda 2–13, one combined guard in the HB-800 pattern):
 * SessionRecord.deserialize copies most fields through unchecked,
 * so a JSON-valid record can carry a string `closed` flag, a string
 * or out-of-range chain counter, truncated key material, a baseKey
 * that does not match its session-map key, an open entry with no
 * chains, or chain types swapped against their keys — and every
 * one of those surfaced later as a generic encrypt/decrypt failure
 * (or, for the baseKey mismatch, a rollback that resurrected a
 * consumed message key). Each is refused here, at load, as the
 * same `signal/corrupt-session` the parse guard reports.
 *
 * `indexInfo.used` / `indexInfo.created` are deliberately NOT
 * type-checked: string values there are proven benign (the engine
 * only compares them for ordering), so refusing them would regress
 * records that work today.
 */
const assertSessionRecordShape = (record, id) => {
    const fail = (reason) => {
        throw new errors_js_1.SignalError('corrupt-session', `stored session for ${id} is not a usable session record: ${reason}`, {
            address: id,
            cause: reason
        });
    };
    const rec = (value, reason) => {
        if (!isRecord(value))
            fail(reason);
        return value;
    };
    const sessions = rec(record.sessions, 'session map is missing');
    // HB-636 addendum 16: an empty session map slipped past this
    // guard (the entry loop never runs) and encrypt then failed
    // with the generic encrypt-failed, indistinguishable from
    // having no session at all. A stored record holding no
    // sessions is corrupt, like every other shape refused here.
    if (Object.keys(sessions).length === 0) {
        fail('session map is empty');
    }
    // HB-1025 addendum 2: count caps at LOAD, not only prune at
    // save — a read-only path (peerSessionInfo) never prunes, and
    // a record with thousands of entries/chains was iterated
    // whole on every operation. Budgets sit well above what the
    // save-side prune retains (64 receiving chains + sending).
    if (Object.keys(sessions).length > MAX_SESSION_ENTRIES_PER_RECORD) {
        fail('session map holds too many entries');
    }
    for (const [mapKey, entryRaw] of Object.entries(sessions)) {
        const entry = rec(entryRaw, 'a session entry is not an object');
        if (entry['registrationId'] !== undefined && !isIntegerInRange(entry['registrationId'], 0, MAX_REGISTRATION_ID)) {
            fail('a session entry registrationId is out of range');
        }
        const indexInfo = rec(entry['indexInfo'], 'a session entry indexInfo is missing');
        if (!isPublicKey(indexInfo['baseKey']))
            fail('a session entry baseKey is not a 33-byte prefixed public key');
        const baseKey = indexInfo['baseKey'];
        // The map key IS the baseKey (SessionRecord.setSession keys
        // entries by it): a mismatch means the entry does not belong
        // under this key, and session-restore logic keyed on the map
        // would roll the wrong entry back (HB-636 addendum 5).
        if (!Buffer.from(mapKey, 'base64').equals(Buffer.from(baseKey))) {
            fail('a session entry baseKey does not match its session map key');
        }
        const closed = indexInfo['closed'];
        if (typeof closed !== 'number' || !Number.isFinite(closed) || (closed !== -1 && closed < 0)) {
            fail('a session entry closed flag is not a valid timestamp or -1');
        }
        if (!isPublicKey(indexInfo['remoteIdentityKey'])) {
            fail('a session entry remoteIdentityKey is not a 33-byte prefixed public key');
        }
        const ratchet = rec(entry['currentRatchet'], 'a session entry currentRatchet is missing');
        if (!isBytes(ratchet['rootKey']) || byteLengthOf(ratchet['rootKey']) !== 32) {
            fail('a session entry rootKey is not 32 bytes');
        }
        const ephemeral = rec(ratchet['ephemeralKeyPair'], 'a session entry ephemeralKeyPair is missing');
        if (!isPublicKey(ephemeral['pubKey']))
            fail('a session entry ephemeral pubKey is not a 33-byte prefixed public key');
        if (!isBytes(ephemeral['privKey']) || byteLengthOf(ephemeral['privKey']) !== 32) {
            fail('a session entry ephemeral privKey is not 32 bytes');
        }
        if (!isWireCounter(ratchet['previousCounter']))
            fail('a session entry previousCounter is out of range');
        // HB-636 addendum 15: the pending pre-key block drives the
        // pkmsg header verbatim at encrypt time, but deserialize
        // copies its ids unchecked and only base64-decodes the base
        // key — a string/missing signedKeyId or a truncated baseKey
        // loaded cleanly, encrypt "succeeded", and the peer rejected
        // the pkmsg. Refuse the corrupt record here, at load.
        const pendingPreKey = entry['pendingPreKey'];
        if (pendingPreKey !== undefined) {
            const pending = rec(pendingPreKey, 'a session entry pendingPreKey is not an object');
            if (!isPublicKey(pending['baseKey'])) {
                fail('a session entry pendingPreKey baseKey is not a 33-byte prefixed public key');
            }
            if (!isIntegerInRange(pending['signedKeyId'], 1, MAX_KEY_ID)) {
                fail('a session entry pendingPreKey signedKeyId is out of range');
            }
            if (pending['preKeyId'] !== undefined && !isIntegerInRange(pending['preKeyId'], 1, MAX_KEY_ID)) {
                fail('a session entry pendingPreKey preKeyId is out of range');
            }
        }
        const chains = rec(entry['_chains'], 'a session entry chain map is missing');
        if (Object.keys(chains).length > MAX_CHAINS_PER_SESSION_ENTRY) {
            fail('a session entry holds too many chains');
        }
        if (closed === -1 && Object.keys(chains).length === 0) {
            fail('an open session entry holds no chains');
        }
        const ownPubKey = ephemeral['pubKey'];
        const lastRemote = ratchet['lastRemoteEphemeralKey'];
        for (const [chainKeyText, chainRaw] of Object.entries(chains)) {
            const chain = rec(chainRaw, 'a chain entry is not an object');
            const chainType = chain['chainType'];
            if (chainType !== 1 && chainType !== 2)
                fail('a chain type is not 1 (sending) or 2 (receiving)');
            const chainKeyBytes = Buffer.from(chainKeyText, 'base64');
            if (!isPublicKey(chainKeyBytes))
                fail('a chain key is not a 33-byte prefixed public key');
            // Chain-type/key consistency: the chain keyed by OUR
            // current ephemeral key is the sending chain by
            // construction, and a chain keyed by the last remote
            // ephemeral key is a receiving chain — a swapped type
            // (HB-636 addendum 11) contradicts one of these.
            if (chainKeyBytes.equals(Buffer.from(ownPubKey)) && chainType !== 1) {
                fail('the chain keyed by our ephemeral key is not marked as a sending chain');
            }
            if (isBytes(lastRemote) && byteLengthOf(lastRemote) === 33 && chainKeyBytes.equals(Buffer.from(lastRemote)) && chainType !== 2) {
                fail('the chain keyed by the last remote ephemeral key is not marked as a receiving chain');
            }
            const chainKey = rec(chain['chainKey'], 'a chain key record is missing');
            if (!isWireCounter(chainKey['counter']))
                fail('a chain counter is out of range');
            const keyMaterial = chainKey['key'];
            if (keyMaterial !== undefined && keyMaterial !== null && keyMaterial !== false) {
                if (!isBytes(keyMaterial) || byteLengthOf(keyMaterial) !== 32) {
                    fail('a chain key is not 32 bytes');
                }
            }
            const messageKeys = rec(chain['messageKeys'], 'a chain message key map is missing');
            if (Object.keys(messageKeys).length > MAX_MESSAGE_KEYS_PER_CHAIN_LOAD) {
                fail('a chain holds too many skipped message keys');
            }
            for (const messageKey of Object.values(messageKeys)) {
                if (!isBytes(messageKey) || byteLengthOf(messageKey) !== 32) {
                    fail('a stored message key is not 32 bytes');
                }
            }
        }
    }
};
/**
 * Parse a sender-key distribution envelope (the wire/store shape
 * produced by encodeDistribution). Shared by the receive path and
 * by the sender-key state guard (HB-936): a stored snapshot that
 * does not parse through this exact function is not a distribution
 * a peer could ever accept.
 */
const parseDistributionEnvelope = (bytes) => {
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
    // HB-751: iteration == MAX_KEY_ID is rejected, not merely
    // out-of-range values — a chain parked at MAX can never
    // advance, because the first decrypt past it would persist
    // MAX + 1, a value the state loader itself refuses, bricking
    // the (group, sender) chain with no in-API recovery.
    if (!isIntegerInRange(parsed['iteration'], 0, MAX_KEY_ID - 1)) {
        throw new errors_js_1.SignalError('invalid-distribution', 'group distribution iteration is out of range');
    }
    const chainKey = decodeBase64Field(parsed['chainKey'], 32, 'chainKey');
    const signingField = parsed['signingPublicKey'];
    // HB-982 addendum 7: 33 bytes encode to at most 44 chars.
    if (typeof signingField !== 'string' || signingField.length > 44 || !BASE64_PATTERN.test(signingField)) {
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
};
/**
 * Same guard for sender-key states: every field the group paths are
 * about to feed into curve/HMAC primitives is shape-checked at load,
 * so damaged store data produces a structured error instead of a raw
 * TypeError from a Buffer helper or, worse, a silently wrong chain.
 * Shape is not consistency (HB-936 addenda 1-2): the distribution
 * snapshot must belong to this state, the signing private key must
 * be the pair of the public key, and skipped message keys must be
 * unique and behind the chain. Returns the validated one-read
 * snapshot (HB-1004 addendum 43); callers use it, never the stored
 * object they loaded.
 */
const assertSenderKeyState = (state, stateKey) => {
    const fail = (reason) => {
        throw new errors_js_1.SignalError('corrupt-sender-key-state', `stored sender-key state "${stateKey}" is malformed: ${reason}`, {
            stateKey
        });
    };
    if (!isRecord(state))
        fail('state is not an object');
    // HB-1004 addendum 43: every field is read exactly once into a
    // local and the validated snapshot is RETURNED for the caller
    // to use. Callers used to re-read `existing.signingPublicKey`,
    // `existing.skippedMessageKeys`, `existing.keyId` and
    // `existing.signingPrivateKey` after this guard, so a stored
    // object whose getters changed between reads escaped as a raw
    // TypeError, retired the wrong sender-key id (reopening the
    // rollback guard), or minted over a live own state.
    const keyId = state.keyId;
    const iteration = state.iteration;
    const chainKey = state.chainKey;
    const signingPublicKey = state.signingPublicKey;
    const signingPrivateKey = state.signingPrivateKey;
    const skippedRaw = state.skippedMessageKeys;
    const distributionMessage = state.distributionMessage;
    if (!isIntegerInRange(keyId, 0, 0xffffffff))
        fail('keyId is out of range');
    if (!isIntegerInRange(iteration, 0, MAX_KEY_ID))
        fail('iteration is out of range');
    if (!isBytes(chainKey) || byteLengthOf(chainKey) !== 32)
        fail('chainKey must be 32 bytes');
    if (!isPublicKey(signingPublicKey))
        fail('signingPublicKey must be a 33-byte prefixed curve public key');
    if (signingPrivateKey !== undefined && (!isBytes(signingPrivateKey) || byteLengthOf(signingPrivateKey) !== 32)) {
        fail('signingPrivateKey must be 32 bytes');
    }
    if (!Array.isArray(skippedRaw) || skippedRaw.length > MAX_SKIPPED_MESSAGE_KEYS) {
        fail(`skippedMessageKeys must be an array of at most ${MAX_SKIPPED_MESSAGE_KEYS} entries`);
    }
    // The guards above have proven these shapes; name the proven
    // types once for the consistency checks and snapshot below.
    const validKeyId = keyId;
    const validIteration = iteration;
    const validChainKey = chainKey;
    const validSigningPublicKey = signingPublicKey;
    const validSigningPrivateKey = signingPrivateKey;
    const validDistributionMessage = distributionMessage;
    const skippedMessageKeys = [];
    const skippedIterations = new Set();
    // HB-982 addendum 6: count while iterating — a hostile array
    // whose length claims 1 while its iterator yields 100_000
    // entries must hit the cap at entry 201, not after the walk.
    for (const entry of skippedRaw) {
        if (skippedMessageKeys.length >= MAX_SKIPPED_MESSAGE_KEYS) {
            fail(`skippedMessageKeys must be an array of at most ${MAX_SKIPPED_MESSAGE_KEYS} entries`);
        }
        const entryIteration = isRecord(entry) ? entry.iteration : undefined;
        const entryMessageKey = isRecord(entry) ? entry.messageKey : undefined;
        if (!isIntegerInRange(entryIteration, 0, MAX_KEY_ID) || !isBytes(entryMessageKey) || byteLengthOf(entryMessageKey) !== 32) {
            fail('a skipped message key entry is malformed');
        }
        // HB-936 addendum 1: two entries for one iteration let the
        // same group ciphertext decrypt twice — consumption splices
        // a single entry, so the duplicate resurrects the message
        // key the first decrypt already spent.
        const validEntryIteration = entryIteration;
        const validEntryMessageKey = entryMessageKey;
        if (skippedIterations.has(validEntryIteration)) {
            fail('skippedMessageKeys holds two entries for one iteration');
        }
        skippedIterations.add(validEntryIteration);
        // HB-936 addendum 2: a skipped entry at or ahead of the
        // chain iteration is equally a replay hole — the skipped
        // arm decrypts it without advancing the chain, and the
        // chain arm then derives the same message key again for
        // the redelivery. Production only ever buffers skipped
        // keys BEHIND the chain position.
        if (validEntryIteration >= validIteration) {
            fail('a skipped message key entry is not behind the chain iteration');
        }
        skippedMessageKeys.push({ iteration: validEntryIteration, messageKey: new Uint8Array(validEntryMessageKey) });
    }
    if (validDistributionMessage !== undefined) {
        if (!isBytes(validDistributionMessage) || byteLengthOf(validDistributionMessage) === 0) {
            fail('distributionMessage must be non-empty bytes');
        }
        // HB-936: a non-empty snapshot is not enough — garbage bytes
        // passed this guard, were handed back verbatim by
        // createGroupSession, and every peer rejected them, so group
        // onboarding stayed dead until a rotation. The snapshot must
        // parse as the same v:1 distribution envelope the receive
        // path accepts.
        let snapshot;
        try {
            snapshot = parseDistributionEnvelope(validDistributionMessage);
        }
        catch {
            fail('distributionMessage is not a valid distribution envelope');
        }
        if (snapshot === undefined)
            fail('distributionMessage is not a valid distribution envelope');
        const validSnapshot = snapshot;
        // HB-936 addendum 1: parseable is still not consistent. A
        // snapshot captured from a DIFFERENT chain (another group,
        // a pre-rotation state) parses cleanly, is handed to peers
        // verbatim, and onboards them onto a chain this state will
        // never encrypt under — group onboarding dead until a
        // rotation, exactly the HB-936 failure one level up. The
        // snapshot's key id and signing key must be THIS state's;
        // its iteration and chain key legitimately lag behind.
        if (validSnapshot.keyId !== validKeyId ||
            byteLengthOf(validSnapshot.signingPublicKey) !== byteLengthOf(validSigningPublicKey) ||
            !validSnapshot.signingPublicKey.every((byte, index) => byte === validSigningPublicKey[index])) {
            fail('distributionMessage does not belong to this sender-key state');
        }
        // HB-936 addendum 4: keyId/signing agreement is still not
        // ancestry. A snapshot whose chainKey/iteration came from
        // another chain (partial restore, corrupt slot) onboarded
        // peers onto a chain this state never encrypts under, and
        // re-processing the same snapshot could not heal it. The
        // snapshot may lag, never lead; within one chain-jump
        // budget its chainKey must step forward onto this state's
        // chainKey. A larger lag is accepted unverified: stepping
        // an unbounded gap on every load would let a stored
        // iteration turn the guard itself into the resource sink,
        // and a genuine snapshot that old is indistinguishable
        // from a foreign one without the walk (recorded residue).
        if (validSnapshot.iteration > validIteration) {
            fail('distributionMessage iteration is ahead of this sender-key state');
        }
        const lag = validIteration - validSnapshot.iteration;
        if (lag <= MAX_CHAIN_JUMP) {
            let stepped = validSnapshot.chainKey;
            for (let step = 0; step < lag; step++) {
                stepped = engine_api_js_1.engine.crypto.calculateMAC(Buffer.from(stepped), Buffer.from([0x02]));
            }
            if (byteLengthOf(stepped) !== byteLengthOf(validChainKey) || !stepped.every((byte, index) => byte === validChainKey[index])) {
                fail('distributionMessage chainKey is not an ancestor of this sender-key state');
            }
        }
    }
    if (validSigningPrivateKey !== undefined) {
        // HB-936 addendum 1: a 32-byte private key that is not the
        // pair of signingPublicKey passed the shape check, encrypted
        // happily, and produced group ciphertext every peer rejected
        // as invalid — the sender could never tell its own stored
        // state was the broken half. Prove the pair by signing a
        // fixed probe and verifying it under the stored public key.
        let pairWhole = false;
        try {
            const probe = new TextEncoder().encode('sender-key signing pair probe');
            const signature = engine_api_js_1.engine.curve.calculateSignature(Buffer.from(validSigningPrivateKey), Buffer.from(probe));
            pairWhole = engine_api_js_1.engine.curve.verifySignature(Buffer.from(validSigningPublicKey), Buffer.from(probe), Buffer.from(signature));
        }
        catch {
            pairWhole = false;
        }
        if (!pairWhole) {
            fail('signingPrivateKey is not the pair of signingPublicKey');
        }
    }
    const snapshotState = {
        keyId: validKeyId,
        iteration: validIteration,
        chainKey: new Uint8Array(validChainKey),
        signingPublicKey: new Uint8Array(validSigningPublicKey),
        skippedMessageKeys
    };
    if (validSigningPrivateKey !== undefined) {
        snapshotState.signingPrivateKey = new Uint8Array(validSigningPrivateKey);
    }
    if (validDistributionMessage !== undefined) {
        snapshotState.distributionMessage = new Uint8Array(validDistributionMessage);
    }
    return snapshotState;
};
/**
 * Copies of key records handed back to callers (HB-559 facet): the
 * SignalStore contract allows a store to keep a saved record by
 * reference, so returning the very object that was saved would let a
 * caller mutate stored key material by mutating its result. Every
 * provider return value carrying key material or a snapshot is a
 * fresh copy — the same pattern createSignedPreKeyRaw already used.
 */
const copyPreKeyRecord = (record) => {
    // One read per field (HB-1004 addendum 24): a changing getter
    // must not splice halves of two different records together.
    const keyId = record.keyId;
    const keyPair = record.keyPair;
    const publicKey = keyPair.publicKey;
    const privateKey = keyPair.privateKey;
    return {
        keyId,
        keyPair: {
            publicKey: new Uint8Array(publicKey),
            privateKey: new Uint8Array(privateKey)
        }
    };
};
const copySignedPreKeyRecord = (record) => {
    const signature = record.signature;
    return {
        ...copyPreKeyRecord(record),
        signature: new Uint8Array(signature)
    };
};
class EngineSignalProvider {
    kind = 'engine';
    store;
    storage;
    identityReady;
    /**
     * Whether this provider instance has itself established the
     * identity it serves (a bootstrap attempt, a seed, or a reseed
     * in this process). HB-967: a seed that finds a DIVERGENT stored
     * identity on its first touch is looking at state a previous
     * life left behind mid-pairing (creds saved, signal store not —
     * or the reverse), not at an identity this instance chose, so
     * the seed heals it; once this instance has established an
     * identity, later seeds keep the fill-empty-slots discipline.
     */
    identityEstablishedInProcess = false;
    /**
     * Settles when the reseed currently in flight finishes, however
     * it finishes (Batch C 3.0.10 reseed design, HB-917 / HB-863
     * add. 1–3): `ensureIdentity` joins this promise instead of
     * serving the pre-reseed memo, so a concurrent reader or signer
     * can never observe the replaced identity once the store holds
     * the new one. Never rejects — joiners re-read the store state
     * the reseed actually left behind.
     */
    reseedInFlight;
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
     * The chain key of the operation currently executing, carried
     * across its awaits (HB-913 addendum 2): `ensureIdentity` must
     * know when it is called from INSIDE a peer-chain operation,
     * because joining an in-flight reseed from there closes a wait
     * cycle — the reseed's sweep queues its removals on that same
     * peer chain, behind the very operation waiting for the reseed.
     * Instance-owned (never module-level), per the dual-package rule.
     */
    chainContext = new node_async_hooks_1.AsyncLocalStorage();
    /**
     * Sender-key ids this provider has already replaced per
     * (group, sender) state key (HB-695). Key ids are random, so a
     * distribution carrying a retired id can only be a delayed
     * backlog copy of a chain the sender has abandoned; accepting it
     * would roll the receiver back off the live chain. Bounded to
     * the last few ids per state key and to the sender-key state
     * budget overall. The list is also persisted through the
     * store's optional retired-ids slot whenever the store offers
     * one (HB-695 addendum 2) and hydrated back on first use per
     * state key, so a provider restart over the same store does
     * not forget it; with a store that omits the slot the list is
     * in-memory only and a restart narrows the protection.
     */
    retiredSenderKeyIds = new Map();
    /** State keys whose retired list has been hydrated from the store's durable slot. */
    retiredHydrated = new Set();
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
     * optional high-water slot whenever a batch is minted through a
     * publishing entry point (HB-528 facet 3), so a fresh instance
     * over the same store re-seeds it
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
    /**
     * True when THIS instance minted the bootstrap seed batch
     * (HB-619 addendum 3): proof the store held no pre-keys when
     * the instance started, so no earlier life can have published
     * an id that is still stored — the seed range is then this
     * instance's own unpublished inventory and the slot-absent
     * floor in `generatePreKeysLocked` must not treat it as
     * previously published material.
     */
    seedPreKeysMinted = false;
    /**
     * The one-time pre-key id the last FLAGGED one-key bundle
     * handed out PER RECOVERING PEER (HB-980, addendum 1): while
     * that key is still stored it has not been consumed, so the
     * next flagged (recovery-receipt) bundle FOR THE SAME PEER
     * re-offers it instead of minting — see ownPreKeyBundleLocked.
     * The peer binding is the safety condition: re-offering one
     * key to two different peers means the second peer's pre-key
     * message fails `signal/missing-pre-key` once the first
     * consumes it (the HB-528 addendum rule the unbound reuse
     * violated). Only flagged mints are recorded, so a key a
     * publication bundle handed out is never re-offered. Bounded
     * (invariant A): at most 64 peers are remembered, oldest
     * evicted first — an evicted peer simply mints on its next
     * receipt. In-memory only, like the other marks: a fresh
     * instance mints once per peer, then reuses. A caller that
     * names no peer shares the single `undefined` slot, which is
     * why the contract requires recovery callers to name theirs.
     */
    lastBundlePreKeyByPeer = new Map();
    operationTimeoutMs;
    onStoreFailure;
    // The default store carries no onEvict hook by design: eviction
    // observability is a host seam, not a provider default. A host
    // that needs to know when a session or pre-key is evicted
    // constructs its own InMemorySignalStore({ onEvict }) — for
    // example forwarding into its BlackBox — and passes it here; the
    // client invents no default sink for it (no fitting client event
    // exists, and BlackBox is host-attached). The default path still
    // counts every eviction, readable via evictionCounts().
    constructor(store = new memory_store_js_1.InMemorySignalStore(), options = {}) {
        // HB-773: the default parameter only covers `undefined`; a
        // null (or otherwise non-object) options value would deref
        // into a raw TypeError on the reads below, without a `code`.
        if (options === null || typeof options !== 'object') {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options must be an object', {
                received: options === null ? 'null' : typeof options
            });
        }
        this.store = store;
        this.storage = new EngineStorageAdapter(store, () => this.ensureIdentity());
        const configured = options.operationTimeoutMs;
        // HB-773 addendum 1: a fractional timeout below 0.5 rounded
        // to 0, and every operation then raced a 0ms timer into
        // `signal/lock-timeout`. A positive configured value means
        // "bound the wait", never "fail instantly", so the rounded
        // value floors at 1ms.
        this.operationTimeoutMs =
            configured !== undefined && Number.isFinite(configured) && configured > 0
                ? Math.min(Math.max(1, Math.round(configured)), MAX_TIMER_MS)
                : DEFAULT_OPERATION_TIMEOUT_MS;
        const onStoreFailure = options.onStoreFailure;
        // HB-773 addendum 1: a non-function seam was accepted
        // silently and every call site swallowed the resulting
        // TypeError, so the host believed failures were being
        // reported when nothing could ever be delivered. Refuse
        // the misconfiguration at construction, like the other
        // host hooks in this tree.
        if (onStoreFailure !== undefined && typeof onStoreFailure !== 'function') {
            throw new errors_js_1.SignalError('invalid-argument', 'EngineSignalProvider options.onStoreFailure must be a function', {
                received: typeof onStoreFailure
            });
        }
        this.onStoreFailure = onStoreFailure;
    }
    /**
     * Retry a store write that failed after a successful decrypt
     * (HB-660 addendum 1) and, if it still fails, surface the
     * failure on the host seam as `signal/store-failed`. Never
     * throws: the decrypt already won its plaintext, and neither a
     * failing store nor a failing host callback may take it back.
     * The unwritten state is simply stale — a redelivery decrypts
     * against it again, exactly as if this delivery had not run.
     * Returns true when the write eventually landed, false when it
     * still fails — the caller needs that answer to decide whether
     * a write deferred on this failure (HB-660 addendum 3) may run.
     */
    /**
     * Deliver one failure to the host seam (HB-676 addendum 26):
     * the callback is documented as ignoring throws, and a host
     * seam is naturally async — a returned promise that rejects
     * must be swallowed too, or it escapes as an unhandled
     * rejection from a path that already won its plaintext. A
     * thenable whose `then` getter itself throws is treated the
     * same as a synchronous throw: ignored.
     */
    noteStoreFailure(error) {
        try {
            const returned = this.onStoreFailure?.(error);
            if (returned !== null &&
                (typeof returned === 'object' || typeof returned === 'function') &&
                typeof returned.then === 'function') {
                void Promise.resolve(returned).then(() => undefined, () => undefined);
            }
        }
        catch {
            // The plaintext won; a host callback never takes it back.
        }
    }
    async retryStoreWrite(write, firstError, context) {
        try {
            await write();
            return true;
        }
        catch {
            this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session store write failed after a successful decrypt: ${describe(firstError)}`, context));
            return false;
        }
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
     * A per-operation storage view for one engine call (HB-719):
     * the device the engine's trust check must consult travels with
     * the cipher/builder itself (DeviceHintStorageView), so concurrent
     * operations for different devices can never clobber each other.
     * This replaces withPeerDeviceHint (removed): its shared hint
     * field plus bounded wait let two hinted operations overlap and
     * read each other's device, and its global chain was the wedge
     * HB-693 had to bound in the first place — with the hint carried
     * per operation there is no chain left to wedge. Per-peer
     * serialisation still holds via serializeOp (`peer:<address>`).
     */
    storageForDevice(deviceId, sinks) {
        return new DeviceHintStorageView(this.storage, deviceId, sinks);
    }
    /**
     * Load-side validation of the one-time pre-key id space
     * (HB-625 addendum 3): a host store may hand back ids or the
     * high-water mark as strings, and the provider must reject that
     * shape HERE, before any arithmetic — a string id concatenated
     * into a start id silently re-mints published keys, and a string
     * mark blinds the re-mint guard after a restart. Store failures
     * on these slots are wrapped as structured SignalErrors
     * (HB-702), never leaked as raw host errors.
     */
    async loadValidatedPreKeyIds() {
        let raw;
        try {
            raw = await this.store.preKeyIds();
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to read the stored pre-key ids: ${describe(err)}`);
        }
        if (!Array.isArray(raw)) {
            throw new errors_js_1.SignalError('corrupt-pre-key', 'the store returned a non-array pre-key id list');
        }
        // HB-1004 addendum 36: build the returned list during
        // validation. Returning the store's live array let a
        // changing element getter poison the high-water mark with
        // a value that was never validated.
        const ids = [];
        for (const id of raw) {
            // HB-982 addendum 6: cap the enumeration itself (counted
            // during iteration), aligned with the bundled store.
            if (ids.length >= MAX_PRE_KEY_ID_ENUMERATION) {
                throw new errors_js_1.SignalError('corrupt-pre-key', 'the store returned too many pre-key ids');
            }
            if (!isIntegerInRange(id, 0, MAX_KEY_ID)) {
                throw new errors_js_1.SignalError('corrupt-pre-key', `the store returned an invalid pre-key id: ${String(id)}`, {
                    keyId: String(id)
                });
            }
            ids.push(id);
        }
        return ids;
    }
    async loadValidatedPreKeyHighWater() {
        if (typeof this.store.loadPreKeyHighWater !== 'function')
            return undefined;
        let raw;
        try {
            raw = await this.store.loadPreKeyHighWater();
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            // HB-860 addendum 1: the bundled adapter's load throws
            // `auth-state/corrupt-record` when the STORED TEXT is
            // unparseable — and both minting paths call this load
            // before any save, so wrapping it as a failure locked
            // replenishment forever: the HB-860 save-side heal
            // (treat a corrupt stored mark as absent and overwrite
            // it) could never be reached. Treat the corrupt mark as
            // absent here too: the callers seed from the stored ids
            // and the next persist overwrites the corrupt text with
            // a valid mark. Only this exact adapter code is healed —
            // a store that RETURNS a wrong-shaped value still hits
            // the validation below (HB-625 addendum 3), and every
            // other load failure keeps the HB-702 wrap.
            if (err instanceof errors_js_1.KernelError && err.code === 'auth-state/corrupt-record')
                return undefined;
            throw new errors_js_1.SignalError('prekey-failed', `failed to load the pre-key high-water mark: ${describe(err)}`);
        }
        if (raw === undefined)
            return undefined;
        if (!isIntegerInRange(raw, 0, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('corrupt-pre-key', `the stored pre-key high-water mark is invalid: ${String(raw)}`, {
                mark: String(raw)
            });
        }
        return raw;
    }
    /**
     * Load-side validation of the signed pre-key id enumeration
     * (HB-864): mirrors `loadValidatedPreKeyIds` — a host store's
     * ids are untrusted shape until checked here, and store
     * failures wrap as structured SignalErrors (HB-702). Returns
     * undefined when the store offers no enumeration, so the
     * caller can fall back to probing.
     */
    async loadValidatedSignedPreKeyIds() {
        if (typeof this.store.signedPreKeyIds !== 'function')
            return undefined;
        let raw;
        try {
            raw = await this.store.signedPreKeyIds();
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to read the stored signed pre-key ids: ${describe(err)}`);
        }
        if (!Array.isArray(raw)) {
            throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'the store returned a non-array signed pre-key id list');
        }
        // HB-1004 addendum 36: same one-pass snapshot as the
        // one-time id enumeration above — the sweep must iterate
        // the validated values, not a second read of a live array.
        const ids = [];
        for (const id of raw) {
            if (ids.length >= MAX_SIGNED_PRE_KEY_ID_ENUMERATION) {
                throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'the store returned too many signed pre-key ids');
            }
            if (!isIntegerInRange(id, 0, MAX_KEY_ID)) {
                throw new errors_js_1.SignalError('corrupt-signed-pre-key', `the store returned an invalid signed pre-key id: ${String(id)}`, {
                    keyId: String(id)
                });
            }
            ids.push(id);
        }
        return ids;
    }
    async saveValidatedPreKeyHighWater(mark) {
        if (typeof this.store.savePreKeyHighWater !== 'function')
            return;
        try {
            await this.store.savePreKeyHighWater(mark);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to persist the pre-key high-water mark: ${describe(err)}`);
        }
    }
    /**
     * Queue `operation` after every previously queued operation for
     * `key` settles and return its RAW result promise. The stored
     * tail never rejects, so one failed operation cannot poison the
     * chain for the next caller; the failure itself is delivered
     * through the result only, and the result settles only when the
     * operation itself settles. Callers that merely need to bound
     * their own wait use serializeOp instead; the identity bootstrap
     * memoises this raw promise so the memo is freed by the body's
     * own settlement — never by a wait timeout expiring while the
     * body is still writing (HB-577 addendum, HB-799).
     */
    chainOp(key, operation) {
        const previous = this.opChains.get(key) ?? Promise.resolve();
        const result = previous.then(() => this.chainContext.run(key, operation));
        const tail = result.then(() => undefined, () => undefined);
        this.opChains.set(key, tail);
        void tail.then(() => {
            if (this.opChains.get(key) === tail) {
                this.opChains.delete(key);
            }
        });
        return result;
    }
    /** Run `operation` after every previously queued operation for `key` settles. */
    serializeOp(key, operation) {
        return this.withOperationTimeout(this.chainOp(key, operation), `chain:${key}`);
    }
    /**
     * Raw signed pre-key creation: generate, sign with the identity key,
     * save. Shared by ensureIdentity and the public methods — it must
     * never call ensureIdentity itself, because ensureIdentity runs it
     * from inside its own memoised bootstrap promise and awaiting that
     * promise from within would deadlock.
     */
    async createSignedPreKeyRaw(identity, keyId) {
        // HB-873: validate the id HERE, at the raw mint every path
        // funnels through. The public generator checks its own
        // argument, but the reseed path computes its next id as
        // (current + 1) with no check — at the top of the id space
        // that minted a record under 2^31, an id no engine lookup
        // can ever serve, and the poisoned record then became the
        // "current" signed pre-key whose own bundle check failed
        // forever. Reject before anything is generated or saved.
        // HB-870 addendum 2: the raw mint is the funnel every path
        // shares, so the [1, MAX] range is enforced here too — no
        // internal caller may mint the unpublishable id 0 either.
        if (!isIntegerInRange(keyId, 1, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', `signed pre-key id must be an integer in [1, ${MAX_KEY_ID}]: ${keyId}`, {
                keyId
            });
        }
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
        // Every minted id advances the in-memory high-water mark past
        // the whole batch so no later bundle can re-mint any of these
        // ids. The mark is NOT persisted here: the raw path also mints
        // the bootstrap seed batch, which is unpublished inventory —
        // persisting it would make the persisted mark (and therefore
        // the HB-619 guard seeded from it) treat seed ids as
        // published. The publishing entry points persist the mark
        // themselves after minting through this helper.
        if (count > 0 && startId + count - 1 > this.oneTimePreKeyHighWater) {
            this.oneTimePreKeyHighWater = startId + count - 1;
        }
        return records;
    }
    /**
     * Persist the PUBLISHED high-water mark after a publishing mint
     * (HB-702: wrapped, never raw). Only the published mark belongs
     * in the slot: the guard seeded from it (HB-619 addendum 1) must
     * refuse exactly the ids that left this provider in a bundle or
     * a public batch — the bootstrap seed ids the raw path also
     * advanced the in-memory mark past are unpublished inventory and
     * stay re-mintable.
     */
    async persistPreKeyHighWater() {
        await this.saveValidatedPreKeyHighWater(this.publishedPreKeyHighWater);
    }
    /**
     * Seed the identity and registrationId from an external authority
     * (the client's loaded credentials, HB-733) BEFORE the provider
     * bootstraps its own. The seed only fills EMPTY store slots: a
     * store that already holds an identity or registrationId keeps
     * it. Without this, a provider created with an empty store
     * generates a random identity that diverges from the identity
     * the session's credentials advertise (the migration path
     * derives the signal identity from the creds; the native path
     * must agree with it).
     *
     * The seed is serialised against the identity bootstrap on the
     * 'identity' chain (HB-799): the bootstrap body runs on the same
     * chain, so a seed and a bootstrap can never interleave their
     * store reads and writes and leave the store holding one
     * identity with a signed pre-key signed by another. A seed that
     * arrives while a bootstrap is in flight waits for that attempt
     * to settle, then acts on the final state — if the bootstrap
     * produced an identity the seed leaves it alone, and if the
     * bootstrap FAILED the seed still lands instead of being
     * silently dropped, so the next bootstrap reads the seeded
     * identity rather than generating a random one.
     */
    async seedIdentity(seed) {
        // One-read snapshot (HB-1004 addendum 43): the locked body
        // compares and saves these exact bytes, never a re-read of
        // the caller's object after validation.
        const snapshot = {
            identity: assertStoredIdentity(seed?.identity),
            registrationId: assertStoredRegistrationId(seed?.registrationId)
        };
        // Captured synchronously at call time: an attempt already in
        // flight is queued AHEAD of this seed on the identity chain,
        // so awaiting it inside the locked body can never deadlock
        // against an attempt queued behind the seed.
        const inFlight = this.identityReady;
        return this.serializeOp('identity', () => this.seedIdentityLocked(snapshot, inFlight));
    }
    async seedIdentityLocked(seed, inFlight) {
        if (inFlight) {
            // The bootstrap's outcome is not the seed's outcome: a
            // failed attempt frees the memo and may have written
            // nothing, so the seed proceeds to fill whatever slots
            // are still empty either way.
            await inFlight.then(() => undefined, () => undefined);
        }
        try {
            // HB-1004 addendum 48: snapshot the stored identity
            // through the shape guard before comparing. The raw
            // record's fields were read twice each (.length, then
            // .some), so a getter that changed between reads made
            // a divergent stored identity compare equal to the
            // seed and the HB-967 heal never ran; a malformed
            // record also escaped as store-failed instead of the
            // corrupt-identity diagnosis every other load path
            // gives. The snapshot is the only value compared,
            // swept, or served from here on.
            const loadedIdentity = await this.store.loadIdentity();
            const existingIdentity = loadedIdentity === undefined ? undefined : assertStoredIdentity(loadedIdentity);
            const existingRegistrationId = await this.store.loadRegistrationId();
            const identityDiverges = existingIdentity !== undefined &&
                (existingIdentity.publicKey.length !== seed.identity.publicKey.length ||
                    existingIdentity.publicKey.some((byte, index) => byte !== seed.identity.publicKey[index]) ||
                    existingIdentity.privateKey.length !== seed.identity.privateKey.length ||
                    existingIdentity.privateKey.some((byte, index) => byte !== seed.identity.privateKey[index]));
            const registrationDiverges = existingRegistrationId !== undefined && existingRegistrationId !== seed.registrationId;
            if ((identityDiverges || registrationDiverges) && !this.identityEstablishedInProcess) {
                // HB-967: the store already holds a DIFFERENT identity
                // than the credentials this seed carries. The two
                // writes that were supposed to land together (creds
                // in finishPairing / applyMigration, identity in the
                // signal store) were split by a crash, and the plain
                // fill-empty discipline above would keep the stale
                // identity forever: the handshake advertises the
                // creds identity while every bundle is signed by the
                // stored one, and no load-time path ever noticed.
                // On a fresh provider (nothing established in this
                // process yet) the seed is the authority — follow
                // the reseed discipline: replace the pair, and mint
                // a fresh signed pre-key under the seed identity
                // when the stored record was signed by the replaced
                // one. Once this instance has established an
                // identity itself, a divergent seed stays a no-op
                // (the HB-799 discipline) — replacing then is what
                // reseedIdentity is for.
                const identity = {
                    publicKey: new Uint8Array(seed.identity.publicKey),
                    privateKey: new Uint8Array(seed.identity.privateKey)
                };
                // HB-967 addendum 3: the heal is all-or-nothing, like
                // the reseed (HB-863). The identity and registration
                // id saves land BEFORE the sweep, so a transient store
                // fault mid-heal used to strand the seed identity
                // beside the replaced identity's sessions and pins —
                // and a retry then found no divergence left and
                // resolved as a no-op, sealing the corpses in. Roll
                // both values back on any failure so a retry sees the
                // divergence again and runs the whole heal; the
                // rollback is best-effort and never masks the
                // original error.
                try {
                    await this.store.saveIdentity(identity);
                    // Same memo discipline as the reseed path (HB-917):
                    // the store now holds the seed identity, so a
                    // captured bootstrap memo must stop being served.
                    this.freeIdentityMemo(inFlight);
                    await this.store.saveRegistrationId(seed.registrationId);
                    if (identityDiverges && existingIdentity !== undefined) {
                        // HB-967 addendum 1: "follow the reseed discipline"
                        // means ALL of it. The heal used to replace the
                        // identity and mint one fresh signed pre-key, but
                        // left every established 1:1 session and peer pin
                        // bound to the replaced identity (the ratchet MAC
                        // covers both identity keys, so those records are
                        // corpses whose Bad MAC is classified as a content
                        // failure — no strike escalation, no retry
                        // receipt, no self-heal, ever) and left every older
                        // signed pre-key signed by the replaced identity
                        // wedged behind the never-re-mint rule. Run the
                        // same two sweeps the reseed path runs (HB-861,
                        // HB-890). A registration-id-only divergence keeps
                        // its sessions: the MAC does not cover that value.
                        const loadedSignedPreKey = await this.store.loadSignedPreKey();
                        if (loadedSignedPreKey !== undefined) {
                            const currentSignedPreKey = snapshotSignedPreKeyRecord(loadedSignedPreKey);
                            let pairWhole = true;
                            try {
                                assertStoredSignedPreKeySignature(currentSignedPreKey, identity);
                            }
                            catch {
                                pairWhole = false;
                            }
                            if (!pairWhole) {
                                await this.createSignedPreKeyRaw(identity, currentSignedPreKey.keyId + 1);
                            }
                            await this.invalidateSupersededSignedPreKeys(existingIdentity, identity, currentSignedPreKey.keyId);
                        }
                        await this.invalidateIdentityBoundState();
                    }
                }
                catch (healError) {
                    if (existingIdentity !== undefined) {
                        try {
                            await this.store.saveIdentity(existingIdentity);
                        }
                        catch (rollbackError) {
                            this.noteReseedRollbackFailure(rollbackError, 'identity', 'seed heal');
                        }
                    }
                    if (existingRegistrationId !== undefined) {
                        try {
                            await this.store.saveRegistrationId(existingRegistrationId);
                        }
                        catch (rollbackError) {
                            this.noteReseedRollbackFailure(rollbackError, 'registration-id', 'seed heal');
                        }
                    }
                    this.freeIdentityMemo(inFlight);
                    throw healError;
                }
                this.identityEstablishedInProcess = true;
                return;
            }
            if (!existingIdentity) {
                await this.store.saveIdentity({
                    publicKey: new Uint8Array(seed.identity.publicKey),
                    privateKey: new Uint8Array(seed.identity.privateKey)
                });
            }
            if (existingRegistrationId === undefined) {
                await this.store.saveRegistrationId(seed.registrationId);
            }
            this.identityEstablishedInProcess = true;
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to seed signal identity: ${describe(err)}`);
        }
    }
    /**
     * Replace the held identity outright (HB-820): seedIdentity
     * only fills EMPTY slots, which is the right discipline at
     * load time — but a pairing completion can legitimately
     * deliver credentials whose identity differs from the loaded
     * set (a host that rebuilds its raw creds per attempt), and
     * then the provider must follow the NEW credentials, or every
     * bundle it publishes keeps being signed by the load-time
     * identity while the handshake advertises the new one. The
     * replacement is a no-op when the seed already matches, mints
     * a fresh signed pre-key under the new identity (the stored
     * record is signed by the old one and would fail the bundle's
     * own signature check), and frees the bootstrap memo so the
     * next identity read re-loads from the store.
     */
    async reseedIdentity(seed) {
        const snapshot = {
            identity: assertStoredIdentity(seed?.identity),
            registrationId: assertStoredRegistrationId(seed?.registrationId)
        };
        // Same capture discipline as seedIdentity: an attempt in
        // flight is queued ahead of this call on the identity
        // chain, so awaiting it inside the locked body is safe.
        const inFlight = this.identityReady;
        const run = this.serializeOp('identity', () => this.reseedIdentityLocked(snapshot, inFlight));
        // Publish the in-flight marker synchronously (HB-917 /
        // HB-863 add. 1): an ensureIdentity that starts while this
        // reseed runs joins it instead of serving the stale memo.
        const tracked = run.then(() => undefined, () => undefined);
        this.reseedInFlight = tracked;
        void tracked.then(() => {
            if (this.reseedInFlight === tracked) {
                this.reseedInFlight = undefined;
            }
        });
        return run;
    }
    async reseedIdentityLocked(seed, inFlight) {
        if (inFlight) {
            await inFlight.then(() => undefined, () => undefined);
        }
        try {
            this.identityEstablishedInProcess = true;
            // HB-1004 addendum 48: same snapshot discipline as
            // seedIdentityLocked — comparing the raw record read
            // each field twice, so a changing getter made a
            // divergent stored identity compare same and the
            // reseed early-returned as a no-op.
            const loadedIdentity = await this.store.loadIdentity();
            const existingIdentity = loadedIdentity === undefined ? undefined : assertStoredIdentity(loadedIdentity);
            const existingRegistrationId = await this.store.loadRegistrationId();
            const sameIdentity = existingIdentity !== undefined &&
                existingIdentity.publicKey.length === seed.identity.publicKey.length &&
                existingIdentity.publicKey.every((byte, index) => byte === seed.identity.publicKey[index]) &&
                existingIdentity.privateKey.length === seed.identity.privateKey.length &&
                existingIdentity.privateKey.every((byte, index) => byte === seed.identity.privateKey[index]);
            if (sameIdentity && existingRegistrationId === seed.registrationId) {
                // HB-863 add. 3: an early return is only sound when the
                // stored pair is actually whole. A previous reseed whose
                // rollback ALSO failed left the new identity and
                // registration id in the store beside a signed pre-key
                // signed by the replaced identity — the identity check
                // above cannot see that, so the retry no-op'ed and the
                // bundle path stayed wedged on
                // 'signal/corrupt-signed-pre-key' forever. Verify the
                // current signed pre-key against the stored identity
                // before returning; a mismatch falls through to the
                // full body below, whose fresh mint heals the pair.
                let pairWhole = true;
                try {
                    const current = await this.store.loadSignedPreKey();
                    if (current !== undefined && existingIdentity !== undefined) {
                        assertStoredSignedPreKeySignature(current, existingIdentity);
                    }
                }
                catch {
                    pairWhole = false;
                }
                if (pairWhole) {
                    return;
                }
            }
            const identity = {
                publicKey: new Uint8Array(seed.identity.publicKey),
                privateKey: new Uint8Array(seed.identity.privateKey)
            };
            await this.store.saveIdentity(identity);
            // HB-917 / HB-863 add. 1: the store now holds the new
            // identity, so the bootstrap memo (which still resolves
            // to the replaced set) must stop being served NOW, not
            // at the end of the reseed — a concurrent signer reading
            // it in this window produced bundles signed by the old
            // identity, or a false corrupt-signed-pre-key once the
            // fresh mint landed. Readers that arrive from here on
            // either join the in-flight reseed (ensureIdentity) or
            // start a bootstrap attempt queued behind this body on
            // the identity chain, which loads the new set.
            this.freeIdentityMemo(inFlight);
            try {
                await this.store.saveRegistrationId(seed.registrationId);
                // The stored signed pre-key is signed by the previous
                // identity: mint a fresh one under the new identity at
                // the next id, so the "current" record (the highest id)
                // verifies against the identity now advertised.
                const loadedSignedPreKey = await this.store.loadSignedPreKey();
                const currentSignedPreKey = loadedSignedPreKey ? snapshotSignedPreKeyRecord(loadedSignedPreKey) : undefined;
                await this.createSignedPreKeyRaw(identity, (currentSignedPreKey?.keyId ?? INITIAL_SIGNED_PRE_KEY_ID - 1) + 1);
                // HB-861: the mint above only covers the NEXT id — every
                // older signed pre-key is still signed by the previous
                // identity, and generateSignedPreKey(id) verifies the
                // stored record against the CURRENT identity, so each of
                // those ids was wedged forever by the HB-668/HB-708
                // idempotency rule ("a stored id is never re-minted").
                // Re-mint each of them under the new identity too, so
                // the old ids stay usable (the e2e rig asks for id 1
                // by name after a pairing reseed).
                // HB-861 add. 1: the re-mint below is only needed when the
                // identity actually changed — it re-keys the stored signed
                // pre-keys under the new identity and invalidates the ones
                // minted under the old one. When the identity is unchanged,
                // the stored records still verify against it, so re-minting
                // only strands bundles peers already hold, with no benefit.
                // Gate the whole step on the identity having changed.
                if (existingIdentity !== undefined && currentSignedPreKey !== undefined && !sameIdentity) {
                    await this.invalidateSupersededSignedPreKeys(existingIdentity, identity, currentSignedPreKey.keyId);
                }
                // HB-890: the identity itself changed, so every 1:1
                // session and peer pin in the store is bound to the
                // replaced key — the ratchet MAC covers both parties'
                // identity keys, so none of those records can ever
                // decrypt again, and leaving them in place only sends
                // every later message down the Bad MAC path until the
                // strike-escalation machinery rebuilds the session.
                // Drop them now; the next bundle or pre-key message
                // re-establishes each session under the new identity.
                // A registration-id-only reseed (sameIdentity) keeps
                // its sessions: the MAC does not cover that value.
                if (!sameIdentity) {
                    await this.invalidateIdentityBoundState();
                }
            }
            catch (reseedError) {
                // HB-863: a reseed that fails partway must not leave
                // the store half-replaced. The identity and
                // registration id saves land BEFORE the signed
                // pre-key mint, so a mint failure used to strand the
                // new identity next to an old-identity signed pre-key
                // — and a retry then early-returned as a no-op (the
                // stored identity already matched the seed), sealing
                // the wedge. Roll both values back to the pre-reseed
                // set so a retry runs the whole reseed again and can
                // complete it; the rollback is best-effort (its own
                // failure must not mask the original error), and the
                // bootstrap memo is freed either way so the next read
                // re-loads whatever the store actually holds instead
                // of serving a set the store may no longer have.
                if (existingIdentity !== undefined) {
                    try {
                        await this.store.saveIdentity(existingIdentity);
                    }
                    catch (rollbackError) {
                        // Best-effort rollback; the original error
                        // stands. HB-863 add. 3: a rollback failure
                        // must not be silent — the store is left
                        // holding a mismatched identity / signed
                        // pre-key pair, and the host seam is the
                        // only place that fact can surface (the
                        // retry-side signature check in the early
                        // return above is the self-healing half).
                        this.noteReseedRollbackFailure(rollbackError, 'identity');
                    }
                }
                if (existingRegistrationId !== undefined) {
                    try {
                        await this.store.saveRegistrationId(existingRegistrationId);
                    }
                    catch (rollbackError) {
                        // Best-effort rollback; the original error stands.
                        this.noteReseedRollbackFailure(rollbackError, 'registration-id');
                    }
                }
                this.freeIdentityMemo(inFlight);
                throw reseedError;
            }
            // The bootstrap memo still holds the previous identity:
            // free it so the next identity read re-loads from the
            // store instead of serving the replaced set. (Already
            // freed right after saveIdentity above; this covers the
            // registration-id-only path where that free was a no-op
            // against a memo created mid-reseed — freeIdentityMemo
            // only clears the captured memo, never a newer attempt.)
            this.freeIdentityMemo(inFlight);
            // HB-863 add. 2: a signed pre-key rotation that was
            // already in flight when this reseed began minted under
            // the old identity on the 'prekeys' chain and can land
            // AFTER the reseed's own mint, overwriting the fresh
            // "current" record with an old-identity signature. Queue
            // a verification on that same chain: it runs after any
            // such rotation settles and re-mints the next id under
            // the now-current identity when the stored record no
            // longer verifies against it.
            this.queueSignedPreKeyHeal();
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to reseed signal identity: ${describe(err)}`);
        }
    }
    /**
     * Drop every stored 1:1 session record and peer identity pin
     * after a reseed replaced the identity (HB-890). Best-effort
     * per record and only where the store offers BOTH the
     * enumeration and the matching removal — the same capability
     * split as `resetPeer`, except a reseed is a pairing
     * side-effect rather than an explicit host request, so a store
     * without the surface keeps its (dead) records instead of
     * failing the reseed. A removal that throws is surfaced on the
     * host seam as `signal/store-failed` and the sweep continues:
     * the reseed itself has already landed by this point.
     */
    async invalidateIdentityBoundState() {
        if (typeof this.store.sessionAddresses === 'function' && typeof this.store.removeSession === 'function') {
            try {
                // HB-913 addendum 3: the enumeration is repeated until
                // a pass finds no new address. The original sweep
                // enumerated ONCE at its start, so a session created
                // WHILE the sweep ran — a first-contact bundle whose
                // operation had passed ensureIdentity before the
                // reseed began and saved under the old identity mid-
                // sweep — was never removed at all and survived as a
                // corpse the reseed had promised to drop. Each pass
                // removes only addresses no earlier pass handled;
                // the pass count is bounded so a peer that keeps
                // creating sessions cannot keep the reseed sweeping
                // forever (the sweep stays best-effort per record).
                const sessionAddresses = this.store.sessionAddresses;
                const swept = new Set();
                for (let pass = 0; pass < 100; pass += 1) {
                    const addresses = await sessionAddresses.call(this.store);
                    if (!Array.isArray(addresses)) {
                        break;
                    }
                    const fresh = addresses.filter((address) => typeof address === 'string' && address.length > 0 && !swept.has(address));
                    if (fresh.length === 0) {
                        break;
                    }
                    for (const address of fresh) {
                        swept.add(address);
                        // A staged (uncommitted) pin for this address is
                        // bound to the old identity too.
                        this.storage.discardPendingPeerIdentity(address);
                        try {
                            // HB-913: the removal runs on the peer's own
                            // chain, behind any decrypt/encrypt for that
                            // peer already in flight — a bare removal here
                            // raced the in-flight operation's session save,
                            // and the save landing after the removal
                            // resurrected the swept record (the peer then
                            // sat on a Bad MAC corpse until strike
                            // escalation rebuilt the session). The wait is
                            // bounded by serializeOp's operation timeout
                            // and the sweep stays best-effort per record.
                            const removeSession = this.store.removeSession;
                            await this.serializeOp(`peer:${address}`, async () => {
                                await removeSession.call(this.store, address);
                            });
                        }
                        catch (removeError) {
                            this.noteReseedSweepFailure(removeError, { peerId: address });
                        }
                    }
                }
            }
            catch (sweepError) {
                this.noteReseedSweepFailure(sweepError, {});
            }
        }
        if (typeof this.store.peerIdentityIds === 'function' && typeof this.store.removePeerIdentity === 'function') {
            try {
                const identifiers = await this.store.peerIdentityIds();
                if (Array.isArray(identifiers)) {
                    for (const identifier of identifiers) {
                        if (typeof identifier !== 'string' || identifier.length === 0)
                            continue;
                        this.storage.discardPendingPeerIdentity(identifier);
                        try {
                            // HB-913: same peer-chain routing as the
                            // session removal above — a pin save from an
                            // in-flight peer operation must land before
                            // the removal, never after it.
                            const removePeerIdentity = this.store.removePeerIdentity;
                            await this.serializeOp(`peer:${identifier}`, async () => {
                                await removePeerIdentity.call(this.store, identifier);
                            });
                        }
                        catch (removeError) {
                            this.noteReseedSweepFailure(removeError, { peerId: identifier });
                        }
                    }
                }
            }
            catch (sweepError) {
                this.noteReseedSweepFailure(sweepError, {});
            }
        }
    }
    /**
     * Free the bootstrap memo only when it is still the attempt
     * captured when the reseed began (HB-917): an attempt created
     * DURING the reseed is queued behind the reseed body on the
     * identity chain and will load the post-reseed store, so
     * clearing it would only cost a redundant reload — and clearing
     * the captured (stale) one is what stops the replaced identity
     * being served.
     */
    freeIdentityMemo(captured) {
        if (this.identityReady === captured) {
            this.identityReady = undefined;
        }
    }
    /** Surface a failed rollback write on the host seam; never throws (HB-863 add. 3, HB-967 add. 3). */
    noteReseedRollbackFailure(err, slot, context = 'reseed') {
        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to roll back the ${slot} during a failed ${context}: ${describe(err)}`, { slot }));
    }
    /**
     * Post-reseed signed pre-key verification, queued on the
     * 'prekeys' chain (HB-863 add. 2): when it runs, every rotation
     * that was in flight across the reseed has settled, so a
     * "current" record that no longer verifies against the current
     * identity is proof a stale-identity mint landed last — mint
     * the next id under the current identity to unwedge the bundle
     * path. Best-effort: any failure leaves the state exactly as
     * the explicit generators would find it.
     */
    queueSignedPreKeyHeal() {
        const heal = this.chainOp('prekeys', async () => {
            try {
                const { identity } = await this.ensureIdentity();
                const loaded = await this.store.loadSignedPreKey();
                if (loaded === undefined) {
                    return;
                }
                const current = snapshotSignedPreKeyRecord(loaded);
                try {
                    // HB-870 addendum 2: id 0 is unpublishable even
                    // with a valid signature; heal it like a mismatch.
                    if (current.keyId === 0)
                        throw new Error('signed pre-key id 0');
                    assertStoredSignedPreKeySignature(current, identity);
                    return;
                }
                catch {
                    // The current record is signed by a replaced
                    // identity: mint the next id under the current one.
                }
                await this.createSignedPreKeyRaw(identity, current.keyId + 1);
            }
            catch {
                // Best-effort heal; see the note above.
            }
        });
        void heal.then(() => undefined, () => undefined);
    }
    /** Surface a reseed sweep failure on the host seam; never throws (HB-890). */
    noteReseedSweepFailure(err, context) {
        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `failed to drop identity-bound state during a reseed: ${describe(err)}`, context));
    }
    /**
     * Re-mint, under `newIdentity`, every stored signed pre-key id
     * up to `highestOldId` that is signed by `oldIdentity`
     * (HB-861). Signed pre-key ids are minted monotonically from
     * INITIAL_SIGNED_PRE_KEY_ID, so the whole stale set lives in
     * 1..highestOldId. HB-864: the candidate ids come from the
     * store's enumeration when it offers one — probing the whole
     * range cost one store read per id ever used, however sparse
     * the stored set (a store holding only ids 1 and 100 paid 100
     * reads); probing remains only as the fallback for stores
     * without the enumeration, and a failing enumeration falls
     * back to it too rather than failing the reseed. Only records
     * that verify under the replaced identity are touched: a
     * foreign or malformed record must keep being refused
     * (HB-577 add. 2 / HB-800), never silently healed — and the
     * freshly minted next id is outside the candidate range, so
     * the idempotency invariant still holds for everything
     * current. Best-effort per id: a throwing store read or a
     * failed re-mint leaves that id wedged exactly as it was
     * before the reseed, and must not fail the reseed itself (the
     * new identity, the registration id and the fresh signed
     * pre-key are already saved by then).
     */
    async invalidateSupersededSignedPreKeys(oldIdentity, newIdentity, highestOldId) {
        let enumerated;
        try {
            enumerated = await this.loadValidatedSignedPreKeyIds();
        }
        catch {
            // Best-effort: a store whose enumeration fails is probed
            // instead — the reseed must not fail over this scan.
            enumerated = undefined;
        }
        const candidateIds = [];
        if (enumerated !== undefined) {
            for (const keyId of enumerated) {
                if (keyId >= INITIAL_SIGNED_PRE_KEY_ID && keyId <= highestOldId) {
                    candidateIds.push(keyId);
                }
            }
            candidateIds.sort((a, b) => a - b);
        }
        else {
            for (let keyId = INITIAL_SIGNED_PRE_KEY_ID; keyId <= highestOldId; keyId += 1) {
                candidateIds.push(keyId);
            }
        }
        let sinceYield = 0;
        for (const keyId of candidateIds) {
            // HB-864 addendum 1: a store whose reads resolve
            // synchronously turns this sequential scan into a pure
            // microtask loop that starves every timer — including
            // the operation timeout bounding the reseed itself —
            // for the scan's whole duration. Yield to the macrotask
            // queue periodically so timers keep firing.
            sinceYield += 1;
            if (sinceYield >= 32) {
                sinceYield = 0;
                await yieldToEventLoop();
            }
            let record;
            try {
                record = await this.store.loadSignedPreKey(keyId);
            }
            catch {
                continue;
            }
            if (!record) {
                continue;
            }
            try {
                assertStoredSignedPreKeySignature(record, oldIdentity);
            }
            catch {
                // Not verifiably ours under the replaced identity.
                continue;
            }
            try {
                await this.createSignedPreKeyRaw(newIdentity, keyId);
            }
            catch {
                // Best-effort: this id stays wedged, as before.
            }
        }
    }
    /**
     * Load the stored identity pair directly, without the identity
     * chain or the bootstrap memo (HB-913 addendum 2): the one
     * caller is a peer-chain operation running while a reseed's
     * sweep waits on its chain — queueing anything on the identity
     * chain from there would wait on the reseed body, which waits
     * on the sweep, which waits on this operation. By the time the
     * memo is gone the reseed has already saved both halves of the
     * new pair, so a direct read sees a consistent set; a store
     * missing either half fails loudly instead of minting here,
     * where a mint could race the reseed's own writes.
     */
    async loadStoredIdentityPair() {
        let identity;
        let registrationId;
        try {
            identity = await this.store.loadIdentity();
            registrationId = await this.store.loadRegistrationId();
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('identity-failed', `failed to load the stored identity during a reseed: ${describe(err)}`);
        }
        if (!identity || registrationId === undefined) {
            throw new errors_js_1.SignalError('identity-failed', 'the signal store holds no complete identity pair during a reseed');
        }
        assertStoredRegistrationId(registrationId);
        return { identity: assertStoredIdentity(identity), registrationId };
    }
    /** Identity material is generated once, through the store, then reused. */
    ensureIdentity() {
        if (this.reseedInFlight) {
            // HB-913 addendum 2: a caller running INSIDE a peer-chain
            // operation must not join the reseed. The reseed's sweep
            // queues its session/pin removals on that same peer chain
            // (the HB-913 routing), behind this very operation — the
            // operation would wait for the reseed while the reseed
            // waits for the operation's chain, and only the operation
            // timeout broke the cycle, failing a healthy message with
            // a false lock-timeout. A peer operation instead serves
            // the pre-reseed memo: its session work is bound to the
            // identity it started under, and the sweep's removal —
            // queued behind it on its own chain — cleans that work
            // up afterwards. When the memo was already freed mid-
            // reseed, the store holds the new pair (both saves land
            // before the sweep), so load the pair directly instead of
            // queueing a bootstrap behind the reseed body on the
            // identity chain, which would close the same cycle.
            const chainKey = this.chainContext.getStore();
            if (chainKey !== undefined && chainKey.startsWith('peer:')) {
                if (this.identityReady) {
                    return this.withOperationTimeout(this.identityReady, 'identity-bootstrap');
                }
                return this.withOperationTimeout(this.loadStoredIdentityPair(), 'identity-bootstrap');
            }
            // HB-917 / HB-863 add. 1: a reseed is replacing the
            // identity in the store. Serving the memo here would
            // hand out the REPLACED identity (a bundle signed by a
            // key the handshake no longer advertises, or a false
            // corrupt-signed-pre-key against the fresh mint), so
            // join the reseed: when it settles — success or failure —
            // the memo has been freed and the re-entered call loads
            // whatever the store actually holds. The wait is bounded
            // like every identity wait (HB-577).
            const joined = this.reseedInFlight.then(() => this.ensureIdentity());
            return this.withOperationTimeout(joined, 'identity-bootstrap');
        }
        if (!this.identityReady) {
            // The bootstrap body runs on the 'identity' chain (HB-799):
            // seedIdentity queues on the same chain, so a seed and a
            // bootstrap can never interleave their store writes. The
            // memo holds the RAW chain result, not a timeout race —
            // it is freed only when the body itself settles (HB-577
            // addendum) — while each caller's wait stays bounded by
            // the withOperationTimeout at the end of this method.
            const attempt = this.chainOp('identity', async () => {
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
                    identity = assertStoredIdentity(identity);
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
                const loadedSignedPreKey = await this.store.loadSignedPreKey();
                const signedPreKey = loadedSignedPreKey ? snapshotSignedPreKeyRecord(loadedSignedPreKey) : undefined;
                if (!signedPreKey) {
                    await this.createSignedPreKeyRaw(identity, INITIAL_SIGNED_PRE_KEY_ID);
                }
                else {
                    // HB-976: every other load site verifies the stored
                    // signed pre-key against the stored identity (the
                    // bundle path, the generator, the reseed early
                    // return) — bootstrap only checked existence, so a
                    // store holding identity A beside a signed pre-key
                    // signed by B booted silently and only failed at
                    // bundle time, where the same assertion also
                    // blocked the documented rotate recovery. Verify
                    // here too, and heal the way the reseed path does:
                    // mint the next id under the identity the store
                    // actually holds, so the current record verifies
                    // from the first bundle on. A record too malformed
                    // to name a next id fails the mint's own id check
                    // and surfaces loudly instead of healing over it.
                    // HB-870 addendum 2: a stored record with keyId 0
                    // (migrated legacy material) can carry a perfectly
                    // valid signature and still be unpublishable —
                    // every peer rejects a bundle whose signed
                    // pre-key id is 0. It heals exactly like a
                    // signature mismatch: mint the next id (1).
                    let pairWhole = signedPreKey.keyId !== 0;
                    try {
                        assertStoredSignedPreKeySignature(signedPreKey, identity);
                    }
                    catch {
                        pairWhole = false;
                    }
                    if (!pairWhole) {
                        await this.createSignedPreKeyRaw(identity, signedPreKey.keyId + 1);
                    }
                }
                const preKeyIds = await this.loadValidatedPreKeyIds();
                if (preKeyIds.length === 0) {
                    // HB-966 addendum 1: an empty pre-key store is not
                    // proof nothing was ever published. Migration
                    // seeds the persisted high-water mark even when
                    // zero pre-keys survive, and the bundle/generator
                    // paths both absorb that mark before minting —
                    // the bootstrap seed mint ignored it and re-minted
                    // ids 1..30 over the mark, turning a peer's
                    // recoverable missing-pre-key into a silent
                    // invalid-ciphertext against fresh material.
                    // Absorb the mark here too: seed above it, and do
                    // not claim the batch as unpublished inventory.
                    const persisted = await this.loadValidatedPreKeyHighWater();
                    if (persisted !== undefined && persisted >= INITIAL_PRE_KEY_START_ID) {
                        if (persisted > this.oneTimePreKeyHighWater)
                            this.oneTimePreKeyHighWater = persisted;
                        if (persisted > this.publishedPreKeyHighWater)
                            this.publishedPreKeyHighWater = persisted;
                        const startId = persisted + 1;
                        const count = Math.min(INITIAL_PRE_KEY_COUNT, MAX_KEY_ID - persisted);
                        if (count > 0) {
                            await this.createPreKeysRaw(startId, count);
                        }
                    }
                    else {
                        await this.createPreKeysRaw(INITIAL_PRE_KEY_START_ID, INITIAL_PRE_KEY_COUNT);
                        // HB-619 addendum 3: remember that the seed batch is
                        // this instance's own mint (see the field comment).
                        this.seedPreKeysMinted = true;
                    }
                }
                // HB-967 addendum 2: the established flag is set only
                // once this attempt has actually established the
                // identity it serves. It used to latch synchronously
                // when the attempt was CREATED, so one transiently
                // failing pre-seed bootstrap permanently disabled the
                // seed-heal for this instance even though nothing was
                // ever established.
                this.identityEstablishedInProcess = true;
                return { identity, registrationId };
            }).catch((err) => {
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
        // HB-870: id 0 is rejected here — the engine treats a zero
        // one-time pre-key id as "absent", so a key minted under it
        // is never consumed after a decrypt (the same key is handed
        // to the next sender too) and a bundle asking for it fails
        // later with a misleading Bad MAC instead of naming the id.
        if (!isIntegerInRange(startId, 1, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', 'generatePreKeys: startId must be an integer in [1, 2147483647]', {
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
        // Seed the published mark from the PERSISTENT high-water slot
        // before checking overlap (HB-619 addendum 1): the in-memory
        // mark starts at zero for every new instance, so without this
        // read a restarted provider is blind to every id a previous
        // life published — exactly the ids the slot exists to protect.
        // The read also validates the stored shape (HB-625 addendum 3)
        // and wraps store failures (HB-702).
        const persisted = await this.loadValidatedPreKeyHighWater();
        if (persisted !== undefined && persisted > this.publishedPreKeyHighWater) {
            this.publishedPreKeyHighWater = persisted;
        }
        // HB-619 addendum 2: a store WITHOUT the high-water slot has
        // nothing to seed from, so the mark stays at its initial
        // value and the overlap check below would be skipped whole —
        // yet the ids a previous life published are still visible in
        // the store itself. HB-619 addendum 3: the original floor
        // only counted stored ids at or above the end of the
        // bootstrap seed range, on the premise that only publishing
        // paths put ids in the store — false, because THIS public
        // generator is itself a publishing path and accepts the
        // seed range, so a previous life could hand out ids 1..30
        // through it and a restarted provider re-minted them
        // silently. HB-619 addendum 4: the floor must ALSO run when
        // the slot EXISTS — the mark is persisted in a separate
        // write from the pre-key records, so it can lag behind the
        // highest stored id (crash between the two writes, partial
        // restore), and gating the floor on the slot's absence left
        // exactly that window blind. The floor is therefore the
        // highest stored id, whatever range it sits in and whether
        // or not a mark was persisted; the overlap gate below still
        // only refuses ids that are actually stored, so an id that
        // was consumed (and so left the store) stays re-mintable.
        // The one exception is this instance's OWN bootstrap seed
        // batch: when this instance minted it, the store provably
        // held no pre-keys at all when the instance started, so no
        // earlier life can have published anything still stored —
        // the seed ids are this instance's unpublished inventory,
        // and everything this instance itself hands out is tracked
        // by the in-memory mark.
        let storedIds;
        if (!this.seedPreKeysMinted) {
            storedIds = new Set(await this.loadValidatedPreKeyIds());
            for (const id of storedIds) {
                if (id > this.publishedPreKeyHighWater) {
                    this.publishedPreKeyHighWater = id;
                }
            }
        }
        // Never re-mint an already-published id whose private key is
        // still in the store (HB-619): a peer holding the earlier
        // bundle would encrypt to material this call just overwrote,
        // and its pre-key messages would fail to decrypt with no hint
        // that the cause was a local re-mint. The internal raw path
        // stays unguarded for bootstrap and bundle assembly, which
        // allocate strictly above the total high-water mark.
        if (startId <= this.publishedPreKeyHighWater) {
            storedIds ??= new Set(await this.loadValidatedPreKeyIds());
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
        if (count > 0) {
            await this.persistPreKeyHighWater();
        }
        return records;
    }
    async generateSignedPreKey(keyId) {
        // HB-870 add. 1: id 0 is invalid for a SIGNED pre-key too —
        // the pkmsg mirror requires field 6 (signedPreKeyId) as a
        // nonzero varint, so every session a peer built from a
        // bundle carrying SPK 0 was rejected by this provider's
        // own pre-validation as signal/invalid-ciphertext and the
        // message vanished without a retry receipt. Parity with
        // the HB-870 one-time pre-key range: [1, MAX_KEY_ID].
        if (!isIntegerInRange(keyId, 1, MAX_KEY_ID)) {
            throw new errors_js_1.SignalError('invalid-argument', 'generateSignedPreKey: keyId must be an integer in [1, 2147483647]', {
                keyId
            });
        }
        return this.serializeOp('prekeys', () => this.generateSignedPreKeyLocked(keyId));
    }
    async generateSignedPreKeyLocked(keyId) {
        const { identity } = await this.ensureIdentity();
        // Parallel-overlap guard, mirroring HB-619 for one-time keys
        // (HB-668/HB-708): a signed pre-key id that is already stored
        // is NEVER re-minted. Re-minting would overwrite the private
        // key that bundles already in peers' hands point at, and the
        // peer's first pre-key message would then fail with a MAC
        // error that names no local cause; it would also break the
        // monotonic "current" definition behind HB-620/HB-624. The
        // call is therefore idempotent: an existing id returns its
        // stored record unchanged, so the widespread "ensure this id
        // exists, then build a bundle from the result" pattern stays
        // safe. Rotation goes through ownPreKeyBundle({
        // rotateSignedPreKey: true }), which mints the NEXT id
        // through the raw path below.
        // The guard read is a store call like any other: a throwing
        // store must surface as a structured SignalError (HB-702
        // addendum 1), never a raw host Error — mirroring
        // loadValidatedPreKeyHighWater.
        let existing;
        try {
            existing = await this.store.loadSignedPreKey(keyId);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('prekey-failed', `failed to load the signed pre-key: ${describe(err)}`);
        }
        if (existing) {
            // One-read snapshot (HB-1004 addendum 43): validation,
            // signature check and the returned copy all describe
            // the same field values.
            existing = snapshotSignedPreKeyRecord(existing);
            // The guard returns the validated snapshot; verify and
            // copy THAT, never a re-read (HB-1004 addendum 24).
            // The loaded record is shape-validated before it is
            // copied (HB-800): a host store can hand back a record
            // with no key pair or no signature, which the copy would
            // either deref into a raw TypeError or hand back as if
            // it were valid.
            existing = assertStoredSignedPreKey(existing);
            // HB-1017: the returned record must be the id that was
            // asked for. A store answering loadSignedPreKey(7)
            // with a record naming 107 made this call hand back
            // 107 and never mint 7, so a bundle built from the
            // result published an id no stored private key
            // answers to. Mismatch is corrupt, not a mint: the
            // slot is occupied by something unidentifiable, and
            // overwriting it could strand a published key.
            if (existing.keyId !== keyId) {
                throw new errors_js_1.SignalError('corrupt-signed-pre-key', 'stored signed pre-key record keyId does not match the requested id', { keyId: existing.keyId, requestedKeyId: keyId });
            }
            // Shape is not consistency (HB-577 addendum 2): the
            // record is also verified against the current
            // identity before it is handed back, exactly as the
            // bundle path refuses it — a host assembling its own
            // bundle from this return value must not publish a
            // signed pre-key every peer will reject.
            assertStoredSignedPreKeySignature(existing, identity);
            return copySignedPreKeyRecord(existing);
        }
        return this.createSignedPreKeyRaw(identity, keyId);
    }
    /**
     * Assemble our publishable bundle: the current signed pre-key
     * (rotated to the next key id on request) plus a fresh batch of
     * one-time pre-keys continuing after the highest stored id.
     */
    async ownPreKeyBundle(options) {
        // HB-1004 addenda 6/15: snapshot the options synchronously
        // at call time, one read per field. The locked body used to
        // read rotateSignedPreKey only after identity/store awaits
        // (and the reuse flag on a second read), so mutating the
        // options object after the call rotated a signed pre-key
        // nobody asked to rotate or recorded a publication bundle
        // for re-offer.
        const snapshot = {
            oneTimeCount: options?.oneTimeCount,
            rotateSignedPreKey: options?.rotateSignedPreKey,
            reuseUnconsumedOneTimeKey: options?.reuseUnconsumedOneTimeKey,
            reusePeerId: options?.reusePeerId
        };
        // The whole bundle assembly is one load-modify-save unit (read
        // the stored signed pre-key, maybe rotate it, read the one-time
        // id space, mint the next batch): it runs inside the 'prekeys'
        // chain, so two concurrent bundles can never mint the same ids
        // with different material (HB-528 addendum, run-1445).
        return this.serializeOp('prekeys', () => this.ownPreKeyBundleLocked(snapshot));
    }
    async ownPreKeyBundleLocked(options) {
        const oneTimeCount = options?.oneTimeCount;
        // HB-975 addendum 9: a non-boolean flag (the string 'true'
        // from env/JSON config) used to read as false silently —
        // rotation never happened, or one-time material churned
        // instead of being re-offered. Refuse it like the other
        // options in this function.
        const rotateRaw = options?.rotateSignedPreKey;
        const reuseRaw = options?.reuseUnconsumedOneTimeKey;
        if (rotateRaw !== undefined && typeof rotateRaw !== 'boolean') {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: rotateSignedPreKey must be a boolean', {
                received: typeof rotateRaw
            });
        }
        if (reuseRaw !== undefined && typeof reuseRaw !== 'boolean') {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: reuseUnconsumedOneTimeKey must be a boolean', {
                received: typeof reuseRaw
            });
        }
        const rotateSignedPreKey = rotateRaw === true;
        const reuseUnconsumedOneTimeKey = reuseRaw === true;
        const reusePeerId = options?.reusePeerId;
        // HB-1018 addendum 8: a whitespace reusePeerId is a ghost slot
        // that re-offers the same one-time key to nobody in particular;
        // addendum 23 adds C0/DEL, HB-982 addendum 16 puts the length
        // cap before trim/regex.
        if (reusePeerId !== undefined &&
            (typeof reusePeerId !== 'string' ||
                reusePeerId.length > 256 ||
                reusePeerId.trim().length === 0 ||
                /[\s\u0000-\u001f\u007f]/.test(reusePeerId))) {
            throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: reusePeerId must be a non-empty string', {
                received: typeof reusePeerId
            });
        }
        if (!isIntegerInRange(oneTimeCount, 0, MAX_PRE_KEY_COUNT)) {
            throw new errors_js_1.SignalError('invalid-argument', `ownPreKeyBundle: oneTimeCount must be an integer in [0, ${MAX_PRE_KEY_COUNT}]`, { oneTimeCount: oneTimeCount ?? null });
        }
        const { identity } = await this.ensureIdentity();
        // The bundle's first store read is a store call like any
        // other (HB-702 addendum 2): a throwing host store — or no
        // store at all — surfaces as a structured SignalError, never
        // a raw host error escaping ownPreKeyBundle.
        let loadedCurrent;
        try {
            loadedCurrent = await this.store.loadSignedPreKey();
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the signed pre-key: ${describe(err)}`);
        }
        if (!loadedCurrent) {
            // ensureIdentity bootstraps a signed pre-key, so reaching
            // this means the store lost it in between — a loud failure,
            // never a bundle with a fabricated key.
            throw new errors_js_1.SignalError('missing-signed-pre-key', 'no signed pre-key is stored for this identity');
        }
        // One-read snapshot before validation (HB-1004 addendum
        // 43): the rotation below computes the next id from this
        // exact keyId. Re-reading the stored record after the
        // guard let a changing keyId getter rotate onto a live id
        // and overwrite its private key.
        let current = snapshotSignedPreKeyRecord(loadedCurrent);
        // The bundle is published verbatim, so a damaged stored record
        // must fail here rather than ship malformed key material
        // (the shared shape guard, HB-800).
        current = assertStoredSignedPreKey(current);
        // Shape is not consistency (HB-577 addendum): a stored signed
        // pre-key whose signature does not verify against the stored
        // identity key means the two halves of the bootstrap landed
        // from different attempts, and publishing the pair would hand
        // peers a bundle every one of them rejects. Fail loudly here
        // instead of shipping the corrupt pair.
        assertStoredSignedPreKeySignature(current, identity);
        let signedPreKeyChanged = false;
        if (rotateSignedPreKey) {
            const nextKeyId = current.keyId + 1;
            if (!isIntegerInRange(nextKeyId, 1, MAX_KEY_ID)) {
                throw new errors_js_1.SignalError('invalid-argument', 'ownPreKeyBundle: signed pre-key id cannot rotate past the maximum key id', {
                    keyId: current.keyId
                });
            }
            current = await this.createSignedPreKeyRaw(identity, nextKeyId);
            signedPreKeyChanged = true;
        }
        let preKeys = [];
        if (oneTimeCount > 0) {
            const ids = await this.loadValidatedPreKeyIds();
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
            // Validated + wrapped load (HB-625 addendum 3, HB-702): a
            // string mark must fail here, before it can poison the
            // start-id arithmetic below, and a throwing slot must
            // surface as a SignalError, not a raw host error.
            const persisted = await this.loadValidatedPreKeyHighWater();
            if (persisted !== undefined && persisted > this.oneTimePreKeyHighWater) {
                this.oneTimePreKeyHighWater = persisted;
            }
            if (persisted !== undefined && persisted > this.publishedPreKeyHighWater) {
                this.publishedPreKeyHighWater = persisted;
            }
            // Reuse before minting (HB-980): a one-key bundle built
            // for a recovery receipt — the only caller that sets
            // reuseUnconsumedOneTimeKey — must not mint a fresh
            // one-time pre-key on every call while the key the
            // previous receipt handed out is still stored unused.
            // Every mint grows the store by one and, at the store
            // cap, evicts the oldest server-published key, so an
            // unauthenticated stream of load-phase failures churned
            // published material away. A handed-out key that is
            // still stored has not been consumed (consumption
            // deletes it), so offering it to the same recovering
            // peer again is safe; a load or shape failure on that
            // one record falls through to the mint below. The flag
            // is what keeps this off the publication path: two
            // bundles that can both reach peers must carry
            // different one-time key ids (HB-528 addendum), so an
            // unflagged one-key bundle always mints.
            // HB-980 addendum 1: the re-offer is bound to the peer
            // the key was first handed to. A different recovering
            // peer mints its own key below; it must never receive
            // a key another peer may consume first.
            const reusableKeyId = reuseUnconsumedOneTimeKey ? this.lastBundlePreKeyByPeer.get(reusePeerId) : undefined;
            if (oneTimeCount === 1 && reusableKeyId !== undefined && ids.includes(reusableKeyId)) {
                try {
                    const stored = await this.store.loadPreKey(reusableKeyId);
                    if (stored !== undefined) {
                        const snapshot = assertStoredPreKey(stored);
                        // HB-1017: the re-offered record must be the
                        // id that was handed out before. A record
                        // naming a different id would publish an id
                        // whose private half is not stored under
                        // that name, and the peer's pre-key message
                        // would fail with no local cause. Mismatch
                        // is corrupt and falls through to the mint
                        // below, exactly like a load failure.
                        if (snapshot.keyId !== reusableKeyId) {
                            throw new errors_js_1.SignalError('corrupt-pre-key', 'stored pre-key record keyId does not match the requested id', { keyId: snapshot.keyId, requestedKeyId: reusableKeyId });
                        }
                        preKeys = [snapshot];
                        // Refresh recency so an actively recovering
                        // peer is not the eviction victim.
                        this.lastBundlePreKeyByPeer.delete(reusePeerId);
                        this.lastBundlePreKeyByPeer.set(reusePeerId, reusableKeyId);
                    }
                }
                catch {
                    preKeys = [];
                }
            }
            if (preKeys.length === 0) {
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
                await this.persistPreKeyHighWater();
                // Only a flagged (recovery-receipt) mint is recorded
                // for re-offer: a key an unflagged bundle published
                // may already be in a peer's hands (HB-528 addendum).
                if (oneTimeCount === 1 && reuseUnconsumedOneTimeKey && preKeys[0] !== undefined) {
                    this.lastBundlePreKeyByPeer.delete(reusePeerId);
                    this.lastBundlePreKeyByPeer.set(reusePeerId, preKeys[0].keyId);
                    while (this.lastBundlePreKeyByPeer.size > 64) {
                        const oldest = this.lastBundlePreKeyByPeer.keys().next().value;
                        this.lastBundlePreKeyByPeer.delete(oldest);
                    }
                }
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
        // HB-1004 addenda 6/15: every field is read exactly once
        // into a local and the byte fields are copied. Validation
        // used to read each field and the validated object then
        // re-read it, so a changing getter stored a registrationId
        // far outside the validated range; and the validated bytes
        // aliased the caller's arrays, so mutating them after the
        // signature check pinned an identity whose signature was
        // never verified.
        const registrationId = candidate['registrationId'];
        const identityKey = candidate['identityKey'];
        const signedRaw = candidate['signedPreKey'];
        const oneTimeRaw = candidate['oneTimePreKey'];
        if (!isIntegerInRange(registrationId, 0, MAX_REGISTRATION_ID)) {
            fail(`registrationId must be an integer in [0, ${MAX_REGISTRATION_ID}]`);
        }
        if (!isPublicKey(identityKey)) {
            fail('identityKey must be a 33-byte prefixed curve public key');
        }
        if (!isRecord(signedRaw))
            fail('signedPreKey must be an object');
        const signed = signedRaw;
        const signedKeyId = signed['keyId'];
        const signedPublicKey = signed['publicKey'];
        const signedSignature = signed['signature'];
        // HB-870 add. 1: a signed pre-key id of 0 is invalid, not
        // merely unusual — the pkmsg mirror requires it nonzero,
        // so a bundle carrying it can never be decrypted by the
        // peer that receives it (see generateSignedPreKey).
        if (!isIntegerInRange(signedKeyId, 1, MAX_KEY_ID))
            fail('signedPreKey.keyId is out of range');
        if (!isPublicKey(signedPublicKey))
            fail('signedPreKey.publicKey must be a 33-byte prefixed curve public key');
        if (!isBytes(signedSignature) || byteLengthOf(signedSignature) !== 64) {
            fail('signedPreKey.signature must be 64 bytes');
        }
        const validated = {
            registrationId: registrationId,
            identityKey: new Uint8Array(identityKey),
            signedPreKey: {
                keyId: signedKeyId,
                publicKey: new Uint8Array(signedPublicKey),
                signature: new Uint8Array(signedSignature)
            }
        };
        if (oneTimeRaw !== undefined) {
            if (!isRecord(oneTimeRaw))
                fail('oneTimePreKey must be an object');
            const oneTime = oneTimeRaw;
            const oneTimeKeyId = oneTime['keyId'];
            const oneTimePublicKey = oneTime['publicKey'];
            // HB-870: a one-time pre-key id of 0 is invalid, not
            // merely unusual — the engine reads it as "no one-time
            // pre-key", so accepting the bundle would build a
            // session that never consumes the key (it stays
            // reusable by every later sender) and a peer whose key
            // 0 is genuinely missing fails with Bad MAC instead of
            // an error naming the id.
            if (!isIntegerInRange(oneTimeKeyId, 1, MAX_KEY_ID))
                fail('oneTimePreKey.keyId is out of range');
            if (!isPublicKey(oneTimePublicKey))
                fail('oneTimePreKey.publicKey must be a 33-byte prefixed curve public key');
            validated.oneTimePreKey = {
                keyId: oneTimeKeyId,
                publicKey: new Uint8Array(oneTimePublicKey)
            };
        }
        return validated;
    }
    async processPeerBundle(peerId, bundle) {
        const { address } = (0, exports.parsePeerId)(peerId);
        // Validate + snapshot synchronously at call time (HB-1004
        // addendum 6): a bundle mutated while this call sat in the
        // peer queue must not change what gets pinned.
        const validated = this.validateBundle(bundle);
        return this.serializeOp(`peer:${address}`, () => this.processPeerBundleLocked(peerId, validated));
    }
    async processPeerBundleLocked(peerId, validated) {
        const { name, deviceId, address } = (0, exports.parsePeerId)(peerId);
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
            const builder = new engine_api_js_1.engine.SessionBuilder(this.storageForDevice(deviceId), new engine_api_js_1.engine.ProtocolAddress(name, deviceId));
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
            await builder.initOutgoing(engineBundle);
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
    /**
     * HB-614 addendum 12 / HB-905 introspection — see the
     * SignalProvider contract. Runs on the peer's serial chain so
     * the read can never interleave with an in-flight bundle or
     * decrypt that is rewriting the same record. The record is the
     * engine's own serialization (the same shape the HB-609
     * pre-checks read): `_sessions` keyed by base64 base key, each
     * entry carrying its `registrationId` and an `indexInfo` whose
     * `closed` is -1 for the open session and whose `used` stamp
     * orders the archived ones. The open session wins; otherwise
     * the most recently used one speaks for the peer. Any shape
     * surprise answers undefined — the callers treat "unknown"
     * as "no evidence", never as a mismatch.
     */
    async peerSessionInfo(peerId) {
        const { address } = (0, exports.parsePeerId)(peerId);
        return this.serializeOp(`peer:${address}`, async () => {
            let serialized;
            try {
                serialized = await this.store.loadSession(address);
            }
            catch {
                return undefined;
            }
            if (serialized === undefined) {
                return undefined;
            }
            let parsed;
            try {
                parsed = JSON.parse(serialized);
            }
            catch {
                return undefined;
            }
            if (!isRecord(parsed) || !isRecord(parsed['_sessions'])) {
                return undefined;
            }
            let best;
            for (const [baseKey, session] of Object.entries(parsed['_sessions'])) {
                if (!isRecord(session)) {
                    continue;
                }
                // HB-905 addendum 1: the shape-surprise contract
                // covers ranges too — a registrationId past the
                // 14-bit domain, or a map key that is not a
                // base64 33-byte prefixed public key, is not a
                // session this introspection can speak for.
                const registrationId = session['registrationId'];
                if (!isIntegerInRange(registrationId, 0, MAX_REGISTRATION_ID)) {
                    continue;
                }
                if (!BASE64_PATTERN.test(baseKey) || !isPublicKey(new Uint8Array(Buffer.from(baseKey, 'base64')))) {
                    continue;
                }
                const indexInfo = isRecord(session['indexInfo']) ? session['indexInfo'] : undefined;
                const open = indexInfo !== undefined && indexInfo['closed'] === -1;
                const used = indexInfo !== undefined && typeof indexInfo['used'] === 'number' && Number.isFinite(indexInfo['used'])
                    ? indexInfo['used']
                    : 0;
                if (best === undefined ||
                    (open && !best.open) ||
                    (open === best.open && used > best.used)) {
                    best = { registrationId, baseKey, open, used };
                }
            }
            return best === undefined ? undefined : { registrationId: best.registrationId, baseKey: best.baseKey };
        });
    }
    async resetPeerLocked(address) {
        // HB-784: the capability check itself derefs the store, and
        // the constructor default only covers `undefined` — a null
        // store escaped here as a raw TypeError before the
        // structured error below could fire.
        if (this.store === null ||
            typeof this.store.removeSession !== 'function' ||
            typeof this.store.removePeerIdentity !== 'function') {
            throw new errors_js_1.SignalError('reset-unsupported', 'resetPeer: the configured signal store does not implement removeSession/removePeerIdentity, so peer recovery is unavailable', { peerId: address });
        }
        try {
            this.storage.discardPendingPeerIdentity(address);
            // Pin first, session second (HB-570 addendum): the pin is
            // the record that locks the peer out — if its removal is
            // the one that fails, nothing has changed and a retry
            // starts from the intact pre-reset state. Removing the
            // session first would leave a half-reset peer (session
            // gone, stale pin still rejecting the peer's new
            // identity) whenever the second removal failed.
            await this.store.removePeerIdentity(address);
            await this.store.removeSession(address);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('reset-failed', `failed to reset peer state: ${describe(err)}`, { peerId: address });
        }
    }
    cipherFor(peerId, options) {
        const { name, deviceId } = (0, exports.parsePeerId)(peerId);
        // The cipher carries its own device-bound storage view (HB-719):
        // the trust check inside encrypt/decrypt consults this
        // operation's device even when another peer's operation runs
        // concurrently.
        return new engine_api_js_1.engine.SessionCipher(this.storageForDevice(deviceId, options), new engine_api_js_1.engine.ProtocolAddress(name, deviceId));
    }
    async encryptForPeer(peerId, plaintext) {
        const { address } = (0, exports.parsePeerId)(peerId);
        const snapshot = validatePlaintext(plaintext, 'encryptForPeer');
        return this.serializeOp(`peer:${address}`, () => this.encryptForPeerLocked(peerId, snapshot));
    }
    async encryptForPeerLocked(peerId, plaintext) {
        const data = validatePlaintext(plaintext, 'encryptForPeer');
        await this.ensureIdentity();
        const { address } = (0, exports.parsePeerId)(peerId);
        let result;
        try {
            result = await this.cipherFor(peerId).encrypt(Buffer.from(data));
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
        // HB-1004 addendum 48: validate + copy synchronously at
        // the call boundary, before queueing — the locked body
        // runs after the peer chain, and the caller's live array
        // must not be what it reads then.
        const snapshot = validateCiphertextBody(body, 'decryptFromPeer');
        return this.serializeOp(`peer:${address}`, () => this.decryptFromPeerLocked(peerId, kind, snapshot));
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
        // Values the post-mirror pre-checks below need (HB-609
        // addenda 22 and 25): the pre-key envelope's base key and
        // the ratchet message's ephemeral key + counter, captured
        // while the mirror walks the body.
        let pkBaseKey;
        let msgEphemeralKey;
        let msgCounter;
        let msgPreviousCounter;
        // Pre-decrypt body validation (HB-609 addendum 11): the
        // engine checks the version byte and protobuf-decodes the
        // body BEFORE any session state is touched, but its raw
        // errors were wrapped as 'decrypt-failed' by the catch
        // below and counted by the caller as session failures —
        // three garbage stanzas reset a healthy session. Mirror
        // both checks here so a body the engine could never even
        // decode is refused as 'invalid-ciphertext' (a pre-decrypt
        // validation code the caller never escalates on) instead.
        // The version rule is the engine's own: the tuple byte
        // (current, minimum) must satisfy current >= 3 and
        // minimum <= 3.
        const versionByte = data[0];
        const versionCompatible = versionByte !== undefined && (versionByte >> 4) >= 3 && (versionByte & 0xf) <= 3;
        const walkFields = (span) => {
            try {
                return (0, proto_js_1.readProtoFields)(span);
            }
            catch {
                return undefined;
            }
        };
        const mirrorViolation = (fields, rules) => {
            for (const rule of rules) {
                const occurrences = fields.filter((candidate) => candidate.field === rule.field);
                if (occurrences.length > 1) {
                    return `field ${rule.field} is duplicated`;
                }
                const occurrence = occurrences[0];
                if (occurrence === undefined) {
                    if (rule.required) {
                        return `field ${rule.field} is missing`;
                    }
                    continue;
                }
                if (rule.kind === 'key' && !isPublicKey(occurrence.bytes)) {
                    return `field ${rule.field} is not a 33-byte 0x05-prefixed public key`;
                }
                if (rule.kind === 'bytes' && (occurrence.wire !== 2 || occurrence.bytes === undefined || byteLengthOf(occurrence.bytes) === 0)) {
                    return `field ${rule.field} is not a non-empty length-delimited field`;
                }
                if (rule.kind === 'varint' && (occurrence.wire !== 0 || occurrence.varint === undefined)) {
                    return `field ${rule.field} is not a varint field`;
                }
                if (rule.kind === 'varint-nonzero' &&
                    (occurrence.wire !== 0 || occurrence.varint === undefined || occurrence.varint === 0n)) {
                    return `field ${rule.field} is not a non-zero varint field`;
                }
            }
            return undefined;
        };
        // Inner ratchet-message validation (HB-609 addendum 18):
        // the pre-key envelope's message field carries a whole
        // ratchet message (version byte, fields, trailing 8-byte
        // MAC) that the old mirror never decoded at all — inner
        // garbage, an incompatible inner version, or a missing /
        // empty inner key or ciphertext field passed straight to
        // the engine and failed there as a strike.
        const innerViolation = (messageBytes) => {
            if (byteLengthOf(messageBytes) <= 9) {
                return 'inner message is too short to carry a field plus its MAC';
            }
            const innerVersion = messageBytes[0];
            if (innerVersion === undefined || (innerVersion >> 4) < 3 || (innerVersion & 0xf) > 3) {
                return 'inner message carries an incompatible version byte';
            }
            const innerFields = walkFields(messageBytes.subarray(1, byteLengthOf(messageBytes) - 8));
            if (innerFields === undefined) {
                return 'inner message is not a decodable protobuf payload';
            }
            return mirrorViolation(innerFields, [
                { field: 1, kind: 'key', required: true },
                { field: 2, kind: 'varint', required: false },
                { field: 3, kind: 'varint', required: false },
                { field: 4, kind: 'bytes', required: true }
            ]);
        };
        if (kind === 'pkmsg') {
            // On the pre-key path the engine runs the version
            // check before its session queue and decodes the
            // whole remainder as the pre-key envelope, so both
            // checks are mirrored as pre-state validation.
            if (!versionCompatible) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext carries an incompatible version byte', { peerId });
            }
            // The decode mirror walks the span past the version
            // byte — the pre-key envelope carries no MAC of its
            // own (the MAC belongs to the inner ratchet message
            // inside the envelope's message field). The strict
            // walker also trips on a corrupted trailing varint:
            // the envelope's two scalar id fields sit AFTER the
            // message field, and a genuine envelope whose final
            // id byte is corrupt is the engine's failure to
            // classify, not undecodable garbage (HB-660 addenda
            // 2/3 controls). So when the full-span walk fails,
            // retry with the tail trimmed by up to the size of
            // those two trailing fields; a body is refused here
            // only when no trim still yields the message field.
            // The full-span walk is held to the same criterion
            // (HB-609 addendum 13): a protobuf-valid envelope
            // WITHOUT the message field is not a pre-key message
            // at all — letting it through sent it to the engine,
            // whose failure landed as an escalation strike
            // ('decrypt-failed', or 'missing-signed-pre-key' for
            // the empty-span 1-byte body) instead of this
            // pre-decrypt refusal.
            let fields = walkFields(data.subarray(1));
            let strictFields = fields !== undefined;
            for (let trim = 1; fields === undefined && trim <= 12 && data.length - trim > 2; trim += 1) {
                const trimmed = walkFields(data.subarray(1, data.length - trim));
                if (trimmed !== undefined && trimmed.some((field) => field.field === 4)) {
                    fields = trimmed;
                    strictFields = false;
                }
            }
            if (fields === undefined || !fields.some((field) => field.field === 4)) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext body is not a decodable protobuf payload', { peerId });
            }
            // Full required-field validation on the untrimmed walk
            // (HB-609 addenda 15-19, 21, 23): the base key and
            // identity key must be genuine curve public keys, the
            // signed pre-key id must be present and non-zero, and
            // no required field may be duplicated. The trimmed
            // fallback above stays on the legacy criterion — its
            // tail fields may be cut off by the trim itself
            // (HB-660 addenda 2/3), so presence is not required
            // there; the inner message is validated either way.
            if (strictFields) {
                const violation = mirrorViolation(fields, [
                    { field: 1, kind: 'varint', required: false },
                    { field: 2, kind: 'key', required: true },
                    { field: 3, kind: 'key', required: true },
                    { field: 4, kind: 'bytes', required: true },
                    { field: 5, kind: 'varint', required: false },
                    { field: 6, kind: 'varint-nonzero', required: true }
                ]);
                if (violation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${violation}`, { peerId });
                }
            }
            else {
                // Trimmed fallback (HB-609 addendum 15 facet 2): the
                // trim only ever cuts TAIL bytes, so the fields that
                // sit BEFORE the message field — the base key and
                // the identity key — cannot have been cut off by it:
                // a trimmed walk that lacks them, or carries them in
                // a shape the engine could never use, is not the
                // genuine-envelope-with-a-corrupt-tail the fallback
                // exists for (HB-660 addenda 2/3), it is a body the
                // engine could never decrypt at all. The trailing
                // scalar ids (fields 1/5/6) sit after the message
                // field and may legitimately be trimmed away, so
                // they are only shape-checked when they survive.
                const violation = mirrorViolation(fields, [
                    { field: 1, kind: 'varint', required: false },
                    { field: 2, kind: 'key', required: true },
                    { field: 3, kind: 'key', required: true },
                    { field: 4, kind: 'bytes', required: true },
                    { field: 5, kind: 'varint', required: false },
                    { field: 6, kind: 'varint-nonzero', required: false }
                ]);
                if (violation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${violation}`, { peerId });
                }
            }
            const messageField = fields.filter((field) => field.field === 4).at(-1);
            if (messageField?.bytes !== undefined) {
                const violation = innerViolation(messageField.bytes);
                if (violation !== undefined) {
                    throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: pre-key envelope ${violation}`, { peerId });
                }
            }
            pkBaseKey = fields.find((field) => field.field === 2)?.bytes;
        }
        else {
            // On the ratchet path the engine checks the version
            // byte and the body size as part of decoding the
            // message, before any session state is touched — but
            // a body failing either check used to surface through
            // the per-session attempts as 'decrypt-failed', an
            // escalation strike. Both checks are mirrored here,
            // symmetric with the pre-key branch (HB-609 addendum
            // 14): an incompatible version byte, or a body too
            // short to carry even one field plus the trailing
            // 8-byte MAC (a valid ratchet body is at least 10
            // bytes), is refused as 'invalid-ciphertext'. A
            // compatible body of decodable size is then walked
            // over exactly the bytes the engine decodes: the span
            // past the version byte, minus the trailing 8-byte
            // MAC.
            if (!versionCompatible || data.length <= 9) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext body is too short or carries an incompatible version byte', { peerId });
            }
            const msgFields = walkFields(data.subarray(1, data.length - 8));
            if (msgFields === undefined) {
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ciphertext body is not a decodable protobuf payload', { peerId });
            }
            // Full required-field validation (HB-609 addenda 15-17,
            // 19, 24): the ephemeral key must be a genuine curve
            // public key, the counter must be present exactly once
            // as a varint, and the ciphertext must be a non-empty
            // length-delimited field; no required field may be
            // duplicated.
            const violation = mirrorViolation(msgFields, [
                { field: 1, kind: 'key', required: true },
                { field: 2, kind: 'varint', required: true },
                { field: 3, kind: 'varint', required: false },
                { field: 4, kind: 'bytes', required: true }
            ]);
            if (violation !== undefined) {
                throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: ratchet message ${violation}`, { peerId });
            }
            msgEphemeralKey = msgFields.find((field) => field.field === 1)?.bytes;
            msgCounter = msgFields.find((field) => field.field === 2)?.varint;
            msgPreviousCounter = msgFields.find((field) => field.field === 3)?.varint;
        }
        await this.ensureIdentity();
        const { name, address } = (0, exports.parsePeerId)(peerId);
        // Snapshot the stored session record before a ratchet-message
        // decrypt (HB-712): the engine tries sessions most-recently
        // used first and steps the ratchet of each candidate BEFORE
        // its MAC check, so when a stale message is finally decrypted
        // by an archived session, the record it saves back carries a
        // mutated — broken — copy of the healthy open session. The
        // snapshot lets the non-winning sessions be restored below.
        const sessionSnapshot = kind === 'msg' ? await this.snapshotSession(address) : undefined;
        // State-aware pre-checks the wire-only mirror cannot make
        // (HB-609 addenda 22 and 25), run against the stored
        // session record BEFORE the engine touches it. The record
        // is the engine's own serialization: `_sessions` keyed by
        // base key with an `indexInfo.baseKeyType` of 1 for
        // sessions WE initiated, and per-session `_chains` keyed
        // by the sender ratchet key with chainType 2 for receiving
        // chains. Any shape surprise skips the pre-check and the
        // engine classifies the body as before.
        // Set by the pre-check below when a ratchet message is
        // addressed to a known open receiving chain at an in-window
        // counter (HB-609 addendum 35): such a message can only fail
        // inside the engine at its MAC check.
        let msgChainKnown = false;
        // Set by the pre-check when a ratchet message is addressed
        // to a known receiving chain at a counter the chain has
        // ALREADY PASSED (HB-627 addendum 3): its message key was
        // consumed by the first decrypt (or evicted with the
        // skipped-key window), so an engine failure for it is a
        // replay outcome, never a session failure. A delayed
        // out-of-order message whose key is still stored decrypts
        // normally and never reaches the classification.
        let msgChainConsumed = false;
        // Set by the pre-check when a ratchet message opens a chain
        // that is provably FRESH (HB-609 addendum 40): its ephemeral
        // key matches no stored receiving or sending chain, it is
        // the opening message of the chain (counter 0), and its
        // previousCounter exactly names the stored counter of the
        // OPEN session's current receiving chain — the chain the
        // peer's ratchet just stepped away from. Such a message can
        // only fail inside the engine at its MAC check, exactly like
        // the known-chain case of addendum 35. A fabricated ephemeral
        // key cannot satisfy the previousCounter equality against
        // the live chain at counter 0 of a NEW chain, so the
        // addendum 35 unknown-chain control keeps its classification.
        let msgChainFresh = false;
        let freshPreviousMatches = false;
        const recordForPreCheck = kind === 'msg' ? sessionSnapshot : await this.snapshotSession(address);
        if (recordForPreCheck !== undefined) {
            let parsedRecord;
            try {
                parsedRecord = JSON.parse(recordForPreCheck);
            }
            catch {
                parsedRecord = undefined;
            }
            const sessions = isRecord(parsedRecord) && isRecord(parsedRecord['_sessions']) ? parsedRecord['_sessions'] : undefined;
            if (sessions !== undefined) {
                // HB-636 addendum 16 / HB-609 addendum 33: an
                // empty session map is corrupt-session on the
                // encrypt load path, but a ratchet message
                // against it keeps the load-phase no-session
                // classification (bundled retry, no strike) —
                // decided here, before the engine load refuses
                // the record.
                if (kind === 'msg' && Object.keys(sessions).length === 0) {
                    throw new errors_js_1.SignalError('no-session', 'decryptFromPeer: the stored session record holds no sessions', {
                        peerId
                    });
                }
                if (kind === 'pkmsg' && pkBaseKey !== undefined) {
                    // Addendum 25: the engine's session lookup throws
                    // 'Tried to lookup a session using our basekey'
                    // when the envelope's base key names a session WE
                    // initiated. Our base key is public (we send it in
                    // our own envelopes), so an echo is never a
                    // legitimate peer message.
                    const baseKeyId = Buffer.from(pkBaseKey).toString('base64');
                    const lookedUp = sessions[baseKeyId];
                    if (isRecord(lookedUp) && isRecord(lookedUp['indexInfo']) && lookedUp['indexInfo']['baseKeyType'] === 1) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: pre-key envelope carries our own base key', { peerId });
                    }
                }
                if (kind === 'msg' && msgEphemeralKey !== undefined && msgCounter !== undefined) {
                    // Addendum 22: the engine refuses a counter more
                    // than 2000 past the stored receiving chain
                    // BEFORE the MAC check ('Over 2000 messages into
                    // the future!'), and a fresh chain starts at
                    // counter -1 — mirror both bounds here so the
                    // refusal is a validation outcome, not a strike.
                    const ephemeralId = Buffer.from(msgEphemeralKey).toString('base64');
                    let matchedCounter;
                    let matchedClosed = false;
                    let sendingChainSeen = false;
                    for (const session of Object.values(sessions)) {
                        if (!isRecord(session) || !isRecord(session['_chains']))
                            continue;
                        // An archived (closed) session never decrypts
                        // this message in a way that matters — the
                        // engine steps ratchets per tried session, and
                        // the archived entry's frozen chains must not
                        // veto a genuine message the OPEN session can
                        // decrypt (HB-609 addendum 39). Its indexInfo
                        // carries a closing timestamp; an open session
                        // carries -1.
                        const sessionClosed = isRecord(session['indexInfo']) &&
                            typeof session['indexInfo']['closed'] === 'number' &&
                            session['indexInfo']['closed'] > 0;
                        const chain = session['_chains'][ephemeralId];
                        if (isRecord(chain) && isRecord(chain['chainKey'])) {
                            const counter = chain['chainKey']['counter'];
                            if (chain['chainType'] === 1) {
                                sendingChainSeen = true;
                            }
                            if (chain['chainType'] === 2 && typeof counter === 'number' && Number.isInteger(counter)) {
                                matchedCounter = counter;
                                // A receiving chain whose key material
                                // is gone was closed by a ratchet step
                                // (HB-609 addendum 30): the engine
                                // refuses any counter past its counter
                                // with 'Chain closed' before the MAC
                                // check, deterministically.
                                matchedClosed = chain['chainKey']['key'] === undefined;
                                // Addendum 35 bookkeeping: a message
                                // addressed to a KNOWN open receiving
                                // chain at a counter inside the engine
                                // window can only fail inside the
                                // engine at the MAC check — the catch
                                // below uses this to classify that
                                // failure as a validation outcome.
                                if (!matchedClosed &&
                                    msgCounter > BigInt(counter) &&
                                    msgCounter - BigInt(counter) <= 2000n) {
                                    msgChainKnown = true;
                                }
                                if (msgCounter <= BigInt(counter)) {
                                    msgChainConsumed = true;
                                }
                            }
                        }
                        // Addendum 22 facet J2: when the ephemeral key
                        // opens a NEW chain, the engine first fills the
                        // PREVIOUS receiving chain up to the message's
                        // previousCounter (maybeStepRatchet) — the same
                        // 2000 bound and the same 'Chain closed'
                        // refusal apply to THAT chain, whose key is
                        // the session's lastRemoteEphemeralKey.
                        if (msgPreviousCounter !== undefined &&
                            !sessionClosed &&
                            !(isRecord(chain) && chain['chainType'] === 2) &&
                            isRecord(session['currentRatchet']) &&
                            typeof session['currentRatchet']['lastRemoteEphemeralKey'] === 'string') {
                            const previousId = session['currentRatchet']['lastRemoteEphemeralKey'];
                            const previousChain = session['_chains'][previousId];
                            if (isRecord(previousChain) && previousChain['chainType'] === 2 && isRecord(previousChain['chainKey'])) {
                                const previousCounterStored = previousChain['chainKey']['counter'];
                                if (typeof previousCounterStored === 'number' && Number.isInteger(previousCounterStored)) {
                                    if (BigInt(previousCounterStored) === msgPreviousCounter) {
                                        freshPreviousMatches = true;
                                    }
                                    if (previousChain['chainKey']['key'] === undefined &&
                                        msgPreviousCounter > BigInt(previousCounterStored)) {
                                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter runs past a closed receiving chain', { peerId });
                                    }
                                    if (msgPreviousCounter - BigInt(previousCounterStored) > 2000n) {
                                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: previous counter is more than 2000 messages ahead of the previous chain', { peerId });
                                    }
                                }
                            }
                        }
                    }
                    if (matchedCounter === undefined && sendingChainSeen) {
                        // Addendum 32: the ephemeral key names one of
                        // OUR OWN sending chains — the engine refuses
                        // it ('Tried to decrypt on a sending chain')
                        // before any MAC check, the msg-side mirror
                        // of addendum 25's own-base-key echo.
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message names our own sending chain', { peerId });
                    }
                    if (matchedClosed && matchedCounter !== undefined && msgCounter > BigInt(matchedCounter)) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain', { peerId });
                    }
                    if (matchedCounter === undefined && !sendingChainSeen && msgCounter === 0n && freshPreviousMatches) {
                        msgChainFresh = true;
                    }
                    const chainCounter = matchedCounter ?? -1;
                    if (msgCounter - BigInt(chainCounter) > 2000n) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter is more than 2000 messages ahead of the stored chain', { peerId });
                    }
                }
            }
        }
        let plaintext;
        let winnerKey;
        // One-time pre-key removals that fail after a successful pkmsg
        // decrypt (HB-660 addendum 2) are captured here, not thrown:
        // the engine calls removePreKey as the last step of its atomic
        // pkmsg decrypt, after the session is stored and the message
        // key consumed — throwing there discards a won plaintext and
        // strands the message permanently. The list is drained after
        // the decrypt below: each removal is retried once, and a
        // still-failing one surfaces as signal/store-failed.
        const failedPreKeyRemovals = [];
        // Session-record writes that fail INSIDE the engine's atomic
        // pkmsg decrypt (HB-660 addendum 3) are captured the same
        // way: the session is never stored and the pre-key is intact,
        // so throwing there only misreports a store flake as a
        // decrypt failure. The list is drained after the decrypt
        // below: each write is retried once, and a still-failing
        // one surfaces as signal/store-failed. A removal the view
        // DEFERRED while the store was failing is only drained once
        // the session is durably stored — deleting the key before
        // that would strand the message permanently.
        const failedStoreSessions = [];
        const deferredPreKeyRemovals = [];
        try {
            // The capture sinks are registered for the pkmsg decrypt
            // only: it is the one engine path that stores a session
            // and removes a one-time pre-key inside a single atomic
            // call. Encrypt and ratchet-message decrypts keep the
            // plain cipher, so their behaviour is byte-identical.
            const cipher = this.cipherFor(peerId, kind === 'pkmsg'
                ? {
                    onRemovePreKeyFailed: (id, error) => {
                        failedPreKeyRemovals.push({ id, error });
                    },
                    onStoreSessionFailed: (id, payload, error) => {
                        failedStoreSessions.push({ id, payload, error });
                    },
                    onPreKeyRemovalDeferred: (id) => {
                        deferredPreKeyRemovals.push(id);
                    }
                }
                : undefined);
            if (kind === 'pkmsg') {
                const decrypted = await cipher.decryptPreKeyWhisperMessage(Buffer.from(data));
                plaintext = new Uint8Array(decrypted);
            }
            else {
                // Drive the engine's decryptWithSessions directly
                // instead of decryptWhisperMessage (HB-720): it
                // returns the WINNING session with the plaintext, so
                // the winner is known by identity — its baseKey —
                // rather than by the 1 ms `used` stamp, which ties
                // under a frozen clock. The steps below mirror
                // decryptWhisperMessage exactly (trust check, closed
                // warning, store) so behaviour is unchanged; the
                // per-peer serializeOp already provides the
                // serialisation the engine's per-instance queueJob
                // would add, and every cipher here is a fresh
                // instance anyway.
                const record = await cipher.getRecord();
                if (!record) {
                    // No session record at all (HB-609 addendum
                    // 27): a load-phase outcome, decided before any
                    // cryptography — the message layer answers it
                    // with a bundled retry receipt and never counts
                    // it as a decrypt failure.
                    throw new errors_js_1.SignalError('no-session', 'decryptFromPeer: no session record is stored for this peer', {
                        peerId
                    });
                }
                const storedSessions = record.getSessions();
                if (storedSessions.length === 0) {
                    // A record that exists but holds no sessions
                    // (HB-609 addendum 33): the engine's own
                    // 'No sessions available' is the same
                    // load-phase outcome as a missing record.
                    throw new errors_js_1.SignalError('no-session', 'decryptFromPeer: the stored session record holds no sessions', {
                        peerId
                    });
                }
                const result = await cipher.decryptWithSessions(Buffer.from(data), storedSessions);
                const trusted = await cipher.storage.isTrustedIdentity(name, result.session.indexInfo.remoteIdentityKey);
                if (!trusted) {
                    // A trust refusal against the CLOSED winning
                    // session (HB-609 addendum 31): the message is a
                    // delayed one from before the peer's reinstall,
                    // decrypted under the archived session after the
                    // TOFU pin already moved to the new key. The
                    // refusal says nothing about the health of the
                    // current (open) session, so it is a validation
                    // outcome. A refusal against an OPEN session
                    // keeps the decrypt-failed classification
                    // (HB-660 addendum 5 prescription).
                    if (record.isClosed(result.session)) {
                        throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: message decrypted under a closed session whose identity key is no longer pinned', { peerId });
                    }
                    throw new Error(`Untrusted identity key: ${name}`);
                }
                if (record.isClosed(result.session)) {
                    console.warn('Decrypted message with closed session.');
                }
                winnerKey = result.session.indexInfo.baseKey.toString('base64');
                plaintext = new Uint8Array(result.plaintext);
                // The record write is NOT part of the decrypt
                // (HB-660 addendum 1): the plaintext above is
                // already won, so a store write that fails here is
                // a store failure, not a decrypt failure — folding
                // it into the catch below misreported it as
                // 'signal/decrypt-failed', discarded the plaintext
                // and (via the caller's failure counter) escalated
                // against a healthy session. It is retried once
                // and then surfaced separately; the plaintext is
                // returned either way.
                try {
                    await cipher.storeRecord(record);
                }
                catch (storeErr) {
                    await this.retryStoreWrite(() => cipher.storeRecord(record), storeErr, { peerId });
                }
            }
        }
        catch (err) {
            this.storage.discardPendingPeerIdentity(address);
            if (err instanceof errors_js_1.SignalError)
                throw err;
            // Engine rejections that are really pre-decrypt
            // validation outcomes (HB-609 addenda 22 and 25): a
            // ratchet counter more than the engine's 2000-message
            // window ahead of the stored chain is decided by the
            // counter value alone, before the MAC is checked; and
            // a pre-key envelope carrying OUR OWN base key makes
            // the engine's session lookup throw before any
            // cryptography — our base key is public (we send it in
            // our own envelopes), so echoing it back is never a
            // legitimate peer message. Neither says the stored
            // session is broken, so neither may land as a
            // 'decrypt-failed' escalation strike.
            const engineMessage = describe(err);
            if (engineMessage.includes('Over 2000 messages into the future') ||
                engineMessage.includes('Tried to lookup a session using our basekey')) {
                throw new errors_js_1.SignalError('invalid-ciphertext', `decryptFromPeer: ciphertext rejected before decryption: ${engineMessage}`, { peerId });
            }
            if (engineMessage.includes('Key used already or never filled')) {
                // A consumed message key (HB-627 addendum 3): the
                // engine's own comment names this case — the message
                // was already decrypted once and is being processed
                // twice (a redelivery whose dedup and store traces
                // were both evicted). That is a replay outcome, not
                // evidence the stored session is broken, so it must
                // not land as a 'decrypt-failed' escalation strike
                // that resets the healthy session.
                throw new errors_js_1.SignalError('replayed-message', 'decryptFromPeer: the message key was already consumed by an earlier decrypt of this message', { peerId });
            }
            if (engineMessage.includes('Invalid PreKey ID')) {
                // A pre-key envelope naming a one-time pre-key we
                // no longer hold (HB-609 addendum 29 facet b): the
                // engine's session build fails in its LOAD phase,
                // before any session state is touched — the same
                // load-phase family as the missing signed pre-key
                // the adapter already reports structurally. The
                // message layer answers it with a bundled retry
                // receipt and never counts it as a decrypt failure.
                throw new errors_js_1.SignalError('missing-pre-key', 'decryptFromPeer: pre-key envelope names a one-time pre-key that is not stored', { peerId });
            }
            if (msgChainConsumed && engineMessage.includes('No matching sessions found for message')) {
                // A redelivery whose key is already consumed
                // (HB-627 addendum 3, ratchet arm): the engine's
                // per-session attempts bury the MessageCounterError
                // ('Key used already or never filled') and surface
                // only the aggregate no-match, but the pre-check
                // above proved the message is addressed to a known
                // receiving chain at a counter that chain has
                // already passed — the replay signature, disjoint
                // from the addendum 35 in-window MAC case below.
                throw new errors_js_1.SignalError('replayed-message', 'decryptFromPeer: the message key was already consumed by an earlier decrypt of this message', { peerId });
            }
            if (msgChainKnown && engineMessage.includes('No matching sessions found for message')) {
                // A MAC failure on a KNOWN open receiving chain
                // (HB-609 addendum 35): the pre-check above proved
                // the ephemeral key names a stored receiving chain
                // and the counter is the in-window next one, so
                // the engine's blanket no-match can only be its
                // MAC check failing on that chain — a content
                // failure (transit corruption, a buggy sender),
                // not evidence the stored session is broken.
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a known receiving chain', { peerId });
            }
            if (msgChainFresh &&
                (engineMessage.includes('No matching sessions found for message') || engineMessage.includes('Bad MAC'))) {
                // A MAC failure on a provably FRESH receiving chain
                // (HB-609 addendum 40): the pre-check proved the
                // ephemeral key opens a new chain whose
                // previousCounter exactly continues the stored
                // chain, so the engine's failure can only be its
                // MAC check on that new chain — the addendum 35
                // content failure, one ratchet step earlier.
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a fresh receiving chain', { peerId });
            }
            if (kind === 'pkmsg' && engineMessage.includes('Bad MAC')) {
                // A MAC failure inside a pre-key envelope (HB-609
                // addendum 41): the engine builds the incoming
                // session in memory and fails the inner message's
                // MAC BEFORE storing the record or removing the
                // one-time pre-key, so no stored state was touched
                // at all — the same content failure as addendum 35,
                // never evidence the stored session is broken.
                throw new errors_js_1.SignalError('invalid-ciphertext', 'decryptFromPeer: pre-key message fails its inner MAC before any session is stored', { peerId });
            }
            throw new errors_js_1.SignalError('decrypt-failed', `failed to decrypt message from peer: ${engineMessage}`, { peerId });
        }
        if (sessionSnapshot !== undefined) {
            await this.restoreNonWinningSessions(address, sessionSnapshot, winnerKey);
        }
        // A session-record write that failed INSIDE the engine's
        // atomic pkmsg decrypt (HB-660 addendum 3): the plaintext is
        // already won and the pre-key is intact, so the write is
        // retried once here and a still-failing one surfaces as
        // signal/store-failed via retryStoreWrite — never as a
        // decrypt failure, never counting toward escalation. A
        // deferred one-time pre-key removal only runs once the
        // session is durably stored; when the store never recovers
        // the key stays, and a byte-identical redelivery rebuilds
        // the session from it.
        let storeRecovered = true;
        for (const { id, payload, error } of failedStoreSessions) {
            const recovered = await this.retryStoreWrite(() => this.store.saveSession(id, payload), error, { peerId });
            if (!recovered)
                storeRecovered = false;
        }
        if (storeRecovered) {
            for (const id of deferredPreKeyRemovals) {
                await this.retryStoreWrite(() => this.store.removePreKey(id), new Error('one-time pre-key removal deferred: the session store failed during the pkmsg decrypt'), { peerId, preKeyId: id });
            }
        }
        // A one-time pre-key removal that failed after a successful
        // pkmsg decrypt (HB-660 addendum 2): the plaintext is already
        // won, so the removal is retried once here and a still-failing
        // one surfaces as signal/store-failed via retryStoreWrite —
        // never as a decrypt failure. A pre-key that still cannot be
        // removed lingers in the store: it is consumed on the next
        // re-key for this peer, and the session underneath it is
        // already stored and healthy.
        for (const { id, error } of failedPreKeyRemovals) {
            await this.retryStoreWrite(() => this.store.removePreKey(id), error, { peerId, preKeyId: id });
        }
        // A first-contact pkmsg stages the sender's pin during the
        // engine's incoming-session build; it becomes durable only
        // now that the decrypt succeeded (HB-550 facet). A commit
        // failure must NOT discard the plaintext (HB-660): by this
        // point the engine has already saved the advanced session
        // and consumed the one-time pre-key, so reporting the decrypt
        // as failed loses the message permanently — a byte-identical
        // redelivery can never decrypt again. Retry the commit once;
        // if it still fails, return the plaintext anyway and leave
        // the pin staged, so the next successful operation for this
        // peer commits it then.
        try {
            await this.storage.commitPendingPeerIdentity(address);
        }
        catch {
            try {
                await this.storage.commitPendingPeerIdentity(address);
            }
            catch (commitError) {
                // Pin stays staged in the adapter; the plaintext won.
                // HB-660 add. 7: this was the ONE post-decrypt store
                // write whose failure left no trace — every sibling
                // failure surfaces on the host seam (add. 1 /
                // HB-712 add. 2). Surface it the same way, exactly
                // once, without taking the plaintext back: a pin
                // that never commits is lost across a restart, and
                // the host cannot tell "committed" from "lost"
                // unless the seam says so.
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `peer identity pin commit failed after a successful decrypt: ${describe(commitError)}`, { peerId }));
            }
        }
        return plaintext;
    }
    /**
     * Best-effort read of the raw stored session record; undefined
     * when absent or unreadable. A failed read is retried once and
     * then surfaced on the host seam (HB-712 addendum 2): a silent
     * skip leaves the live session's collateral ratchet damage in
     * place with no trace, exactly as if no snapshot had existed.
     * The read still never throws — the plaintext was already won.
     */
    async snapshotSession(address) {
        try {
            return await this.store.loadSession(address);
        }
        catch (firstError) {
            try {
                return await this.store.loadSession(address);
            }
            catch {
                this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session snapshot load failed after one retry: ${describe(firstError)}`, {
                    peerId: address
                }));
                return undefined;
            }
        }
    }
    /** Surface a restore failure on the host seam without ever throwing (HB-712 addendum 2, JSON.parse facet). */
    noteRestoreFailure(error, address) {
        this.noteStoreFailure(new errors_js_1.SignalError('store-failed', `session restore failed: ${describe(error)}`, { peerId: address }));
    }
    /**
     * Undo the collateral ratchet damage a multi-session decrypt
     * leaves behind (HB-712): every stored session except the one
     * that actually decrypted the message is restored to its
     * snapshot entry. The winner is identified by identity (HB-720):
     * decryptFromPeerLocked passes the winning session's baseKey,
     * as returned by the engine itself, and that key is never
     * guessed — the winner's legitimate chain advance is kept and
     * it is never rolled back (a rollback would resurrect its
     * consumed message keys). When no winner key is supplied the
     * fallback is strict: exactly one session may carry a strictly
     * advanced `used` stamp, otherwise nothing is restored, because
     * `used` is Date.now() at 1 ms resolution and a tie makes the
     * winner unknowable from stamps alone. Sessions the engine
     * dropped are not resurrected. Best-effort by design: a restore
     * failure must never lose a plaintext that was already won.
     */
    async restoreNonWinningSessions(address, snapshotRaw, winnerKey) {
        try {
            const currentRaw = await this.store.loadSession(address);
            if (!currentRaw || currentRaw === snapshotRaw)
                return;
            // A corrupt snapshot or current record skips the restore
            // like any other failure, but not silently (HB-712
            // addendum 2, folded JSON.parse facet): the host is told
            // the live session may still carry the collateral damage.
            let snapshot;
            let current;
            try {
                snapshot = JSON.parse(snapshotRaw);
                current = JSON.parse(currentRaw);
            }
            catch (parseError) {
                this.noteRestoreFailure(parseError, address);
                return;
            }
            if (!isRecord(snapshot) || !isRecord(current))
                return;
            const snapshotSessions = snapshot['_sessions'];
            const currentSessions = current['_sessions'];
            if (!isRecord(snapshotSessions) || !isRecord(currentSessions))
                return;
            const usedOf = (sessions, key) => {
                const entry = sessions[key];
                if (!isRecord(entry))
                    return 0;
                const info = entry['indexInfo'];
                if (!isRecord(info))
                    return 0;
                const used = info['used'];
                return typeof used === 'number' && Number.isFinite(used) ? used : 0;
            };
            // Winner by identity when the engine reported it
            // (HB-720): the baseKey is the record's own key for the
            // session, so this holds under a frozen clock too.
            // Without it, fall back to the strict stamp rule: exactly
            // one session may carry a strictly advanced `used` stamp
            // — the engine stamps only the session that decrypted
            // the message. Zero advanced sessions (a `used` tie,
            // frozen clock, clock skew) or more than one means the
            // winner is unknown: restore nothing rather than guess.
            let winner = winnerKey;
            if (winner === undefined) {
                const advancedKeys = Object.keys(currentSessions).filter((key) => usedOf(currentSessions, key) > usedOf(snapshotSessions, key));
                if (advancedKeys.length !== 1)
                    return;
                winner = advancedKeys[0];
            }
            // HB-712 addendum 3: only an UNKNOWN winner stops the
            // restore. When the winner is known but its entry is no
            // longer in the stored record — a record over the
            // engine's session cap is pruned at save time, and the
            // oldest session, the one a delayed message arrives on,
            // is the first to go — the non-winning sessions still
            // carry the collateral ratchet step this restore exists
            // to repair, and skipping them wedged the LIVE session
            // permanently. The loop below already skips the winner's
            // own key and any entry the current record no longer
            // holds, so a pruned winner simply has nothing to skip.
            if (winner === undefined)
                return;
            let changed = false;
            for (const [key, snapshotEntry] of Object.entries(snapshotSessions)) {
                if (key === winner)
                    continue;
                const currentEntry = currentSessions[key];
                if (currentEntry === undefined)
                    continue;
                if (JSON.stringify(currentEntry) !== JSON.stringify(snapshotEntry)) {
                    currentSessions[key] = snapshotEntry;
                    changed = true;
                }
            }
            if (changed) {
                // The restore save gets the same discipline as every
                // other post-decrypt write (HB-712 addendum 1): one
                // retry via retryStoreWrite, and a still-failing save
                // surfaces on the host seam as signal/store-failed
                // instead of leaving the mutated live session in
                // place with no trace.
                // The restored snapshot entries predate this
                // decrypt's store, so they can carry receiving
                // chains the prune already removed from the
                // current record (HB-1025) — prune the merged
                // record again before it is written back.
                const payload = JSON.stringify(pruneSerializedReceivingChains(current));
                try {
                    await this.store.saveSession(address, payload);
                }
                catch (saveError) {
                    await this.retryStoreWrite(() => this.store.saveSession(address, payload), saveError, { peerId: address });
                }
            }
        }
        catch (restoreError) {
            // Best-effort restore; see the doc comment above. The
            // failure is surfaced on the host seam (HB-712 add. 2),
            // never thrown — the plaintext was already won.
            this.noteRestoreFailure(restoreError, address);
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
        return parseDistributionEnvelope(bytes);
    }
    async createGroupSession(groupId) {
        const group = validateGroupId(groupId);
        return this.serializeOp(`own-group:${group}`, () => this.createGroupSessionLocked(group));
    }
    async createGroupSessionLocked(group) {
        await this.ensureIdentity();
        const stateKey = this.ownSenderKeyId(group);
        // HB-702 addendum 2 (completion): the create path's load and
        // save carry the same wrapping as the other group paths — a
        // throwing host store surfaces as signal/store-failed, never
        // a raw host error.
        const loadedExisting = await this.loadSenderKeyStateWrapped(stateKey);
        // The validated one-read snapshot is what the branch below
        // consults (HB-1004 addendum 43): re-reading
        // `existing.signingPrivateKey` on the stored object let a
        // changing getter take the mint arm and overwrite a live
        // own state.
        const existing = loadedExisting ? assertSenderKeyState(loadedExisting, stateKey) : undefined;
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
        try {
            await this.store.saveSenderKeyState(stateKey, state);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to persist the sender-key state: ${describe(err)}`, { stateKey });
        }
        // A copy, never the saved snapshot object itself (HB-559 facet).
        return { distributionMessage: new Uint8Array(state.distributionMessage), keyId: state.keyId };
    }
    /**
     * Load a sender-key state with the HB-702 wrapping: the group
     * paths below reach the store without an `ensureIdentity()`
     * first, so a store that throws — or no store at all, whose
     * deref throws in place (HB-702 addendum 3) — surfaces as a
     * structured `signal/store-failed`, never a raw host error.
     */
    async loadSenderKeyStateWrapped(stateKey) {
        try {
            return await this.store.loadSenderKeyState(stateKey);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to load the sender-key state: ${describe(err)}`, { stateKey });
        }
    }
    async processGroupDistribution(groupId, senderId, distributionMessage) {
        const group = validateGroupId(groupId);
        const sender = (0, exports.parsePeerId)(senderId);
        // HB-1004 addendum 6: copy the distribution bytes at call
        // time; the locked body decodes them after queueing, and a
        // caller mutating its array in between must not change
        // which chain gets installed.
        if (!isBytes(distributionMessage) || byteLengthOf(distributionMessage) === 0) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message must be a non-empty Uint8Array');
        }
        const snapshot = new Uint8Array(distributionMessage);
        return this.serializeOp(`peer-group:${group}:${sender.address}`, () => this.processGroupDistributionLocked(group, senderId, snapshot));
    }
    async processGroupDistributionLocked(group, senderId, distributionMessage) {
        const sender = (0, exports.parsePeerId)(senderId);
        if (!isBytes(distributionMessage) || byteLengthOf(distributionMessage) === 0) {
            throw new errors_js_1.SignalError('invalid-distribution', 'group distribution message must be a non-empty Uint8Array');
        }
        const state = this.decodeDistribution(distributionMessage);
        const stateKey = this.peerSenderKeyId(group, sender.address);
        const loadedExisting = await this.loadSenderKeyStateWrapped(stateKey);
        // Snapshot before ANY field is consulted (HB-1004 addendum
        // 43): the retired check, the signing-key compare, the
        // skipped-key carry and the retire-on-rotation below all
        // read the same validated values. Re-reading the stored
        // object let a changing keyId getter retire a wrong id and
        // reopen the rollback guard, and changing byte/array
        // getters escaped as raw TypeErrors.
        const existing = loadedExisting ? assertSenderKeyState(loadedExisting, stateKey) : undefined;
        // HB-695 addendum 1: the retired check runs BEFORE the
        // stored-state branch, not only inside its rotation arm —
        // when the stored state is gone (evicted at the store cap
        // while this provider lived on) the rotation arm is never
        // reached, and a stale distribution would be saved as if it
        // were a fresh chain. The live chain's own id is exempt: it
        // is by definition not retired.
        const retiredIds = await this.retiredSenderKeyIdsFor(stateKey);
        if (retiredIds.includes(state.keyId) && !(existing && existing.keyId === state.keyId)) {
            throw new errors_js_1.SignalError('distribution-stale', 'group distribution uses a sender key id that was already replaced by a rotation', { groupId: group, senderId, keyId: state.keyId });
        }
        if (existing) {
            if (existing.keyId === state.keyId) {
                // One key id, one signing identity: a different signing
                // key under the same id is a forgery attempt, not a
                // rotation — rotations carry a fresh key id.
                if (byteLengthOf(existing.signingPublicKey) !== byteLengthOf(state.signingPublicKey) ||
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
                // HB-751 addendum 4: the rotation arm (below) and the
                // fresh arm refuse a chain parked within one
                // chain-jump window of the iteration ceiling, but a
                // RE-DELIVERY had no such guard — a re-delivery
                // jumping the stored chain to MAX - 1 was accepted,
                // and one decrypt then walked it to MAX, locking
                // the (group, sender) chain (the next decrypt would
                // persist MAX + 1, which the state loader refuses,
                // and the genuine re-distribution is stale). A chain
                // that close to the ceiling can never advance
                // usefully, so it is refused here — before the jump
                // cap and the chain-key consistency check, which
                // would otherwise accept a well-formed park.
                if (state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
                    throw new errors_js_1.SignalError('invalid-distribution', 'group distribution re-delivery iteration is too close to the maximum chain iteration', { groupId: group, senderId, iteration: state.iteration });
                }
                // Same chain, iteration at or ahead: a re-delivery. Its
                // (iteration, chainKey) pair must be CONSISTENT with the
                // stored chain (HB-517 addendum 1 facet B, addendum 2,
                // HB-647): step the stored chain key forward to the
                // claimed iteration and compare. A forked chain key at
                // the same iteration, or a stale chain key under an
                // inflated iteration, does not match and is rejected —
                // accepting either would silently fork or desync the
                // receiver's chain until the next rotation.
                const jump = state.iteration - existing.iteration;
                if (jump > MAX_CHAIN_JUMP) {
                    throw new errors_js_1.SignalError('invalid-distribution', 'group distribution iteration is too far ahead of the stored chain to verify', { groupId: group, senderId, iteration: state.iteration });
                }
                let chainKey = existing.chainKey;
                const derivedSkipped = [];
                for (let at = existing.iteration; at < state.iteration; at += 1) {
                    const step = this.stepChain(chainKey);
                    derivedSkipped.push({ iteration: at, messageKey: new Uint8Array(step.messageKey) });
                    chainKey = new Uint8Array(step.nextChainKey);
                }
                if (byteLengthOf(chainKey) !== byteLengthOf(state.chainKey) ||
                    !chainKey.every((byte, index) => byte === state.chainKey[index])) {
                    throw new errors_js_1.SignalError('distribution-mismatch', 'group distribution chain key does not match the stored chain at its claimed iteration', { groupId: group, senderId, iteration: state.iteration });
                }
                // Accept, without losing buffered work (HB-675 and its
                // addendum 1, HB-517 addendum 1 facet A): skipped keys
                // already buffered stay valid — they derive from this
                // same chain — and the iterations this re-delivery jumps
                // over get their message keys derived and buffered too,
                // so a late arrival below the new iteration still
                // decrypts instead of reading as already consumed.
                const carried = existing.skippedMessageKeys.filter((entry) => entry.iteration < state.iteration);
                const carriedIterations = new Set(carried.map((entry) => entry.iteration));
                const merged = [...carried, ...derivedSkipped.filter((entry) => !carriedIterations.has(entry.iteration))];
                while (merged.length > MAX_SKIPPED_MESSAGE_KEYS) {
                    merged.shift();
                }
                state.skippedMessageKeys = merged;
            }
            else {
                // A different keyId from the same sender is a rotation
                // and replaces the chain — unless the id was already
                // retired by an earlier rotation (HB-695): key ids are
                // random and never reused, so a distribution carrying a
                // retired id is a delayed backlog copy of an abandoned
                // chain, and accepting it would roll the receiver off
                // the live chain. That is only safe because the caller
                // guarantees the channel: distributions reach this
                // method solely after decryption from the sender's
                // authenticated 1:1 session (MessagesService rejects a
                // distribution that arrives in the clear and never
                // passes it here).
                if (retiredIds.includes(state.keyId)) {
                    throw new errors_js_1.SignalError('distribution-stale', 'group distribution uses a sender key id that was already replaced by a rotation', { groupId: group, senderId, keyId: state.keyId });
                }
                // HB-751 addendum: a rotation landing within one
                // chain-jump window of the iteration ceiling parks
                // the new chain at the edge of the same brick — its
                // remaining decrypts walk it to MAX, and the next
                // one would persist MAX + 1, which the state loader
                // refuses. A chain that close to the ceiling can
                // never advance usefully, so it is refused here.
                if (state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
                    throw new errors_js_1.SignalError('invalid-distribution', 'group distribution rotation iteration is too close to the maximum chain iteration', { groupId: group, senderId, iteration: state.iteration });
                }
                await this.noteRetiredSenderKeyId(stateKey, existing.keyId);
            }
        }
        else {
            // HB-751 addendum 3: the rotation arm above refuses a chain
            // parked within one chain-jump window of the iteration
            // ceiling, but a FRESH distribution had no such guard — a
            // chain parked that close to the ceiling can never advance
            // usefully (its remaining decrypts walk it to MAX, and the
            // next one would persist MAX + 1, which the state loader
            // refuses), so accepting it bricks the (group, sender)
            // chain exactly like the rotation case. Legitimate senders
            // always start a fresh chain at iteration 0, so a fresh
            // distribution in this window has no legitimate origin.
            if (state.iteration > MAX_KEY_ID - MAX_CHAIN_JUMP) {
                throw new errors_js_1.SignalError('invalid-distribution', 'group distribution fresh iteration is too close to the maximum chain iteration', { groupId: group, senderId, iteration: state.iteration });
            }
        }
        // Same HB-702 wrapping as the load above: a failing persist
        // surfaces as signal/store-failed, never a raw host error.
        try {
            await this.store.saveSenderKeyState(stateKey, state);
        }
        catch (err) {
            if (err instanceof errors_js_1.SignalError)
                throw err;
            throw new errors_js_1.SignalError('store-failed', `failed to persist the sender-key state: ${describe(err)}`, { stateKey });
        }
    }
    /**
     * The retired sender-key ids for a state key, hydrated from
     * the store's durable slot on first use (HB-695 addendum 2).
     * Load-side shape validation mirrors the pre-key slots
     * (HB-625 addendum 3): a host store returning strings or other
     * shapes is rejected here, before the values feed a membership
     * check, and store failures surface as structured SignalErrors
     * (HB-702), never raw host errors.
     */
    async retiredSenderKeyIdsFor(stateKey) {
        if (!this.retiredHydrated.has(stateKey)) {
            if (typeof this.store.loadRetiredSenderKeyIds === 'function') {
                let raw;
                try {
                    raw = await this.store.loadRetiredSenderKeyIds(stateKey);
                }
                catch (err) {
                    if (err instanceof errors_js_1.SignalError)
                        throw err;
                    throw new errors_js_1.SignalError('store-failed', `failed to load the retired sender-key ids: ${describe(err)}`, {
                        stateKey
                    });
                }
                if (raw !== undefined) {
                    if (!Array.isArray(raw)) {
                        throw new errors_js_1.SignalError('corrupt-sender-key-state', 'the store returned an invalid retired sender-key id list', {
                            stateKey
                        });
                    }
                    // HB-1004 addendum 36: validate into a fresh list in
                    // one pass and merge THAT. Validating with .some and
                    // then iterating the live array again let a changing
                    // element getter retire the fresh distribution's own
                    // key id and reject it as stale.
                    const validatedIds = [];
                    for (const id of raw) {
                        // HB-982 addendum 6: bounded iteration — the merge
                        // below retains at most 64, so an enumeration far
                        // past that is corrupt, not work to walk whole.
                        if (validatedIds.length >= MAX_RETIRED_SENDER_KEY_IDS) {
                            throw new errors_js_1.SignalError('corrupt-sender-key-state', 'the store returned too many retired sender-key ids', { stateKey });
                        }
                        if (!isIntegerInRange(id, 0, 0xffffffff)) {
                            throw new errors_js_1.SignalError('corrupt-sender-key-state', 'the store returned an invalid retired sender-key id list', { stateKey });
                        }
                        validatedIds.push(id);
                    }
                    const merged = [...(this.retiredSenderKeyIds.get(stateKey) ?? [])];
                    for (const id of validatedIds) {
                        if (!merged.includes(id))
                            merged.push(id);
                    }
                    while (merged.length > MAX_RETIRED_SENDER_KEY_IDS) {
                        merged.shift();
                    }
                    this.retiredSenderKeyIds.set(stateKey, merged);
                    // HB-695 addendum 6: the hydration path grows the
                    // map by one entry per (group, sender) whose store
                    // answers the retired slot at all — even with an
                    // empty list — while the 1,000-key cap lived only
                    // on the rotation path (noteRetiredSenderKeyId).
                    // A host store answering [] for every sender grew
                    // the map without bound while the hydration memo
                    // beside it stayed capped. Apply the same cap
                    // here: evict the oldest keys past 1,000 and drop
                    // them from the hydration memo too (addendum 5's
                    // lesson), so a later read re-hydrates the evicted
                    // key from its durable slot instead of serving an
                    // empty in-memory list.
                    while (this.retiredSenderKeyIds.size > 1_000) {
                        // Never evict the key this call just hydrated:
                        // it is marked hydrated below, and a hydrated
                        // key with no map entry would serve an empty
                        // list — the addendum 5 blindness in reverse.
                        let evicted = false;
                        for (const candidate of this.retiredSenderKeyIds.keys()) {
                            if (candidate === stateKey)
                                continue;
                            this.retiredSenderKeyIds.delete(candidate);
                            this.retiredHydrated.delete(candidate);
                            evicted = true;
                            break;
                        }
                        if (!evicted)
                            break;
                    }
                }
            }
            // The state key is marked hydrated ONLY once the
            // durable slot has actually been read (HB-695
            // addendum 4): the memo used to be written before the
            // load, so one transient load failure poisoned it for
            // the provider's whole lifetime — every later call
            // skipped the hydration and consulted an in-memory
            // list that had never seen the persisted ids, and
            // the retirement guard went blind to everything a
            // previous life had recorded. A failed load now
            // leaves the key un-hydrated, so the next call
            // retries the read instead of trusting the empty
            // list.
            if (this.retiredHydrated.size >= 1_000) {
                const oldest = this.retiredHydrated.values().next();
                if (!oldest.done)
                    this.retiredHydrated.delete(oldest.value);
            }
            this.retiredHydrated.add(stateKey);
        }
        return this.retiredSenderKeyIds.get(stateKey) ?? [];
    }
    /** Remember a replaced sender-key id so a stale copy of its distribution is rejected later (HB-695). */
    async noteRetiredSenderKeyId(stateKey, keyId) {
        // Hydrate first, so the persisted write below carries the
        // merged list instead of clobbering ids a previous life
        // recorded (HB-695 addendum 2).
        await this.retiredSenderKeyIdsFor(stateKey);
        let retired = this.retiredSenderKeyIds.get(stateKey);
        if (retired === undefined) {
            if (this.retiredSenderKeyIds.size >= 1_000) {
                const oldest = this.retiredSenderKeyIds.keys().next();
                if (!oldest.done) {
                    this.retiredSenderKeyIds.delete(oldest.value);
                    // HB-695 addendum 5: the evicted key must leave the
                    // hydration memo too. While the memo kept it, the
                    // next read served the (now empty) in-memory list
                    // instead of re-reading the durable slot, so the
                    // ids a previous life had retired were forgotten
                    // and a stale distribution was accepted as a
                    // rotation, rolling the chain back.
                    this.retiredHydrated.delete(oldest.value);
                }
            }
            retired = [];
            this.retiredSenderKeyIds.set(stateKey, retired);
        }
        if (!retired.includes(keyId)) {
            retired.push(keyId);
            while (retired.length > MAX_RETIRED_SENDER_KEY_IDS) {
                retired.shift();
            }
        }
        if (typeof this.store.saveRetiredSenderKeyIds === 'function') {
            try {
                await this.store.saveRetiredSenderKeyIds(stateKey, [...retired]);
            }
            catch (err) {
                if (err instanceof errors_js_1.SignalError)
                    throw err;
                throw new errors_js_1.SignalError('store-failed', `failed to persist the retired sender-key ids: ${describe(err)}`, {
                    stateKey
                });
            }
        }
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
        const snapshot = validatePlaintext(plaintext, 'encryptForGroup');
        return this.serializeOp(`own-group:${group}`, () => this.encryptForGroupLocked(group, snapshot));
    }
    async encryptForGroupLocked(group, plaintext) {
        const data = validatePlaintext(plaintext, 'encryptForGroup');
        const stateKey = this.ownSenderKeyId(group);
        const loaded = await this.loadSenderKeyStateWrapped(stateKey);
        // The guard returns a one-read copy (HB-559, HB-1004
        // addendum 43): the chain advance below mutates the copy,
        // never a live-reference store object, and no field is
        // re-read from the stored object after validation.
        const state = loaded ? assertSenderKeyState(loaded, stateKey) : undefined;
        if (!state || !state.signingPrivateKey) {
            throw new errors_js_1.SignalError('no-sender-key', 'encryptForGroup: no sender-key state exists for this group; call createGroupSession first', { groupId: group });
        }
        // HB-751 addendum 2: a chain parked AT the iteration ceiling
        // passes the load assertion (which allows MAX), but this
        // encrypt would persist MAX + 1 — a value the loader refuses
        // forever after, bricking the chain with no in-API recovery
        // (createGroupSession loads through the same assertion).
        // Refuse the encrypt instead of persisting the brick; the
        // envelope for iteration MAX would be refused by every
        // receiver's distribution/message bounds anyway.
        if (state.iteration >= MAX_KEY_ID) {
            throw new errors_js_1.SignalError('corrupt-sender-key-state', 'encryptForGroup: the sender-key chain is parked at the maximum iteration and cannot advance', { groupId: group, iteration: state.iteration });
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
        // HB-751: same bound as the distribution decode — an
        // envelope at MAX_KEY_ID would advance the stored chain to
        // MAX + 1, which the state loader refuses forever after.
        if (!isIntegerInRange(record['iteration'], 0, MAX_KEY_ID - 1))
            fail('iteration is out of range');
        const ciphertextField = record['ciphertext'];
        const signatureField = record['signature'];
        if (typeof ciphertextField !== 'string' || !BASE64_PATTERN.test(ciphertextField))
            fail('ciphertext is not base64');
        // HB-982 addendum 7: 64 bytes encode to at most 88 chars —
        // cap before the regex scan and decode allocation.
        if (typeof signatureField !== 'string' || signatureField.length > 88 || !BASE64_PATTERN.test(signatureField)) {
            fail('signature exceeds the maximum encoded length for 64 bytes');
        }
        const ciphertext = new Uint8Array(Buffer.from(ciphertextField, 'base64'));
        const signature = new Uint8Array(Buffer.from(signatureField, 'base64'));
        if (byteLengthOf(ciphertext) === 0)
            fail('ciphertext is empty');
        if (byteLengthOf(signature) !== 64)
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
        // HB-1004 addendum 48: validate + copy synchronously at
        // the call boundary, before queueing (see decryptFromPeer).
        const snapshot = validateCiphertextBody(body, 'decryptFromGroup');
        return this.serializeOp(`peer-group:${group}:${sender.address}`, () => this.decryptFromGroupLocked(group, senderId, snapshot));
    }
    async decryptFromGroupLocked(group, senderId, body) {
        const sender = (0, exports.parsePeerId)(senderId);
        const data = validateCiphertextBody(body, 'decryptFromGroup');
        const envelope = this.decodeGroupMessage(data);
        const stateKey = this.peerSenderKeyId(group, sender.address);
        const loaded = await this.loadSenderKeyStateWrapped(stateKey);
        const validated = loaded ? assertSenderKeyState(loaded, stateKey) : undefined;
        if (!validated) {
            throw new errors_js_1.SignalError('no-sender-key', 'decryptFromGroup: no sender-key state for this sender in this group; process their distribution message first', { groupId: group, senderId });
        }
        // The guard's snapshot is already a copy (HB-559, HB-1004
        // addendum 43): the skipped-key splice and chain advance
        // below run before the decrypt, and a failed decrypt throws
        // without saving — mutating the stored object in place
        // would already have consumed the key, making the genuine
        // message unretryable.
        const state = validated;
        if (envelope.keyId !== state.keyId) {
            // A ciphertext under a sender key we have not learned
            // yet (rotation raced ahead of the distribution
            // message) is a pre-decrypt validation outcome
            // (HB-609 addendum 20): the sender-key state we hold
            // is simply not the one this was made under, which
            // says nothing about the peer's 1:1 session health —
            // the same class as having no sender-key state at all.
            throw new errors_js_1.SignalError('no-sender-key', 'group ciphertext was made under a different sender key than the stored one', {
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
                // A group CONTENT failure (HB-609 addendum 28):
                // the signature covers the ciphertext, so a
                // mismatch is transit/relay corruption or a buggy
                // sender — the stored sender-key state was loaded
                // fine and matches the envelope's key id, so this
                // says nothing about the peer's session health and
                // takes the non-strike validation class, mirroring
                // addendum 20's load-phase classification.
                throw new errors_js_1.SignalError('invalid-ciphertext', 'group ciphertext signature does not verify', {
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
                // A group iteration the chain has already passed
                // (HB-627 addendum 4): the mirror of the 1:1
                // consumed-key classification (addendum 3). The
                // stanza is a redelivery of a message already
                // committed once — its dedup and store traces were
                // both evicted, or it would never have reached
                // decryption — so it is a replay outcome, never a
                // strike against the sender's session.
                throw new errors_js_1.SignalError('replayed-message', 'group ciphertext iteration was already consumed', {
                    groupId: group,
                    senderId,
                    iteration: envelope.iteration
                });
            }
            else {
                if (envelope.iteration - state.iteration > MAX_CHAIN_JUMP) {
                    // Same classification as the key-id mismatch
                    // above (HB-609 addendum 20): a chain jump past
                    // the cap means the sender-key chain we hold is
                    // not the one this ciphertext belongs to yet —
                    // a pre-decrypt validation outcome, not evidence
                    // the peer's 1:1 session is broken.
                    throw new errors_js_1.SignalError('no-sender-key', 'group ciphertext iteration is too far ahead of the stored chain', {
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
            let plaintext;
            try {
                plaintext = engine_api_js_1.engine.crypto.decrypt(cipherKey, Buffer.from(envelope.ciphertext), iv);
            }
            catch {
                // A validly-signed ciphertext that does not
                // decrypt under the derived message key (HB-609
                // addendum 28 facet B2): the sender signed a body
                // its own chain cannot open — a content failure,
                // not evidence the stored sender-key state or the
                // peer's 1:1 session is broken.
                throw new errors_js_1.SignalError('invalid-ciphertext', 'group ciphertext does not decrypt under the derived message key', {
                    groupId: group,
                    senderId
                });
            }
            const decrypted = new Uint8Array(plaintext);
            // The state write is NOT part of the decrypt (HB-660
            // addendum 1, group path): the plaintext is already
            // won, so a failing save is a store failure, not a
            // decrypt failure — folding it into the catch below
            // misreported it as 'signal/decrypt-failed' and
            // discarded the plaintext. It is retried once and
            // then surfaced separately; the plaintext is returned
            // either way, and the unsaved chain state means a
            // redelivery derives the same message key again.
            try {
                await this.store.saveSenderKeyState(stateKey, state);
            }
            catch (storeErr) {
                await this.retryStoreWrite(() => this.store.saveSenderKeyState(stateKey, state), storeErr, {
                    groupId: group,
                    senderId
                });
            }
            return decrypted;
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