"use strict";
// Pluggable persistence contract for the signal layer.
//
// The provider keeps no state of its own beyond an identity-bootstrap
// memo: identity material, pre-keys, 1:1 sessions, peer trust records
// and group sender-key states all live behind this interface, so a
// host can back the provider with memory, disk, or a database without
// the provider noticing. Session records are stored as an opaque
// serialized string produced by the engine — the store never needs to
// understand their contents.
Object.defineProperty(exports, "__esModule", { value: true });
exports.assertSenderKeyStateConsistent = exports.intrinsicByteLength = void 0;
const engine_api_js_1 = require("./engine-api.js");
// HB-1004 addenda 66/69: an own-property `length`/`byteLength`
// shadow on a host-supplied Uint8Array lies about the view size —
// a 1-byte array claiming 33 passed exact-length guards, and
// Buffer.from then copied bytes from outside the view. The
// intrinsic TypedArray getter reads the real view length.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
/** The view's real byte length, immune to own-property shadowing. */
const intrinsicByteLength = (bytes) => typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
exports.intrinsicByteLength = intrinsicByteLength;
/**
 * Save-boundary consistency guard for sender-key states (HB-625
 * addendum 12), shared by both bundled SignalStore implementations.
 * Shape guards alone let a host save a state the provider then
 * refuses on every load (`signal/corrupt-sender-key-state`): a
 * skipped entry at or ahead of the chain iteration (a replay hole),
 * a distribution snapshot that is garbage, belongs to another
 * chain, leads this state, or is not its ancestor within one
 * chain-jump budget, and a signing private key that is not the
 * pair of the signing public key. This mirrors the provider's load
 * guard exactly, so a state accepted here is a state a load will
 * accept. Callers shape-validate first (exact lengths, ranges,
 * duplicate skipped iterations, the distribution size cap); this
 * guard assumes those shapes and reports through the caller's own
 * structured error via `fail`.
 */
const assertSenderKeyStateConsistent = (state, fail) => {
    for (const entry of state.skippedMessageKeys) {
        if (entry.iteration >= state.iteration) {
            fail('a skipped message key entry is not behind the chain iteration');
        }
    }
    const distribution = state.distributionMessage;
    if (distribution !== undefined) {
        let parsed;
        try {
            parsed = JSON.parse(new TextDecoder().decode(distribution));
        }
        catch {
            fail('distributionMessage is not a valid distribution envelope');
        }
        const record = parsed;
        if (!record || typeof record !== 'object' || Array.isArray(record) || record['v'] !== 1) {
            fail('distributionMessage is not a valid distribution envelope');
        }
        const snapshot = record;
        const snapshotKeyId = snapshot['keyId'];
        const snapshotIteration = snapshot['iteration'];
        if (typeof snapshotKeyId !== 'number' ||
            !Number.isInteger(snapshotKeyId) ||
            snapshotKeyId < 0 ||
            snapshotKeyId > 0xffffffff ||
            typeof snapshotIteration !== 'number' ||
            !Number.isInteger(snapshotIteration) ||
            snapshotIteration < 0 ||
            snapshotIteration > 0x7ffffffe) {
            fail('distributionMessage is not a valid distribution envelope');
        }
        const decodeField = (value, exactLength, publicKey) => {
            if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
                fail('distributionMessage is not a valid distribution envelope');
            }
            const bytes = new Uint8Array(Buffer.from(value, 'base64'));
            if (bytes.byteLength !== exactLength || (publicKey && bytes[0] !== 0x05)) {
                fail('distributionMessage is not a valid distribution envelope');
            }
            return bytes;
        };
        const snapshotChainKey = decodeField(snapshot['chainKey'], 32, false);
        const snapshotSigningKey = decodeField(snapshot['signingPublicKey'], 33, true);
        if (snapshotKeyId !== state.keyId ||
            !snapshotSigningKey.every((byte, index) => byte === state.signingPublicKey[index])) {
            fail('distributionMessage does not belong to this sender-key state');
        }
        if (snapshotIteration > state.iteration) {
            fail('distributionMessage iteration is ahead of this sender-key state');
        }
        // Ancestry within one chain-jump budget (the provider's
        // MAX_CHAIN_JUMP), the same recorded residue past it: a
        // larger lag is accepted unverified rather than letting a
        // stored iteration turn the guard into the resource sink.
        const lag = state.iteration - snapshotIteration;
        if (lag <= 1_000) {
            let stepped = snapshotChainKey;
            for (let step = 0; step < lag; step += 1) {
                stepped = engine_api_js_1.engine.crypto.calculateMAC(Buffer.from(stepped), Buffer.from([0x02]));
            }
            if (!stepped.every((byte, index) => byte === state.chainKey[index])) {
                fail('distributionMessage chainKey is not an ancestor of this sender-key state');
            }
        }
    }
    if (state.signingPrivateKey !== undefined) {
        let pairWhole = false;
        try {
            const probe = new TextEncoder().encode('sender-key signing pair probe');
            const signature = engine_api_js_1.engine.curve.calculateSignature(Buffer.from(state.signingPrivateKey), Buffer.from(probe));
            pairWhole = engine_api_js_1.engine.curve.verifySignature(Buffer.from(state.signingPublicKey), Buffer.from(probe), Buffer.from(signature));
        }
        catch {
            pairWhole = false;
        }
        if (!pairWhole) {
            fail('signingPrivateKey is not the pair of signingPublicKey');
        }
    }
};
exports.assertSenderKeyStateConsistent = assertSenderKeyStateConsistent;
//# sourceMappingURL=signal-store.js.map