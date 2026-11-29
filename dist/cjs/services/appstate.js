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
const proto_js_1 = require("../kernel/session/proto.js");
const iq_js_1 = require("./iq.js");
/** SyncActionValue field numbers (wire facts from the generated schema). */
exports.SYNC_ACTION_FIELD = {
    star: 2,
    contact: 3,
    mute: 4,
    pin: 5,
    archive: 17,
    markRead: 20,
    clearChat: 21,
    deleteChat: 22,
    favorites: 56
};
const OPERATION_VALUE = { SET: 0, REMOVE: 1 };
/** MAC operation byte (construction fact): SET = 0x01, REMOVE = 0x02. */
const OPERATION_MAC_BYTE = { SET: 0x01, REMOVE: 0x02 };
const HASH_WIDTH = 128;
const MAX_COLLECTIONS = 16;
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
const freshState = () => {
    return { version: 0, hash: new Uint8Array(HASH_WIDTH), indexValueMap: new Map() };
};
class AppStatePatcher {
    port;
    keysProvider;
    name = 'appstate';
    states = new Map();
    /** Per-collection tail of the apply queue: patches to one collection run in order. */
    applyQueue = new Map();
    constructor(port, keysProvider) {
        this.port = port;
        this.keysProvider = keysProvider;
    }
    start() { }
    dispose() {
        this.states.clear();
        this.applyQueue.clear();
    }
    /** True when key material is available and patches can be sent. */
    get hasKeys() {
        return this.keysProvider?.keys() !== undefined;
    }
    requireKeys() {
        const keys = this.keysProvider?.keys();
        if (!keys) {
            throw new errors_js_1.KernelError('service/requires-app-state-keys', 'app-state patches need app-state sync keys, which the v3 credentials do not carry yet; supply an AppStateKeysProvider to enable this surface', {});
        }
        for (const field of ['indexKey', 'valueEncryptionKey', 'valueMacKey', 'snapshotMacKey', 'patchMacKey']) {
            if (!(keys[field] instanceof Uint8Array) || keys[field].length === 0) {
                throw new errors_js_1.KernelError('service/requires-app-state-keys', `app-state key material is missing a usable ${field}`, { field });
            }
        }
        if (!(keys.keyId instanceof Uint8Array) || keys.keyId.length === 0) {
            throw new errors_js_1.KernelError('service/requires-app-state-keys', 'app-state key material is missing a usable keyId', { field: 'keyId' });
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
        const provided = this.keysProvider?.state?.(collection);
        const state = provided
            ? {
                version: provided.version,
                hash: provided.hash.length === HASH_WIDTH ? new Uint8Array(provided.hash) : new Uint8Array(HASH_WIDTH),
                indexValueMap: new Map(provided.indexValueMap)
            }
            : freshState();
        this.states.set(collection, state);
        return state;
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
        return this.computePatch(spec).node;
    }
    /** Read-only snapshot of a collection's local LT state, or undefined when never patched. */
    collectionState(collection) {
        const state = this.states.get(collection);
        if (!state) {
            return undefined;
        }
        return { version: state.version, hash: new Uint8Array(state.hash), indexValueMap: new Map(state.indexValueMap) };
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
        if (typeof collection !== 'string' || collection.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'resync needs a non-empty collection name', {});
        }
        if (!snapshot ||
            !Number.isInteger(snapshot.version) ||
            snapshot.version < 0 ||
            !(snapshot.hash instanceof Uint8Array) ||
            snapshot.hash.length !== HASH_WIDTH ||
            !(snapshot.indexValueMap instanceof Map)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'resync needs a valid collection snapshot (integer version, 128-byte hash, index map)', { collection });
        }
        this.states.set(collection, {
            version: snapshot.version,
            hash: new Uint8Array(snapshot.hash),
            indexValueMap: new Map(snapshot.indexValueMap)
        });
    }
    /**
     * Compute the patch node and the post-patch state for a spec,
     * without touching live state. Everything is folded on copies of
     * the collection's version, hash and index map; the caller commits
     * `nextState` only after the server accepts the patch.
     */
    computePatch(spec) {
        const keys = this.requireKeys();
        if (!spec || typeof spec.collection !== 'string' || spec.collection.length === 0 || !Array.isArray(spec.index) || spec.index.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'a patch needs a collection name and a non-empty index', {});
        }
        const base = this.stateFor(spec.collection);
        let version = base.version;
        // Plain Uint8Array defaults to the ArrayBufferLike buffer type;
        // the copy constructor preserves it, so annotate explicitly —
        // mixHash returns a fresh ArrayBuffer-backed array, which must
        // stay assignable to this variable.
        let hash = new Uint8Array(base.hash);
        const indexValueMap = new Map(base.indexValueMap);
        const indexBytes = new TextEncoder().encode(JSON.stringify(spec.index));
        const timestamp = spec.timestampMs !== undefined && Number.isFinite(spec.timestampMs) ? Math.trunc(spec.timestampMs) : Date.now();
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
        const patch = new proto_js_1.ProtoWriter()
            .bytesField(1, new proto_js_1.ProtoWriter().varintField(1, version).finish())
            .bytesField(2, mutation)
            .bytesField(4, snapshotMac)
            .bytesField(5, patchMac)
            .bytesField(6, keyIdMessage)
            .finish();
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
            nextState: { version, hash, indexValueMap }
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
        if (!spec || typeof spec.collection !== 'string' || spec.collection.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'a patch needs a collection name and a non-empty index', {});
        }
        const prior = this.applyQueue.get(spec.collection) ?? Promise.resolve();
        const run = prior.catch(() => { }).then(() => this.applyPatchOnce(spec));
        this.applyQueue.set(spec.collection, run);
        void run.then(() => {
            if (this.applyQueue.get(spec.collection) === run)
                this.applyQueue.delete(spec.collection);
        }, () => {
            if (this.applyQueue.get(spec.collection) === run)
                this.applyQueue.delete(spec.collection);
        });
        return run;
    }
    async applyPatchOnce(spec) {
        const { node, nextState } = this.computePatch(spec);
        const result = await this.port.query(node);
        if (!result || result.tag !== 'iq') {
            throw new errors_js_1.KernelError('service/invalid-response', 'app-state patch received no usable iq response', { collection: spec.collection });
        }
        if (result.attrs?.type === 'error') {
            throw new errors_js_1.KernelError('iq/error', 'app-state patch was rejected by the server', { collection: spec.collection });
        }
        // Commit only now that the server accepted the patch: a failed
        // send leaves the local version, hash and index map exactly as
        // they were, so the next patch reuses the same base version
        // instead of desyncing permanently.
        const state = this.stateFor(spec.collection);
        state.version = nextState.version;
        state.hash = nextState.hash;
        state.indexValueMap = nextState.indexValueMap;
    }
    generateMac(operation, data, keys) {
        const keyData = concatBytes([new Uint8Array([OPERATION_MAC_BYTE[operation]]), keys.keyId]);
        const trailer = new Uint8Array(8);
        trailer[7] = keyData.length;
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