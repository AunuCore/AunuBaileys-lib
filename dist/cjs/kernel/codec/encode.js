"use strict";
// Binary node encoder. Written from spec/wire-codec.md.
//
// Frame layout: one flag byte (0 = plain; the compression bit 0x02 is only
// ever set by the peer), then the node: a list-size header declaring
// 1 + 2 * attrs + (1 when content is present), the tag string, attribute
// key/value pairs, and the optional content (string, raw bytes, or a list
// of child nodes).
Object.defineProperty(exports, "__esModule", { value: true });
exports.encodeNode = void 0;
const errors_js_1 = require("../errors.js");
const decode_js_1 = require("./decode.js");
const jid_js_1 = require("./jid.js");
const tokens_js_1 = require("./tokens.js");
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const intrinsicByteLength = (bytes) => typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
// fix2449 (HB-982 addendum 265): a lawful node, content
// array, child, or content bytes carrying a definitive
// refusal field — acknowledged false, or a non-empty
// error/errors — is material the caller declared failed
// and must not be written to the wire. The empty domain
// matches the kernel ack judgement (0, '' and [] are
// no-data, not refusals); a throwing field getter proves
// nothing and is guarded.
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
/** Attribute-pair cap from the 16-bit wire list header: 1 + 2 * attrs + content <= 0xffff (HB-982 addendum 15). */
const MAX_NODE_ATTRS = 0x7fff;
class ByteWriter {
    bytes = [];
    byte(value) {
        this.bytes.push(value & 0xff);
    }
    int(value, length) {
        for (let i = length - 1; i >= 0; i--) {
            this.bytes.push(Math.floor(value / 2 ** (8 * i)) % 256);
        }
    }
    raw(data) {
        for (const b of data) {
            this.bytes.push(b);
        }
    }
    finish() {
        return Uint8Array.from(this.bytes);
    }
}
const writeByteLength = (writer, length) => {
    if (length >= 2 ** 32) {
        throw new errors_js_1.CodecError('string-too-large', `byte string of ${length} bytes exceeds the 32-bit wire length`);
    }
    if (length >= 2 ** 20) {
        writer.byte(tokens_js_1.TAG.BINARY_32);
        writer.int(length, 4);
    }
    else if (length >= 256) {
        writer.byte(tokens_js_1.TAG.BINARY_20);
        writer.byte((length >> 16) & 0x0f);
        writer.byte((length >> 8) & 0xff);
        writer.byte(length & 0xff);
    }
    else {
        writer.byte(tokens_js_1.TAG.BINARY_8);
        writer.byte(length);
    }
};
const writeRawString = (writer, value) => {
    const bytes = new TextEncoder().encode(value);
    writeByteLength(writer, bytes.length);
    writer.raw(bytes);
};
const NIBBLE_CHARS = /^[0-9.\-]+$/;
const HEX_CHARS = /^[0-9A-F]+$/;
const packNibble = (ch) => {
    if (ch === '-') {
        return 10;
    }
    if (ch === '.') {
        return 11;
    }
    if (ch === '\0') {
        return 15;
    }
    return ch.charCodeAt(0) - '0'.charCodeAt(0);
};
const packHex = (ch) => {
    if (ch === '\0') {
        return 15;
    }
    const code = ch.charCodeAt(0);
    return code <= '9'.charCodeAt(0) ? code - '0'.charCodeAt(0) : 10 + code - 'A'.charCodeAt(0);
};
const writePacked = (writer, value, kind) => {
    writer.byte(kind === 'nibble' ? tokens_js_1.TAG.NIBBLE_8 : tokens_js_1.TAG.HEX_8);
    const pack = kind === 'nibble' ? packNibble : packHex;
    let lengthByte = Math.ceil(value.length / 2);
    if (value.length % 2 !== 0) {
        lengthByte |= 0x80;
    }
    writer.byte(lengthByte);
    for (let i = 0; i + 1 < value.length; i += 2) {
        writer.byte((pack(value[i]) << 4) | pack(value[i + 1]));
    }
    if (value.length % 2 !== 0) {
        writer.byte((pack(value[value.length - 1]) << 4) | pack('\0'));
    }
};
// HB-1035 addendum 32: the server part of a JID pair is
// written as its dictionary token (or raw string) directly —
// never through writeString, whose server-address arm would
// nest a second JID pair inside the first.
const writeServerName = (writer, server) => {
    const token = (0, tokens_js_1.lookupToken)(server);
    if (token) {
        if (token.dict !== undefined) {
            writer.byte(tokens_js_1.TAG.DICTIONARY_0 + token.dict);
        }
        writer.byte(token.index);
        return;
    }
    writeRawString(writer, server);
};
const writeString = (writer, value) => {
    if (value === undefined) {
        writer.byte(tokens_js_1.TAG.LIST_EMPTY);
        return;
    }
    if (value === '') {
        writeRawString(writer, value);
        return;
    }
    // HB-1035 addendum 54: the bare server address encodes as
    // its dictionary token (03 for the main server), the form
    // the donor encoder actually emits — its writeString checks
    // the token dictionary before the JID path, so
    // 's.whatsapp.net' never reaches writeJid. Addendum 32's
    // JID-pair form (fa 00 03) decodes server-side to an
    // empty-user JID, and the server's ping handler — the one
    // iq handler keyed on the exact 'to' string — drops it
    // silently: every diag since addendum 32 showed all iqs
    // resolved except ping, with the session closed at the
    // ~50s establishment deadline (diag.17/18 field captures).
    // The '@s.whatsapp.net' spelling has no token and keeps
    // the JID-pair form, matching the donor's jid path.
    const token = (0, tokens_js_1.lookupToken)(value);
    if (token) {
        if (token.dict !== undefined) {
            writer.byte(tokens_js_1.TAG.DICTIONARY_0 + token.dict);
        }
        writer.byte(token.index);
        return;
    }
    const serverAddress = (0, jid_js_1.parseServerAddress)(value) ?? (0, jid_js_1.parseServerAddress)(`@${value}`);
    if (serverAddress) {
        writer.byte(tokens_js_1.TAG.JID_PAIR);
        writer.byte(tokens_js_1.TAG.LIST_EMPTY);
        writeServerName(writer, serverAddress);
        return;
    }
    if (value.length <= tokens_js_1.TAG.PACKED_MAX && NIBBLE_CHARS.test(value)) {
        writePacked(writer, value, 'nibble');
        return;
    }
    if (value.length <= tokens_js_1.TAG.PACKED_MAX && HEX_CHARS.test(value)) {
        writePacked(writer, value, 'hex');
        return;
    }
    const jid = (0, jid_js_1.parseJid)(value);
    if (jid) {
        if (jid.device !== undefined) {
            // The compact AD form carries the device in one byte and the
            // server only as a domain-type byte. Use it only when both
            // survive the round trip exactly; otherwise fall through to
            // the raw string form below so the address is never silently
            // rewritten to another device or server. The device text must
            // also be the canonical decimal form: parseJid numbers the
            // device, so a leading-zero text ('007') would come back
            // rewritten ('7') if the byte form were used for it.
            const userPart = value.slice(0, value.lastIndexOf('@'));
            const deviceText = userPart.slice(userPart.lastIndexOf(':') + 1);
            if (jid.device <= 0xff && String(jid.device) === deviceText && (0, jid_js_1.serverForDomainType)(jid.domainType) === jid.server) {
                writer.byte(tokens_js_1.TAG.AD_JID);
                writer.byte(jid.domainType);
                writer.byte(jid.device);
                writeString(writer, jid.user);
                return;
            }
        }
        else {
            writer.byte(tokens_js_1.TAG.JID_PAIR);
            if (jid.user.length > 0) {
                writeString(writer, jid.user);
            }
            else {
                writer.byte(tokens_js_1.TAG.LIST_EMPTY);
            }
            writeServerName(writer, jid.server);
            return;
        }
    }
    writeRawString(writer, value);
};
const writeListStart = (writer, size) => {
    // LIST_16 is the widest list header; a larger size would be silently
    // truncated into a header that disagrees with the bytes that follow.
    if (!Number.isInteger(size) || size < 0 || size > 0xffff) {
        throw new errors_js_1.CodecError('list-too-large', `list size ${String(size)} exceeds the 16-bit wire list header`, { size });
    }
    if (size === 0) {
        writer.byte(tokens_js_1.TAG.LIST_EMPTY);
    }
    else if (size < 256) {
        writer.byte(tokens_js_1.TAG.LIST_8);
        writer.byte(size);
    }
    else {
        writer.byte(tokens_js_1.TAG.LIST_16);
        writer.int(size, 2);
    }
};
const writeNode = (writer, node, depth = 0) => {
    // Mirror the decoder's depth cap: a tree deeper than the wire cap can
    // never be read back, and recursing without a cap lets a hostile or
    // buggy caller exhaust the call stack with a raw RangeError instead
    // of failing with a structured error.
    if (depth > decode_js_1.MAX_NODE_DEPTH) {
        throw new errors_js_1.CodecError('depth-exceeded', `binary node nesting exceeds the ${decode_js_1.MAX_NODE_DEPTH}-level safety cap`);
    }
    if (!node || typeof node.tag !== 'string' || node.tag.length === 0) {
        throw new errors_js_1.CodecError('invalid-node', 'a node requires a non-empty string tag');
    }
    // fix2449: see hasDefinitiveFields — a definitive node
    // (or, below, definitive content) encodes nothing;
    // children take the same judgement by recursion.
    if (hasDefinitiveFields(node)) {
        throw new errors_js_1.CodecError('invalid-node', `node "${node.tag}" carries a definitive refusal field`);
    }
    // The attribute bag itself must be a plain record: anything else
    // (string, array, Map, typed array, ...) would be mangled by
    // Object.entries into pairs the caller never wrote.
    if (node.attrs !== undefined && node.attrs !== null) {
        const proto = typeof node.attrs === 'object' ? Object.getPrototypeOf(node.attrs) : undefined;
        if (proto !== Object.prototype && proto !== null) {
            throw new errors_js_1.CodecError('invalid-attrs', `node "${node.tag}" attributes must be a plain string record`, {
                received: Array.isArray(node.attrs) ? 'array' : typeof node.attrs
            });
        }
    }
    // HB-982 addendum 15: count attribute keys with an early exit
    // before Object.entries materializes every pair (and reads every
    // value getter) only for the list-size cap to refuse the node.
    // The wire list header bounds pairs at (0xffff - 2) / 2.
    if (node.attrs !== undefined && node.attrs !== null) {
        let attrCount = 0;
        for (const key in node.attrs) {
            if (!Object.prototype.hasOwnProperty.call(node.attrs, key)) {
                continue;
            }
            attrCount += 1;
            if (attrCount > MAX_NODE_ATTRS) {
                throw new errors_js_1.CodecError('list-too-large', `attribute count exceeds the 16-bit wire list header`, { size: attrCount });
            }
        }
    }
    // Only string-valued attributes are written; dropping anything else here
    // keeps the declared list size identical to the pairs actually emitted.
    const attrs = Object.entries(node.attrs ?? {}).filter((entry) => typeof entry[1] === 'string');
    const hasContent = node.content !== undefined;
    writeListStart(writer, 1 + 2 * attrs.length + (hasContent ? 1 : 0));
    writeString(writer, node.tag);
    for (const [key, value] of attrs) {
        writeString(writer, key);
        writeString(writer, value);
    }
    if (!hasContent) {
        return;
    }
    const content = node.content;
    if (hasDefinitiveFields(content)) {
        throw new errors_js_1.CodecError('invalid-node', `node "${node.tag}" content carries a definitive refusal field`);
    }
    if (typeof content === 'string') {
        writeString(writer, content);
    }
    else if (content instanceof Uint8Array) {
        // HB-1004 addendum 72: the declared byte length must be the
        // intrinsic view length — a shadowed `length` claiming 1
        // for 100 real bytes wrote a header the body then overran,
        // producing a corrupt frame the encoder itself emitted.
        const bytes = content.subarray(0, intrinsicByteLength(content));
        writeByteLength(writer, intrinsicByteLength(bytes));
        writer.raw(bytes);
    }
    else if (Array.isArray(content)) {
        // Every child is validated by the recursive writeNode call below;
        // silently filtering out malformed children would drop caller
        // data while producing a well-formed-looking frame.
        writeListStart(writer, content.length);
        for (const child of content) {
            writeNode(writer, child, depth + 1);
        }
    }
    else {
        throw new errors_js_1.CodecError('invalid-content', `unsupported content type for tag "${node.tag}"`);
    }
};
/** Encode a node into a wire frame (leading flag byte included). */
const encodeNode = (node) => {
    const writer = new ByteWriter();
    writer.byte(0);
    writeNode(writer, node);
    return writer.finish();
};
exports.encodeNode = encodeNode;
//# sourceMappingURL=encode.js.map