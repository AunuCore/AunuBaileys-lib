"use strict";
// App-state patch builder (SyncData subset).
//
// A patch is one mutation against a named collection: the action is
// encoded as a SyncActionData protobuf (index JSON + SyncActionValue),
// encrypted with the value encryption key (AES-256-CBC, IV prefixed),
// MACed, folded into the collection's LT-hash state, and sent as a
// SyncdPatch protobuf inside a 'w:sync:app:state' iq.
//
// Key material is NOT part of the v3 credentials yet, so the patcher
// takes an optional keys provider. Without one, every send throws
// 'service/requires-app-state-keys' — an honest recorded debt, never a
// silently dropped or fabricated patch.
//
// The LT-hash update here is the v3 subset the design brief fixes:
// each value MAC is expanded to the 128-byte hash width with
// HMAC-SHA256 and added/subtracted limb-wise (uint16, mod 2^16). Byte
// compatibility of this expansion with the server-side LT hash is
// verification debt; the MAC chain (index/value/snapshot/patch) follows
// the recorded construction facts exactly.
Object.defineProperty(exports, "__esModule", { value: true });
exports.boolAction = exports.AppStatePatcher = exports.SYNC_ACTION_FIELD = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const proto_js_1 = require("../kernel/session/proto.js");
const iq_js_1 = require("./iq.js");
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
    favorites: 56
});
const OPERATION_VALUE = { SET: 0, REMOVE: 1 };
/** MAC operation byte (construction fact): SET = 0x01, REMOVE = 0x02. */
const OPERATION_MAC_BYTE = { SET: 0x01, REMOVE: 0x02 };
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
/** Expand a 32-byte value MAC to the hash width with HMAC-SHA256 blocks. */
const expandMac = (valueMac) => {
    const out = new Uint8Array(HASH_WIDTH);
    for (let block = 0; block < HASH_WIDTH / 32; block++) {
        out.set(hmacSha256(valueMac, new Uint8Array([block])), block * 32);
    }
    return out;
};
/** Add (sign=+1) or subtract (sign=-1) an expanded MAC from the hash, limb-wise. */
const mixHash = (hash, expanded, sign) => {
    const out = new Uint8Array(HASH_WIDTH);
    const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const hashView = view(hash);
    const expView = view(expanded);
    const outView = view(out);
    for (let limb = 0; limb < HASH_WIDTH / 2; limb++) {
        const value = (hashView.getUint16(limb * 2, false) + sign * expView.getUint16(limb * 2, false)) & 0xffff;
        outView.setUint16(limb * 2, value, false);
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
        Array.isArray(state) ||
        typeof version !== 'number' ||
        !Number.isInteger(version) ||
        version < 0 ||
        // HB-593 add. 2: cap below the uint32 wrap. The MACs fold
        // versionBytes' low word while the iq attr, the patch
        // varint and the stored state carry the full value, so a
        // version at or past 2^32 - 1 builds a patch whose MAC the
        // server can never verify against the version it sees.
        version > 0xfffffffe ||
        !(hash instanceof Uint8Array) ||
        // HB-1004 addendum 158: judge the intrinsic length — a
        // Proxy-wrapped hash view made the plain length read
        // (and the copy below) throw a raw TypeError.
        (0, safe_render_js_1.intrinsicByteLength)(hash) !== HASH_WIDTH ||
        !(indexValueMap instanceof Map)) {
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
            if (typeof key !== 'string' || key.length === 0 || !(value instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(value) !== 32) {
                throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection state must carry an integer version, a 128-byte hash and an index map', { collection });
            }
            entries.push([key, (0, safe_render_js_1.copyIntrinsicBytes)(value)]);
        }
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'app-state collection state index map could not be read (an accessor threw)', { collection });
    }
    return {
        version: version,
        hash: (0, safe_render_js_1.copyIntrinsicBytes)(hash),
        indexValueMap: new Map(entries)
    };
};
class AppStatePatcher {
    port;
    keysProvider;
    name = 'appstate';
    states = new Map();
    /** Per-collection tail of the apply queue: patches to one collection run in order. */
    applyQueue = new Map();
    /** HB-982 addendum 99: unsettled patches per collection (running plus queued); entries drop as their patches settle, and dispose() clears the map with the queue. */
    applyQueueDepth = new Map();
    /** Bumped by dispose() so patches still queued at dispose never compute or send (HB-631 add. 2). */
    generation = 0;
    constructor(port, keysProvider) {
        this.port = port;
        this.keysProvider = keysProvider;
        // HB-785: a null port used to be stored verbatim and surface
        // as a raw TypeError on the first applyPatch (port.query), so
        // refuse it at construction with a structured error instead
        // (mirrors HB-776 GroupsService).
        if (typeof port !== 'object' || port === null || Array.isArray(port)) {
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
        if (typeof querySlot !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher port.query must be a function', {});
        }
        if (keysProvider !== undefined) {
            if (typeof keysProvider !== 'object' || keysProvider === null || Array.isArray(keysProvider)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher keysProvider must be an object with a keys() method', {});
            }
            let keysSlot;
            try {
                keysSlot = keysProvider.keys;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher keysProvider.keys could not be read', {});
            }
            if (typeof keysSlot !== 'function') {
                throw new errors_js_1.KernelError('service/invalid-request', 'AppStatePatcher keysProvider must be an object with a keys() method', {});
            }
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
        try {
            return this.keysProvider?.keys();
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider threw when its keys were read', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
    }
    callState(collection) {
        try {
            return this.keysProvider?.state?.(collection);
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/app-state-provider-failed', 'the app-state keys provider threw when its collection state was read', {
                collection,
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
    }
    requireKeys() {
        const provided = this.callKeys();
        if (!provided || typeof provided !== 'object' || Array.isArray(provided)) {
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
            return value instanceof Uint8Array ? (0, safe_render_js_1.copyIntrinsicBytes)(value) : value;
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
            if (!(keys[field] instanceof Uint8Array) || keys[field].length === 0) {
                throw new errors_js_1.KernelError('service/requires-app-state-keys', `app-state key material is missing a usable ${field}`, { field });
            }
        }
        if (!(keys.keyId instanceof Uint8Array) || keys.keyId.length === 0) {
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
     * HB-1004 add. 44: read every spec field exactly once into a
     * plain copy. The guards and the encoder used to re-read the
     * caller's object (index elements, timestampMs, deviceIndex,
     * collection), so a getter flipping between reads defeated
     * the index-element guard, fed NaN to the timestamp varint,
     * or committed the patch against a different collection.
     */
    snapshotSpec(spec) {
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
            return spec;
        }
        // HB-1004 addendum 143: a throwing spec getter (or index
        // element getter) takes the structured invalid-request
        // refusal instead of escaping the snapshot raw.
        try {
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
            if (Array.isArray(index)) {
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
            const actionInnerSnapshot = actionInner instanceof Uint8Array && (0, safe_render_js_1.intrinsicByteLength)(actionInner) <= MAX_ACTION_INNER_BYTES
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
            if (error instanceof errors_js_1.KernelError) {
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
        if (!spec || Array.isArray(spec) || !(0, iq_js_1.isCleanIdentifier)(spec.collection) || !Array.isArray(spec.index) || spec.index.length === 0 || spec.index.length > MAX_INDEX_PARTS) {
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
        if (spec.timestampMs !== undefined && (!Number.isSafeInteger(spec.timestampMs) || spec.timestampMs < 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state timestampMs must be a non-negative safe integer when present', {});
        }
        if (!Number.isSafeInteger(spec.apiVersion) || spec.apiVersion < 1) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state apiVersion must be a positive safe integer', {});
        }
        if (!Number.isSafeInteger(spec.actionField) || spec.actionField < 1 || spec.actionField > MAX_ACTION_FIELD) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state actionField must be a positive safe integer within the wire field range', {});
        }
        if (spec.deviceIndex !== undefined && (!Number.isSafeInteger(spec.deviceIndex) || spec.deviceIndex < 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'app-state deviceIndex must be a non-negative safe integer when present', {});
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
        if (spec.actionInner instanceof Uint8Array && (0, safe_render_js_1.intrinsicByteLength)(spec.actionInner) > MAX_ACTION_INNER_BYTES) {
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
        // the collection needs a resync.
        if (base.version >= 0xffffffff) {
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
            base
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
            return this.applyPatchOnce(spec);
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
    async applyPatchOnce(spec) {
        const { node, nextState, base } = this.computePatch(spec);
        const result = await (0, thenable_js_1.adoptThenable)(this.port.query(node));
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
        // the state object outright and dispose() drops it, both
        // bypassing this collection's apply queue, so either can land
        // while this patch is in flight. If the live entry is no longer
        // the exact object the patch was computed from, the commit is
        // dropped — the patch WAS accepted by the server, but folding
        // its stale nextState over the resynced snapshot (or
        // resurrecting state after dispose) would desync the
        // collection again; the next patch recomputes from the
        // resynced state, which is the correct base.
        if (this.states.get(spec.collection) === base) {
            base.version = nextState.version;
            base.hash = nextState.hash;
            base.indexValueMap = nextState.indexValueMap;
        }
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
//# sourceMappingURL=appstate.js.map