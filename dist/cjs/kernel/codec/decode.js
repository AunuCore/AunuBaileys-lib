"use strict";
// Binary node decoder. Written from spec/wire-codec.md.
//
// All reads are bounds-checked; malformed input fails with a structured
// CodecError, never a raw RangeError. Length fields accumulate unsigned so
// a poisoned length becomes "huge" and is rejected by the EOS check
// instead of wrapping negative. Recursion is depth-capped and zlib output
// is size-capped so hostile frames cannot exhaust the process.
Object.defineProperty(exports, "__esModule", { value: true });
exports.decodeNode = exports.MAX_DECOMPRESSED_SIZE = exports.MAX_TOTAL_NODES = exports.MAX_NODE_DEPTH = void 0;
const node_zlib_1 = require("node:zlib");
const errors_js_1 = require("../errors.js");
const jid_js_1 = require("./jid.js");
const tokens_js_1 = require("./tokens.js");
/** Deepest node nesting accepted from the wire. Legitimate stanzas nest far shallower. */
exports.MAX_NODE_DEPTH = 512;
/**
 * Largest total node count accepted in one decoded frame (HB-645).
 * The depth cap alone does not bound breadth: a flat frame can carry
 * millions of sibling nodes and exhaust memory while staying shallow.
 * Legitimate stanzas — including full participant lists and history
 * batches — stay orders of magnitude below this.
 */
exports.MAX_TOTAL_NODES = 100_000;
/** Largest accepted decompressed stanza size (128 MiB). */
exports.MAX_DECOMPRESSED_SIZE = 128 * 1024 * 1024;
const COMPRESSION_FLAG = 0x02;
// fix2449 (HB-982 addendum 265): a lawful frame carrying a
// definitive refusal field — acknowledged false, or a
// non-empty error/errors — is material the caller declared
// failed and decodes to nothing. The empty domain matches
// the kernel ack judgement (0, '' and [] are no-data, not
// refusals); a throwing field getter proves nothing and
// is guarded.
const hasDefinitiveFields = (value) => {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        if (error !== undefined &&
            error !== null &&
            error !== false &&
            error !== '' &&
            error !== 0 &&
            !(Array.isArray(error) && error.length === 0)) {
            return true;
        }
        const errors = record.errors;
        return (errors !== undefined &&
            errors !== null &&
            errors !== false &&
            errors !== '' &&
            errors !== 0 &&
            !(Array.isArray(errors) && errors.length === 0));
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 248: `instanceof` runs the getPrototypeOf
// trap on host values — a revoked Proxy frame threw a raw
// TypeError out of decodeNode's shape gate, and a
// Proxy-wrapped genuine view passed the gate only for its
// subarray/length reads to answer through traps. The gate
// is guarded, the length is measured intrinsically, and
// the frame is copied once through the intrinsic view;
// everything downstream reads the plain copy.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const intrinsicByteLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
const typedArraySubarray = Uint8Array.prototype.subarray;
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
class ByteReader {
    buffer;
    cursor = 0;
    constructor(buffer) {
        this.buffer = buffer;
    }
    get remaining() {
        return this.buffer.length - this.cursor;
    }
    get position() {
        return this.cursor;
    }
    set position(value) {
        this.cursor = value;
    }
    byte() {
        if (this.cursor + 1 > this.buffer.length) {
            throw new errors_js_1.CodecError('end-of-stream', 'unexpected end of frame while reading a byte');
        }
        return this.buffer[this.cursor++];
    }
    bytes(length) {
        if (!Number.isSafeInteger(length) || length < 0 || this.cursor + length > this.buffer.length) {
            throw new errors_js_1.CodecError('end-of-stream', `unexpected end of frame while reading ${length} bytes`, {
                length
            });
        }
        const out = this.buffer.subarray(this.cursor, this.cursor + length);
        this.cursor += length;
        return out;
    }
    int(length) {
        let value = 0;
        for (let i = 0; i < length; i++) {
            value = value * 256 + this.byte();
        }
        return value;
    }
    int20() {
        return (this.byte() & 0x0f) * 65536 + this.byte() * 256 + this.byte();
    }
    utf8(length) {
        // HB-1077: a non-fatal decode collapsed every invalid
        // byte sequence to U+FFFD, so two distinct wire ids
        // (0xff, 0xfe) decoded to the same string and collided
        // in the dedup namespace the decoded id keys. Invalid
        // UTF-8 is malformed wire, refused structured like
        // every other malformed string form in this decoder.
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(this.bytes(length));
        }
        catch (err) {
            if (err instanceof errors_js_1.CodecError) {
                throw err;
            }
            throw new errors_js_1.CodecError('invalid-utf8', 'a binary string field carries bytes that are not valid UTF-8', {
                length
            });
        }
    }
}
const unpackNibble = (value) => {
    if (value >= 0 && value <= 9) {
        return String.fromCharCode('0'.charCodeAt(0) + value);
    }
    if (value === 10) {
        return '-';
    }
    if (value === 11) {
        return '.';
    }
    // 12-14 are unmapped and 15 is only legal as the final pad slot of an
    // odd-length packed string (spec/wire-codec.md section 8); readPacked
    // handles that slot itself and never calls this for it.
    throw new errors_js_1.CodecError('invalid-nibble', `invalid packed nibble value ${value}`);
};
const unpackHex = (value) => {
    if (value >= 0 && value < 16) {
        return String.fromCharCode(value < 10 ? '0'.charCodeAt(0) + value : 'A'.charCodeAt(0) + value - 10);
    }
    throw new errors_js_1.CodecError('invalid-hex', `invalid packed hex value ${value}`);
};
const readPacked = (reader, kind) => {
    const unpack = kind === 'nibble' ? unpackNibble : unpackHex;
    const startByte = reader.byte();
    const count = startByte & 0x7f;
    const odd = startByte >> 7 !== 0;
    let value = '';
    for (let i = 0; i < count; i++) {
        const current = reader.byte();
        value += unpack((current & 0xf0) >> 4);
        const low = current & 0x0f;
        if (odd && i === count - 1) {
            // Final slot of an odd-length string is padding, not a
            // character: it must carry the pad value 15 and is dropped.
            if (low !== 15) {
                throw new errors_js_1.CodecError(kind === 'nibble' ? 'invalid-nibble' : 'invalid-hex', `packed ${kind} string ends with pad value ${low} instead of 15`);
            }
            break;
        }
        value += unpack(low);
    }
    return value;
};
const isListTag = (tag) => tag === tokens_js_1.TAG.LIST_EMPTY || tag === tokens_js_1.TAG.LIST_8 || tag === tokens_js_1.TAG.LIST_16;
const readListSize = (reader, tag) => {
    switch (tag) {
        case tokens_js_1.TAG.LIST_EMPTY:
            return 0;
        case tokens_js_1.TAG.LIST_8:
            return reader.byte();
        case tokens_js_1.TAG.LIST_16:
            return reader.int(2);
        default:
            throw new errors_js_1.CodecError('invalid-list-tag', `tag ${tag} cannot declare a list size`);
    }
};
/** How many server-less retries one frame gets before its first error stands. */
const MAX_INTEROP_RETRIES = 32;
const readString = (reader, tag, depth, state) => {
    // The JID forms nest strings inside strings; without a cap here a
    // hostile frame recurses until the engine throws a raw RangeError,
    // bypassing the node-depth cap that only guards child nodes.
    if (depth > exports.MAX_NODE_DEPTH) {
        throw new errors_js_1.CodecError('depth-exceeded', `nested JID string depth exceeds the ${exports.MAX_NODE_DEPTH}-level safety cap`);
    }
    if (tag >= 1 && tag < tokens_js_1.SINGLE_TOKENS.length) {
        return tokens_js_1.SINGLE_TOKENS[tag];
    }
    switch (tag) {
        case tokens_js_1.TAG.DICTIONARY_0:
        case tokens_js_1.TAG.DICTIONARY_1:
        case tokens_js_1.TAG.DICTIONARY_2:
        case tokens_js_1.TAG.DICTIONARY_3: {
            const dict = tokens_js_1.DOUBLE_TOKENS[tag - tokens_js_1.TAG.DICTIONARY_0];
            const index = reader.byte();
            const token = dict?.[index];
            if (token === undefined) {
                throw new errors_js_1.CodecError('invalid-double-token', `unknown double token dict ${tag - tokens_js_1.TAG.DICTIONARY_0} index ${index}`);
            }
            return token;
        }
        case tokens_js_1.TAG.LIST_EMPTY:
            return '';
        case tokens_js_1.TAG.BINARY_8:
            return reader.utf8(reader.byte());
        case tokens_js_1.TAG.BINARY_20:
            return reader.utf8(reader.int20());
        case tokens_js_1.TAG.BINARY_32:
            return reader.utf8(reader.int(4));
        case tokens_js_1.TAG.JID_PAIR: {
            const user = readString(reader, reader.byte(), depth + 1, state);
            const server = readString(reader, reader.byte(), depth + 1, state);
            if (!server) {
                throw new errors_js_1.CodecError('invalid-jid-pair', 'JID pair without a server part');
            }
            return (0, jid_js_1.formatJid)(user, server);
        }
        case tokens_js_1.TAG.FB_JID: {
            const user = readString(reader, reader.byte(), depth + 1, state);
            const device = reader.int(2);
            const server = readString(reader, reader.byte(), depth + 1, state);
            if (!server) {
                throw new errors_js_1.CodecError('invalid-fb-jid', 'FB JID without a server part');
            }
            return (0, jid_js_1.formatJid)(user, server, device);
        }
        case tokens_js_1.TAG.INTEROP_JID: {
            // The tag byte was just consumed by the caller, so this
            // value's identity for server-less retries is its offset.
            const tagOffset = reader.position - 1;
            const user = readString(reader, reader.byte(), depth + 1, state);
            const device = reader.int(2);
            const integrator = reader.int(2);
            let server = 'interop';
            if (state.serverlessInterop.has(tagOffset)) {
                return `${integrator}-${(0, jid_js_1.formatJid)(user, server, device)}`;
            }
            state.interopCandidates.push(tagOffset);
            const before = reader.position;
            try {
                server = readString(reader, reader.byte(), depth + 1, state);
                if (server) {
                    state.usedGreedyInterop = true;
                }
            }
            catch {
                reader.position = before;
            }
            if (!server) {
                server = 'interop';
            }
            return `${integrator}-${(0, jid_js_1.formatJid)(user, server, device)}`;
        }
        case tokens_js_1.TAG.AD_JID: {
            const domainType = reader.byte();
            const device = reader.byte();
            const user = readString(reader, reader.byte(), depth + 1, state);
            // Only the four mapped domain types are legal here (spec
            // section 9.2); anything else is a structured decode error,
            // not a silent fallback to the default server.
            if (domainType !== jid_js_1.JID_DOMAIN.WHATSAPP &&
                domainType !== jid_js_1.JID_DOMAIN.LID &&
                domainType !== jid_js_1.JID_DOMAIN.HOSTED &&
                domainType !== jid_js_1.JID_DOMAIN.HOSTED_LID) {
                throw new errors_js_1.CodecError('invalid-domain-type', `AD JID with unknown domain type ${domainType}`, { domainType });
            }
            return (0, jid_js_1.formatJid)(user, (0, jid_js_1.serverForDomainType)(domainType), device);
        }
        case tokens_js_1.TAG.HEX_8:
            return readPacked(reader, 'hex');
        case tokens_js_1.TAG.NIBBLE_8:
            return readPacked(reader, 'nibble');
        default:
            throw new errors_js_1.CodecError('invalid-string-tag', `tag ${tag} cannot start a string`);
    }
};
const readNode = (reader, depth, state) => {
    if (depth > exports.MAX_NODE_DEPTH) {
        throw new errors_js_1.CodecError('depth-exceeded', `binary node nesting exceeds the ${exports.MAX_NODE_DEPTH}-level safety cap`);
    }
    state.nodeCount += 1;
    if (state.nodeCount > exports.MAX_TOTAL_NODES) {
        throw new errors_js_1.CodecError('node-count-exceeded', `frame carries more than the ${exports.MAX_TOTAL_NODES}-node safety cap`, {
            maxNodes: exports.MAX_TOTAL_NODES
        });
    }
    const listSize = readListSize(reader, reader.byte());
    const header = readString(reader, reader.byte(), 0, state);
    if (listSize < 1 || header.length === 0) {
        throw new errors_js_1.CodecError('invalid-node', 'a node requires a list size of at least 1 and a non-empty tag');
    }
    const attrs = {};
    const attrCount = (listSize - 1) >> 1;
    for (let i = 0; i < attrCount; i++) {
        const key = readString(reader, reader.byte(), 0, state);
        // HB-1076: a repeated attribute key on one node was
        // accepted last-wins, so a malformed frame carrying
        // from=peer,from=attacker silently flipped the stanza
        // identity the rest of the pipeline binds on. The
        // encoder (a Record) can never produce a duplicate;
        // the decoder refuses the ambiguity structured, the
        // same discipline the proto and JSON layers apply.
        // A single empty or '__proto__' key stays legal.
        if (Object.prototype.hasOwnProperty.call(attrs, key)) {
            throw new errors_js_1.CodecError('duplicate-attr', `node carries attribute "${key}" more than once`, { key });
        }
        const value = readString(reader, reader.byte(), 0, state);
        // defineProperty, not assignment: on a plain record, assigning
        // the key '__proto__' is silently dropped by the prototype
        // setter, losing a peer attribute. Defining it stores it as an
        // ordinary own data key without touching the prototype.
        Object.defineProperty(attrs, key, { value, enumerable: true, writable: true, configurable: true });
    }
    let content;
    if (listSize % 2 === 0) {
        const tag = reader.byte();
        if (isListTag(tag)) {
            const count = readListSize(reader, tag);
            const children = [];
            for (let i = 0; i < count; i++) {
                children.push(readNode(reader, depth + 1, state));
            }
            content = children;
        }
        else if (tag === tokens_js_1.TAG.BINARY_8) {
            content = reader.bytes(reader.byte());
        }
        else if (tag === tokens_js_1.TAG.BINARY_20) {
            content = reader.bytes(reader.int20());
        }
        else if (tag === tokens_js_1.TAG.BINARY_32) {
            content = reader.bytes(reader.int(4));
        }
        else {
            content = readString(reader, tag, 0, state);
        }
    }
    const node = { tag: header, attrs };
    if (content !== undefined) {
        node.content = content;
    }
    return node;
};
/**
 * Decode a wire frame into a node. The frame starts with a flag byte;
 * when its compression bit is set the remainder is zlib-inflated first.
 */
const decodeNode = (frame) => {
    if (!isByteArray(frame)) {
        throw new errors_js_1.CodecError('invalid-frame', 'a frame must be a Uint8Array of wire bytes', {
            received: frame === null ? 'null' : typeof frame
        });
    }
    // fix2449: see hasDefinitiveFields above.
    if (hasDefinitiveFields(frame)) {
        throw new errors_js_1.CodecError('invalid-frame', 'a frame carries a definitive refusal field');
    }
    const frameLength = intrinsicByteLength(frame);
    if (frameLength < 0) {
        throw new errors_js_1.CodecError('invalid-frame', 'a frame could not be measured (not a genuine byte view)');
    }
    if (frameLength < 1) {
        throw new errors_js_1.CodecError('empty-frame', 'cannot decode an empty frame');
    }
    // The copy preserves the frame's byte shape (Buffer in,
    // Buffer content out) so decoded byte content keeps the
    // type downstream consumers already observe.
    const frameView = typedArraySubarray.call(frame, 0, frameLength);
    const frameBytes = Buffer.isBuffer(frame) ? Buffer.from(frameView) : Uint8Array.from(frameView);
    let payload = frameBytes.subarray(1);
    if ((frameBytes[0] & COMPRESSION_FLAG) !== 0) {
        try {
            payload = (0, node_zlib_1.inflateSync)(payload, { maxOutputLength: exports.MAX_DECOMPRESSED_SIZE });
        }
        catch (err) {
            throw new errors_js_1.CodecError('inflate-failed', 'compressed stanza could not be inflated within the size cap', {
                cause: err instanceof Error ? err.message : String(err)
            });
        }
    }
    // Greedy interop parsing first (spec section 9.4: the server is read
    // when present). Only when the whole frame then fails do we retry,
    // forcing the interop candidate nearest the failure to be read as
    // server-less: its "server" bytes were really the following strings.
    const serverlessInterop = new Set();
    for (let attempt = 0;; attempt++) {
        const state = { serverlessInterop, interopCandidates: [], nodeCount: 0, usedGreedyInterop: false };
        const reader = new ByteReader(payload);
        try {
            const node = readNode(reader, 0, state);
            // One frame carries exactly one node (spec section 2);
            // leftover bytes mean the frame was corrupt or mis-framed
            // upstream.
            if (reader.remaining !== 0) {
                throw new errors_js_1.CodecError('trailing-bytes', `${reader.remaining} unconsumed byte(s) after the decoded node`, {
                    remaining: reader.remaining
                });
            }
            return node;
        }
        catch (err) {
            if (!(err instanceof errors_js_1.CodecError) || attempt >= MAX_INTEROP_RETRIES) {
                throw err;
            }
            // HB-749: retrying is only meaningful when this attempt
            // consumed a greedy interop server — otherwise the failure
            // is unrelated to interop ambiguity (e.g. trailing bytes)
            // and every retry would re-parse the whole frame into the
            // identical error, multiplying one parse's cost by the
            // retry count for no possible gain.
            if (!state.usedGreedyInterop) {
                throw err;
            }
            let candidate;
            for (let i = state.interopCandidates.length - 1; i >= 0; i--) {
                const offset = state.interopCandidates[i];
                if (!serverlessInterop.has(offset)) {
                    candidate = offset;
                    break;
                }
            }
            if (candidate === undefined) {
                throw err;
            }
            serverlessInterop.add(candidate);
        }
    }
};
exports.decodeNode = decodeNode;
//# sourceMappingURL=decode.js.map