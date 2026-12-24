"use strict";
// Minimal protobuf support for the handshake messages only.
//
// The session layer needs exactly four message families: the handshake
// envelope, the certificate chain, the certificate details, and the client
// payload. They are encoded/decoded here by hand from the documented field
// layout (spec/noise-session.md) instead of pulling in a generated schema
// for the whole protocol — the message schema is maintained separately.
Object.defineProperty(exports, "__esModule", { value: true });
exports.decodeClientPayload = exports.encodeClientPayload = exports.decodeCertificateDetails = exports.encodeCertificateDetails = exports.decodeCertChain = exports.encodeCertChain = exports.decodeHandshakeMessage = exports.encodeClientFinish = exports.encodeServerHello = exports.encodeClientHello = exports.readProtoFields = exports.ProtoWriter = exports.MAX_PROTO_FIELDS = void 0;
const errors_js_1 = require("../errors.js");
// HB-1004 addendum 193: byte lengths at this boundary are
// measured through the intrinsic TypedArray getter, never the
// shadowable `length` property — a 4-byte view claiming 100
// wrote a length prefix of 100 over 4 payload bytes, a corrupt
// protobuf no reader can parse. An unmeasurable (Proxy-wrapped)
// view measures -1 and is refused structured below.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const intrinsicByteLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 309: the intrinsic subarray builds its
// result through Symbol.species — a Uint8Array subclass
// whose species fabricates another buffer silently
// substituted foreign bytes for the measured view, and
// readProtoFields decoded the fabrication. Copy per index
// into an owned allocation instead (the addendum 302/303
// shape): no species, no subarray member, no shadowed
// length is ever consulted — only the intrinsic byte length
// and the view's own elements. Callers gate the intrinsic
// length first, so an unmeasurable view copies as empty
// here and is refused by its own gate.
const intrinsicSubarray = (bytes, begin, end) => {
    const length = intrinsicByteLength(bytes);
    if (length < 0) {
        return new Uint8Array(0);
    }
    const start = begin < 0 ? Math.max(length + begin, 0) : Math.min(begin, length);
    const stop = end === undefined ? length : end < 0 ? Math.max(length + end, 0) : Math.min(end, length);
    const count = Math.max(stop - start, 0);
    const out = new Uint8Array(count);
    for (let index = 0; index < count; index += 1) {
        out[index] = bytes[start + index];
    }
    return out;
};
// HB-1004 addendum 248: `instanceof` runs the getPrototypeOf
// trap on host values — a revoked Proxy throws a raw
// TypeError out of the shape gate itself, replacing the
// structured refusal the gate exists to produce. A value
// that cannot answer its own shape is not a byte array.
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isSessionError = (value) => {
    try {
        return value instanceof errors_js_1.SessionError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 252: the encoders below read host payload
// fields exactly once through this guard — a throwing (or
// revoked-Proxy) accessor escaped raw from encodeClientPayload
// and, through the NoiseInitiator constructor, replaced the
// structured bad-noise-options verdict with a bare Error. An
// unreadable field takes the same bad-protobuf-value refusal
// as a wrongly-typed one; a SessionError from a nested encode
// passes through untouched.
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isSessionError(error)) {
            throw error;
        }
        throw new errors_js_1.SessionError('bad-protobuf-value', 'a protobuf payload field could not be read (an accessor threw)');
    }
};
// fix2268 (HB-513 addendum 4): a record carrying a definitive
// refusal field — acknowledged:false or a non-empty error —
// is a failed read in record form, however lawful the payload
// beside it looks; encoding it put declared-failed material
// on the wire. Only those definitive fields judge, matching
// the session ack predicate (error 0/[] stay no-data); a
// throwing field getter takes the structured refusal above.
const hasDefinitiveRefusalField = (value) => {
    const record = value;
    if (record['acknowledged'] === false) {
        return true;
    }
    // fix2510 (HB-513 addendum 8): the errors spelling takes
    // the same judgement as error at every layer this
    // helper guards (chain, leaf/intermediate records,
    // details/signature bytes).
    const isDefinitiveValue = (field) => {
        if (field === undefined || field === null || field === false || field === '') {
            return false;
        }
        if (typeof field === 'object') {
            return !(Array.isArray(field) && field.length === 0);
        }
        return field !== 0;
    };
    return isDefinitiveValue(record['error']) || isDefinitiveValue(record['errors']);
};
const refuseDefinitiveRecord = (value, what) => {
    if (value !== null && typeof value === 'object' && hostRead(() => hasDefinitiveRefusalField(value))) {
        throw new errors_js_1.SessionError('bad-protobuf-value', `${what} carries a definitive refusal record`);
    }
};
// fix2376/2377 (HB-513 addenda 6/7): the same judgement for
// lawful bytes at a decoder boundary, taking that decoder's
// own verdict code instead of the encoder's.
const refuseDefinitiveBytes = (value, code, what) => {
    if (value === null || typeof value !== 'object') {
        return;
    }
    let definitive;
    try {
        definitive = hasDefinitiveRefusalField(value);
    }
    catch {
        throw new errors_js_1.SessionError(code, `${what} could not be read (an accessor threw)`);
    }
    if (definitive) {
        throw new errors_js_1.SessionError(code, `${what} carries a definitive refusal field`);
    }
};
// ---- generic writer -------------------------------------------------------
/** Largest single length-delimited field the writer emits — aligned with the session frame cap. */
const MAX_BYTES_FIELD_LENGTH = 10 * 1024 * 1024;
/** Largest field number the protobuf wire format allows (2^29 - 1). */
const MAX_FIELD_NUMBER = 0x1fffffff;
/** Largest unsigned 64-bit varint value (10 bytes on the wire). */
const MAX_VARINT = (1n << 64n) - 1n;
/**
 * Largest field count readProtoFields will decode from one payload.
 * Every legitimate handshake message carries well under 10 fields; an
 * unbounded count lets a peer fill a frame with two-byte varint fields
 * and stall the event loop for seconds in BigInt parsing before the
 * certificate is ever verified. 1024 is a loose cap, far above any
 * real message, that bounds the parse cost of a hostile frame.
 */
exports.MAX_PROTO_FIELDS = 1024;
class ProtoWriter {
    parts = [];
    varint(value) {
        // Type gate before any coercion (HB-513 addendum): a string like
        // '12' used to be silently accepted and 'abc' died as a raw
        // SyntaxError from BigInt(); null/undefined/objects died as raw
        // TypeErrors. Only number and bigint are encodable.
        if (typeof value !== 'number' && typeof value !== 'bigint') {
            throw new errors_js_1.SessionError('bad-protobuf-value', `varint requires a number or bigint, got ${typeof value}`);
        }
        if (typeof value === 'number') {
            // Number.isSafeInteger, not just isInteger: an integer past 2^53
            // is not exactly representable, so BigInt(value) would silently
            // encode a different number than the caller passed.
            if (!Number.isSafeInteger(value)) {
                throw new errors_js_1.SessionError('bad-protobuf-value', 'varint requires a finite safe integer, got a non-integer or out-of-range number');
            }
        }
        const v = typeof value === 'bigint' ? value : BigInt(value);
        if (v < 0n) {
            throw new errors_js_1.SessionError('bad-protobuf-value', 'varint cannot encode a negative value');
        }
        if (v > MAX_VARINT) {
            throw new errors_js_1.SessionError('bad-protobuf-value', 'varint cannot encode a value above 2^64 - 1');
        }
        let rest = v;
        while (rest > 0x7fn) {
            this.parts.push(Number(rest & 0x7fn) | 0x80);
            rest >>= 7n;
        }
        this.parts.push(Number(rest));
        return this;
    }
    tag(field, wire) {
        if (!Number.isInteger(field) || field < 1 || field > MAX_FIELD_NUMBER) {
            throw new errors_js_1.SessionError('bad-protobuf-value', `protobuf field number ${(0, errors_js_1.safeStringify)(field)} is outside the 1..${MAX_FIELD_NUMBER} range`);
        }
        // Plain multiplication, not a bit shift: field << 3 overflows the
        // signed 32-bit shift for fields above 2^28 - 1 and would wrap the
        // tag into a negative varint. field * 8 + wire stays a safe integer
        // for every legal field number (max 2^32 - 1).
        return this.varint(field * 8 + wire);
    }
    varintField(field, value) {
        this.tag(field, 0);
        return this.varint(value);
    }
    boolField(field, value) {
        // Type gate (HB-513 addendum 2): the ternary coerced
        // any truthy host value to wire true — a config string
        // 'false' flipped passive/requireFullSync semantics —
        // while the three sibling writers refuse non-typed
        // values structured. Only a boolean is encodable.
        if (typeof value !== 'boolean') {
            throw new errors_js_1.SessionError('bad-protobuf-value', `bool field ${field} requires a boolean, got ${value === null ? 'null' : typeof value}`);
        }
        return this.varintField(field, value ? 1 : 0);
    }
    bytesField(field, data) {
        // Type gate (HB-513 addendum): a plain string used to be iterated
        // into NUL bytes with the right length, and null/undefined died as
        // raw TypeErrors. Only real byte arrays are encodable.
        // HB-1004 addendum 248: the gate itself is guarded — a
        // revoked view threw raw out of `instanceof`.
        if (!isByteArray(data)) {
            throw new errors_js_1.SessionError('bad-protobuf-value', `bytes field ${(0, errors_js_1.safeStringify)(field)} requires a Uint8Array, got ${typeof data}`);
        }
        // fix2375 (HB-513 addendum 5): lawful bytes carrying a
        // definitive field are declared-failed material and
        // must not be written to the wire.
        refuseDefinitiveRecord(data, `bytes field ${(0, errors_js_1.safeStringify)(field)}`);
        // HB-1004 addendum 193: the declared length, the cap
        // check, and the payload walk all read the intrinsic
        // view — the shadowable `length` let the prefix and
        // the payload disagree (see the helpers above).
        const length = intrinsicByteLength(data);
        if (length < 0) {
            throw new errors_js_1.SessionError('bad-protobuf-value', `bytes field ${(0, errors_js_1.safeStringify)(field)} could not be measured (not a genuine byte view)`);
        }
        if (length > MAX_BYTES_FIELD_LENGTH) {
            throw new errors_js_1.SessionError('bad-protobuf-value', `bytes field ${(0, errors_js_1.safeStringify)(field)} carries ${length} bytes, above the ${MAX_BYTES_FIELD_LENGTH}-byte cap`);
        }
        this.tag(field, 2);
        this.varint(length);
        // HB-1004 addendum 302: walk the measured view's own
        // elements — the intrinsic subarray builds its result
        // through Symbol.species, and a fabricating (or
        // shorter) species view silently substituted bytes
        // (or undefined, encoded as 0) for the payload.
        for (let index = 0; index < length; index += 1) {
            this.parts.push(data[index]);
        }
        return this;
    }
    stringField(field, value) {
        // Type gate (HB-513 addendum): TextEncoder.encode would silently
        // stringify a non-string; reject it with the structured error.
        if (typeof value !== 'string') {
            throw new errors_js_1.SessionError('bad-protobuf-value', `string field ${field} requires a string, got ${typeof value}`);
        }
        return this.bytesField(field, new TextEncoder().encode(value));
    }
    finish() {
        return Uint8Array.from(this.parts);
    }
}
exports.ProtoWriter = ProtoWriter;
const readProtoFields = (data) => {
    // Every decoder in this module funnels through here, so this is the
    // single guard that keeps a non-byte payload (null, a string, a plain
    // object from a JS host) from surfacing as a raw TypeError.
    // HB-1004 addendum 248: the gate is guarded (a revoked view
    // threw raw out of `instanceof`), and the walk runs over an
    // intrinsic copy — a Proxy-wrapped view passes `instanceof`
    // yet its length/index/subarray reads answer through traps
    // that throw or lie. An unmeasurable view is refused here;
    // a measurable one is copied once and the copy is plain.
    if (!isByteArray(data)) {
        throw new errors_js_1.SessionError('bad-protobuf', 'a protobuf payload must be a Uint8Array of wire bytes', {
            received: data === null ? 'null' : typeof data
        });
    }
    // fix2377 (HB-513 addendum 7): lawful payload bytes
    // carrying a definitive field decode to nothing.
    refuseDefinitiveBytes(data, 'bad-protobuf', 'a protobuf payload');
    const byteLength = intrinsicByteLength(data);
    if (byteLength < 0) {
        throw new errors_js_1.SessionError('bad-protobuf', 'a protobuf payload could not be measured (not a genuine byte view)');
    }
    // The copy preserves the input's byte shape (Buffer in,
    // Buffer fields out) so decoded field bytes keep the
    // type downstream consumers already observe.
    const view = intrinsicSubarray(data, 0, byteLength);
    const bytes = Buffer.isBuffer(data) ? Buffer.from(view) : Uint8Array.from(view);
    const fields = [];
    let cursor = 0;
    const readVarint = () => {
        let result = 0n;
        let shift = 0n;
        for (let i = 0; i < 10; i++) {
            if (cursor >= bytes.length) {
                throw new errors_js_1.SessionError('bad-protobuf', 'truncated varint in protobuf payload');
            }
            const byte = bytes[cursor++];
            result |= BigInt(byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) {
                return { value: result, bytes: i + 1 };
            }
            shift += 7n;
        }
        throw new errors_js_1.SessionError('bad-protobuf', 'varint longer than 10 bytes in protobuf payload');
    };
    while (cursor < bytes.length) {
        if (fields.length >= exports.MAX_PROTO_FIELDS) {
            throw new errors_js_1.SessionError('bad-protobuf', `protobuf payload carries more than ${exports.MAX_PROTO_FIELDS} fields`, {
                limit: exports.MAX_PROTO_FIELDS
            });
        }
        const tagRead = readVarint();
        const tag = tagRead.value;
        const fieldBig = tag >> 3n;
        if (fieldBig <= 0n) {
            throw new errors_js_1.SessionError('bad-protobuf', 'protobuf field number 0 is invalid');
        }
        // Compared as BigInt: converting an oversized tag straight to Number
        // would silently round it into a different, plausible field number.
        if (fieldBig > BigInt(MAX_FIELD_NUMBER)) {
            throw new errors_js_1.SessionError('bad-protobuf', `protobuf field number ${fieldBig.toString()} exceeds the ${MAX_FIELD_NUMBER} maximum`);
        }
        const field = Number(fieldBig);
        const wire = Number(tag & 7n);
        if (wire === 0) {
            const valueRead = readVarint();
            fields.push({ field, wire, varint: valueRead.value, tagBytes: tagRead.bytes, valueBytes: valueRead.bytes });
        }
        else if (wire === 2) {
            const lengthRead = readVarint();
            const lengthBig = lengthRead.value;
            if (lengthBig > BigInt(bytes.length - cursor)) {
                throw new errors_js_1.SessionError('bad-protobuf', 'length-delimited field overruns the payload');
            }
            const length = Number(lengthBig);
            fields.push({ field, wire, bytes: bytes.subarray(cursor, cursor + length), tagBytes: tagRead.bytes, valueBytes: lengthRead.bytes });
            cursor += length;
        }
        else if (wire === 1) {
            if (cursor + 8 > bytes.length) {
                throw new errors_js_1.SessionError('bad-protobuf', 'truncated 64-bit field in protobuf payload');
            }
            fields.push({ field, wire, bytes: bytes.subarray(cursor, cursor + 8), tagBytes: tagRead.bytes });
            cursor += 8;
        }
        else if (wire === 5) {
            if (cursor + 4 > bytes.length) {
                throw new errors_js_1.SessionError('bad-protobuf', 'truncated 32-bit field in protobuf payload');
            }
            fields.push({ field, wire, bytes: bytes.subarray(cursor, cursor + 4), tagBytes: tagRead.bytes });
            cursor += 4;
        }
        else {
            throw new errors_js_1.SessionError('bad-protobuf', `unsupported protobuf wire type ${wire}`);
        }
    }
    return fields;
};
exports.readProtoFields = readProtoFields;
/**
 * Convert a decoded varint to a Number only when the value survives the
 * conversion exactly. Past 2^53 a plain Number() silently rounds to a
 * different integer — a different expiry instant, serial, or account id
 * than the peer actually sent — so the field is rejected instead.
 */
const varintToSafeNumber = (value, code, what) => {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new errors_js_1.SessionError(code, `${what} exceeds the exactly representable integer range`, { value: value.toString() });
    }
    return Number(value);
};
const fieldBytes = (fields, field) => {
    return fields.find((f) => f.field === field)?.bytes;
};
const fieldVarint = (fields, field) => {
    return fields.find((f) => f.field === field)?.varint;
};
const fieldString = (fields, field) => {
    const bytes = fieldBytes(fields, field);
    if (bytes === undefined) {
        return undefined;
    }
    // HB-513 addendum 3: wire strings decode fatally. The
    // default lossy decode turned invalid UTF-8 (a pushName
    // of 0xff 0xfe) into replacement characters and accepted
    // the payload silently — a malformed string field is a
    // malformed payload, refused with the same verdict as
    // every other client-payload shape failure here.
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    catch {
        throw new errors_js_1.SessionError('bad-client-payload', `string field ${field} is not valid UTF-8`);
    }
};
/**
 * A known field arriving with the wrong wire type is malformed input, not
 * an absent field: silently dropping it would let a peer smuggle a second
 * interpretation of the same message past the decoder.
 */
const assertFieldWire = (fields, field, wire, code, message) => {
    for (const entry of fields) {
        if (entry.field === field && entry.wire !== wire) {
            throw new errors_js_1.SessionError(code, `${message}: field ${field} arrived with wire type ${entry.wire}, expected ${wire}`);
        }
    }
};
/**
 * HB-609 addendum 114: a known field arriving twice is
 * malformed input, not a first-wins choice — silently
 * keeping the first copy lets a peer smuggle a second
 * interpretation of the same message past the decoder.
 */
const assertSingleField = (fields, field, code, message) => {
    let seen = 0;
    for (const entry of fields) {
        if (entry.field === field) {
            seen += 1;
            if (seen > 1) {
                throw new errors_js_1.SessionError(code, `${message}: field ${field} arrived more than once`);
            }
        }
    }
};
// HB-1020: the outer HandshakeMessage variant fields are 2/3/4 on
// the wire (clientHello/serverHello/clientFinish), not 1/2/3 — the
// shifted numbers made the live server see no client hello at all
// and drop the socket (close 1006) before the handshake began. The
// inner fields were and remain 1-based.
const encodeClientHello = (ephemeral) => {
    const hello = new ProtoWriter().bytesField(1, ephemeral).finish();
    return new ProtoWriter().bytesField(2, hello).finish();
};
exports.encodeClientHello = encodeClientHello;
const encodeServerHello = (hello) => {
    // fix2375 (HB-513 addendum 5): a lawful hello record
    // carrying a definitive field encodes no flight; its
    // bytes take the same judgement in bytesField.
    refuseDefinitiveRecord(hello, 'server hello');
    // HB-1004 addendum 252: snapshot each host field once
    // under hostRead before encoding (see the helper).
    const ephemeral = hostRead(() => hello.ephemeral);
    const encryptedStatic = hostRead(() => hello.encryptedStatic);
    const encryptedPayload = hostRead(() => hello.encryptedPayload);
    const body = new ProtoWriter()
        .bytesField(1, ephemeral)
        .bytesField(2, encryptedStatic)
        .bytesField(3, encryptedPayload)
        .finish();
    return new ProtoWriter().bytesField(3, body).finish();
};
exports.encodeServerHello = encodeServerHello;
const encodeClientFinish = (finish) => {
    // fix2375 (HB-513 addendum 5): see encodeServerHello.
    refuseDefinitiveRecord(finish, 'client finish');
    const encryptedStatic = hostRead(() => finish.encryptedStatic);
    const encryptedPayload = hostRead(() => finish.encryptedPayload);
    const body = new ProtoWriter().bytesField(1, encryptedStatic).bytesField(2, encryptedPayload).finish();
    return new ProtoWriter().bytesField(4, body).finish();
};
exports.encodeClientFinish = encodeClientFinish;
const decodeHandshakeMessage = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    // HB-609 addenda 113/114: the handshake envelope takes
    // the same wire discipline as the certificate decoders
    // below. A variant field with the wrong wire type used
    // to be skipped silently (or, for wire 1/5, read as
    // bytes), two variant kinds decoded as whichever
    // branch ran first, and a duplicate known field
    // decoded first-wins — each lets a peer smuggle a
    // second interpretation of the handshake past the
    // decoder. Known fields must arrive once, length-
    // delimited, and exactly one variant may be present.
    for (const variantField of [2, 3, 4]) {
        assertFieldWire(fields, variantField, 2, 'bad-handshake', 'handshake variant field has the wrong wire type');
        assertSingleField(fields, variantField, 'bad-handshake', 'handshake message carries a duplicate variant field');
    }
    const variantsPresent = [2, 3, 4].filter((variantField) => fieldBytes(fields, variantField) !== undefined);
    if (variantsPresent.length > 1) {
        throw new errors_js_1.SessionError('bad-handshake', 'handshake message carries more than one variant');
    }
    const helloBytes = fieldBytes(fields, 2);
    if (helloBytes) {
        const inner = (0, exports.readProtoFields)(helloBytes);
        assertFieldWire(inner, 1, 2, 'bad-handshake', 'client hello ephemeral has the wrong wire type');
        assertSingleField(inner, 1, 'bad-handshake', 'client hello carries a duplicate ephemeral field');
        const ephemeral = fieldBytes(inner, 1);
        if (!ephemeral) {
            throw new errors_js_1.SessionError('bad-handshake', 'client hello without an ephemeral key');
        }
        return { kind: 'clientHello', ephemeral };
    }
    const serverBytes = fieldBytes(fields, 3);
    if (serverBytes) {
        const inner = (0, exports.readProtoFields)(serverBytes);
        for (const innerField of [1, 2, 3]) {
            assertFieldWire(inner, innerField, 2, 'bad-handshake', 'server hello field has the wrong wire type');
            assertSingleField(inner, innerField, 'bad-handshake', 'server hello carries a duplicate field');
        }
        const ephemeral = fieldBytes(inner, 1);
        const encryptedStatic = fieldBytes(inner, 2);
        const encryptedPayload = fieldBytes(inner, 3);
        if (!ephemeral || !encryptedStatic || !encryptedPayload) {
            throw new errors_js_1.SessionError('bad-handshake', 'server hello is missing one of its three parts');
        }
        return { kind: 'serverHello', hello: { ephemeral, encryptedStatic, encryptedPayload } };
    }
    const finishBytes = fieldBytes(fields, 4);
    if (finishBytes) {
        const inner = (0, exports.readProtoFields)(finishBytes);
        for (const innerField of [1, 2]) {
            assertFieldWire(inner, innerField, 2, 'bad-handshake', 'client finish field has the wrong wire type');
            assertSingleField(inner, innerField, 'bad-handshake', 'client finish carries a duplicate field');
        }
        const encryptedStatic = fieldBytes(inner, 1);
        const encryptedPayload = fieldBytes(inner, 2);
        if (!encryptedStatic || !encryptedPayload) {
            throw new errors_js_1.SessionError('bad-handshake', 'client finish is missing one of its two parts');
        }
        return { kind: 'clientFinish', finish: { encryptedStatic, encryptedPayload } };
    }
    throw new errors_js_1.SessionError('bad-handshake', 'handshake message carries no known variant');
};
exports.decodeHandshakeMessage = decodeHandshakeMessage;
const encodeCertificate = (cert) => {
    // fix2376 (HB-513 addendum 6): a lawful certificate
    // record carrying a definitive field encodes nothing;
    // its details/signature bytes judge in bytesField.
    refuseDefinitiveRecord(cert, 'noise certificate');
    const details = hostRead(() => cert.details);
    const signature = hostRead(() => cert.signature);
    return new ProtoWriter().bytesField(1, details).bytesField(2, signature).finish();
};
const decodeCertificate = (data) => {
    // fix2376 (HB-513 addendum 6): lawful certificate bytes
    // carrying a definitive field decode to nothing.
    refuseDefinitiveBytes(data, 'bad-certificate', 'noise certificate');
    const fields = (0, exports.readProtoFields)(data);
    // HB-609 addendum 130 (fix1299): the certificate
    // decoders take the handshake envelope's wire
    // discipline — a known field arriving twice (or
    // with the wrong wire type) is malformed input, not
    // a first-wins choice: a duplicated key or expiry
    // let a peer smuggle a second interpretation of
    // the certificate past verification.
    for (const field of [1, 2]) {
        assertFieldWire(fields, field, 2, 'bad-certificate', 'noise certificate field has the wrong wire type');
        assertSingleField(fields, field, 'bad-certificate', 'noise certificate carries a duplicate field');
    }
    const details = fieldBytes(fields, 1);
    const signature = fieldBytes(fields, 2);
    if (!details || !signature) {
        throw new errors_js_1.SessionError('bad-certificate', 'noise certificate is missing details or signature');
    }
    return { details, signature };
};
const encodeCertChain = (chain) => {
    // fix2376 (HB-513 addendum 6): a lawful chain record
    // carrying a definitive field encodes nothing.
    refuseDefinitiveRecord(chain, 'certificate chain');
    const leaf = hostRead(() => chain.leaf);
    const intermediate = hostRead(() => chain.intermediate);
    return new ProtoWriter().bytesField(1, encodeCertificate(leaf)).bytesField(2, encodeCertificate(intermediate)).finish();
};
exports.encodeCertChain = encodeCertChain;
const decodeCertChain = (data) => {
    // fix2376 (HB-513 addendum 6): lawful chain bytes
    // carrying a definitive field decode to nothing.
    refuseDefinitiveBytes(data, 'bad-certificate', 'certificate chain');
    const fields = (0, exports.readProtoFields)(data);
    // fix1299: duplicate leaf/intermediate fields are
    // malformed, not first-wins (see decodeCertificate).
    for (const field of [1, 2]) {
        assertFieldWire(fields, field, 2, 'bad-certificate', 'certificate chain field has the wrong wire type');
        assertSingleField(fields, field, 'bad-certificate', 'certificate chain carries a duplicate field');
    }
    const leaf = fieldBytes(fields, 1);
    const intermediate = fieldBytes(fields, 2);
    if (!leaf || !intermediate) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate chain is missing its leaf or intermediate');
    }
    return { leaf: decodeCertificate(leaf), intermediate: decodeCertificate(intermediate) };
};
exports.decodeCertChain = decodeCertChain;
// HB-1020: the wire layout is serial = 1, issuerSerial = 2,
// key = 3, notBefore = 4, notAfter = 5 — all varint except the key.
// The earlier transcription (issuer/subject strings, key = 5,
// issuerSerial = 6) rejected every live server certificate at
// decode time, so no real handshake could ever complete.
const encodeCertificateDetails = (details) => {
    // fix2376 (HB-513 addendum 6): a lawful details record
    // carrying a definitive field encodes nothing; its key
    // bytes judge in bytesField.
    refuseDefinitiveRecord(details, 'certificate details');
    const serial = hostRead(() => details.serial);
    const issuerSerial = hostRead(() => details.issuerSerial);
    const key = hostRead(() => details.key);
    const notBefore = hostRead(() => details.notBefore);
    const notAfter = hostRead(() => details.notAfter);
    const writer = new ProtoWriter().varintField(1, serial);
    if (issuerSerial !== undefined) {
        writer.varintField(2, issuerSerial);
    }
    writer.bytesField(3, key);
    if (notBefore !== undefined) {
        writer.varintField(4, notBefore);
    }
    writer.varintField(5, notAfter);
    return writer.finish();
};
exports.encodeCertificateDetails = encodeCertificateDetails;
const decodeCertificateDetails = (data) => {
    // fix2376 (HB-513 addendum 6): lawful details bytes
    // carrying a definitive field decode to nothing.
    refuseDefinitiveBytes(data, 'bad-certificate', 'certificate details');
    const fields = (0, exports.readProtoFields)(data);
    assertFieldWire(fields, 1, 0, 'bad-certificate', 'certificate details serial has the wrong wire type');
    assertFieldWire(fields, 2, 0, 'bad-certificate', 'certificate details issuerSerial has the wrong wire type');
    assertFieldWire(fields, 3, 2, 'bad-certificate', 'certificate details key has the wrong wire type');
    assertFieldWire(fields, 4, 0, 'bad-certificate', 'certificate details notBefore has the wrong wire type');
    assertFieldWire(fields, 5, 0, 'bad-certificate', 'certificate details notAfter has the wrong wire type');
    // fix1299: a duplicated details field decoded
    // first-wins — two keys or two expiries in one
    // certificate let the peer choose which reading
    // verification saw by field order alone.
    for (const field of [1, 2, 3, 4, 5]) {
        assertSingleField(fields, field, 'bad-certificate', 'certificate details carry a duplicate field');
    }
    const serial = fieldVarint(fields, 1);
    const key = fieldBytes(fields, 3);
    const notAfter = fieldVarint(fields, 5);
    if (serial === undefined || !key || notAfter === undefined) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate details are missing a required field');
    }
    const details = {
        serial: varintToSafeNumber(serial, 'bad-certificate', 'certificate details serial'),
        key,
        notAfter: varintToSafeNumber(notAfter, 'bad-certificate', 'certificate details notAfter')
    };
    const issuerSerial = fieldVarint(fields, 2);
    if (issuerSerial !== undefined) {
        details.issuerSerial = varintToSafeNumber(issuerSerial, 'bad-certificate', 'certificate details issuerSerial');
    }
    const notBefore = fieldVarint(fields, 4);
    if (notBefore !== undefined) {
        details.notBefore = varintToSafeNumber(notBefore, 'bad-certificate', 'certificate details notBefore');
    }
    return details;
};
exports.decodeCertificateDetails = decodeCertificateDetails;
const encodeAppVersion = (av) => {
    // fix2268: nested records judge before any field is written.
    refuseDefinitiveRecord(av, 'app version');
    const primary = hostRead(() => av.primary);
    const secondary = hostRead(() => av.secondary);
    const tertiary = hostRead(() => av.tertiary);
    const quaternary = hostRead(() => av.quaternary);
    const quinary = hostRead(() => av.quinary);
    const writer = new ProtoWriter().varintField(1, primary).varintField(2, secondary).varintField(3, tertiary);
    if (quaternary !== undefined) {
        writer.varintField(4, quaternary);
    }
    if (quinary !== undefined) {
        writer.varintField(5, quinary);
    }
    return writer.finish();
};
const decodeAppVersion = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    for (const versionFieldNo of [1, 2, 3, 4, 5]) {
        assertFieldWire(fields, versionFieldNo, 0, 'bad-client-payload', 'app version field has the wrong wire type');
    }
    // fix1300: duplicate known fields are malformed, not first-wins
    for (const versionFieldNo of [1, 2, 3, 4, 5]) {
        assertSingleField(fields, versionFieldNo, 'bad-client-payload', 'app version field arrived more than once');
    }
    const av = {
        primary: varintToSafeNumber(fieldVarint(fields, 1) ?? 0n, 'bad-client-payload', 'app version primary'),
        secondary: varintToSafeNumber(fieldVarint(fields, 2) ?? 0n, 'bad-client-payload', 'app version secondary'),
        tertiary: varintToSafeNumber(fieldVarint(fields, 3) ?? 0n, 'bad-client-payload', 'app version tertiary')
    };
    const quaternary = fieldVarint(fields, 4);
    if (quaternary !== undefined) {
        av.quaternary = varintToSafeNumber(quaternary, 'bad-client-payload', 'app version quaternary');
    }
    const quinary = fieldVarint(fields, 5);
    if (quinary !== undefined) {
        av.quinary = varintToSafeNumber(quinary, 'bad-client-payload', 'app version quinary');
    }
    return av;
};
const encodeUserAgent = (ua) => {
    refuseDefinitiveRecord(ua, 'user agent');
    // HB-1004 addendum 252: every field is read once into a
    // local — the presence check and the encode used to read
    // the same getter twice, so a flipping accessor could
    // pass the check with one value and encode another (or
    // throw raw on the second read).
    const platform = hostRead(() => ua.platform);
    const appVersion = hostRead(() => ua.appVersion);
    const mcc = hostRead(() => ua.mcc);
    const mnc = hostRead(() => ua.mnc);
    const osVersion = hostRead(() => ua.osVersion);
    const manufacturer = hostRead(() => ua.manufacturer);
    const device = hostRead(() => ua.device);
    const osBuildNumber = hostRead(() => ua.osBuildNumber);
    const phoneId = hostRead(() => ua.phoneId);
    const releaseChannel = hostRead(() => ua.releaseChannel);
    const localeLanguageIso6391 = hostRead(() => ua.localeLanguageIso6391);
    const localeCountryIso31661Alpha2 = hostRead(() => ua.localeCountryIso31661Alpha2);
    const writer = new ProtoWriter();
    if (platform !== undefined) {
        writer.varintField(1, platform);
    }
    if (appVersion) {
        writer.bytesField(2, encodeAppVersion(appVersion));
    }
    if (mcc !== undefined) {
        writer.stringField(3, mcc);
    }
    if (mnc !== undefined) {
        writer.stringField(4, mnc);
    }
    if (osVersion !== undefined) {
        writer.stringField(5, osVersion);
    }
    if (manufacturer !== undefined) {
        writer.stringField(6, manufacturer);
    }
    if (device !== undefined) {
        writer.stringField(7, device);
    }
    if (osBuildNumber !== undefined) {
        writer.stringField(8, osBuildNumber);
    }
    if (phoneId !== undefined) {
        writer.stringField(9, phoneId);
    }
    if (releaseChannel !== undefined) {
        writer.varintField(10, releaseChannel);
    }
    if (localeLanguageIso6391 !== undefined) {
        writer.stringField(11, localeLanguageIso6391);
    }
    if (localeCountryIso31661Alpha2 !== undefined) {
        writer.stringField(12, localeCountryIso31661Alpha2);
    }
    return writer.finish();
};
const decodeUserAgent = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    assertFieldWire(fields, 1, 0, 'bad-client-payload', 'user agent platform has the wrong wire type');
    assertFieldWire(fields, 2, 2, 'bad-client-payload', 'user agent appVersion has the wrong wire type');
    for (const stringFieldNo of [3, 4, 5, 6, 7, 8, 9, 11, 12]) {
        assertFieldWire(fields, stringFieldNo, 2, 'bad-client-payload', 'user agent string field has the wrong wire type');
    }
    assertFieldWire(fields, 10, 0, 'bad-client-payload', 'user agent releaseChannel has the wrong wire type');
    for (const uaFieldNo of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
        assertSingleField(fields, uaFieldNo, 'bad-client-payload', 'user agent field arrived more than once');
    }
    const ua = {};
    const platform = fieldVarint(fields, 1);
    if (platform !== undefined) {
        ua.platform = varintToSafeNumber(platform, 'bad-client-payload', 'user agent platform');
    }
    const avBytes = fieldBytes(fields, 2);
    if (avBytes) {
        ua.appVersion = decodeAppVersion(avBytes);
    }
    const setIf = (key, value) => {
        if (value !== undefined) {
            ua[key] = value;
        }
    };
    setIf('mcc', fieldString(fields, 3));
    setIf('mnc', fieldString(fields, 4));
    setIf('osVersion', fieldString(fields, 5));
    setIf('manufacturer', fieldString(fields, 6));
    setIf('device', fieldString(fields, 7));
    setIf('osBuildNumber', fieldString(fields, 8));
    setIf('phoneId', fieldString(fields, 9));
    const releaseChannel = fieldVarint(fields, 10);
    if (releaseChannel !== undefined) {
        ua.releaseChannel = varintToSafeNumber(releaseChannel, 'bad-client-payload', 'user agent releaseChannel');
    }
    setIf('localeLanguageIso6391', fieldString(fields, 11));
    setIf('localeCountryIso31661Alpha2', fieldString(fields, 12));
    return ua;
};
const encodeHistorySyncConfig = (config) => {
    refuseDefinitiveRecord(config, 'history sync config');
    const storageQuotaMb = hostRead(() => config.storageQuotaMb);
    const inlineInitialPayloadInE2EeMsg = hostRead(() => config.inlineInitialPayloadInE2EeMsg);
    const supportCallLogHistory = hostRead(() => config.supportCallLogHistory);
    const supportBotUserAgentChatHistory = hostRead(() => config.supportBotUserAgentChatHistory);
    const supportCagReactionsAndPolls = hostRead(() => config.supportCagReactionsAndPolls);
    const supportBizHostedMsg = hostRead(() => config.supportBizHostedMsg);
    const supportRecentSyncChunkMessageCountTuning = hostRead(() => config.supportRecentSyncChunkMessageCountTuning);
    const supportHostedGroupMsg = hostRead(() => config.supportHostedGroupMsg);
    const supportFbidBotChatHistory = hostRead(() => config.supportFbidBotChatHistory);
    const supportMessageAssociation = hostRead(() => config.supportMessageAssociation);
    const supportGroupHistory = hostRead(() => config.supportGroupHistory);
    const writer = new ProtoWriter();
    if (storageQuotaMb !== undefined) {
        writer.varintField(3, storageQuotaMb);
    }
    if (inlineInitialPayloadInE2EeMsg !== undefined) {
        writer.boolField(4, inlineInitialPayloadInE2EeMsg);
    }
    if (supportCallLogHistory !== undefined) {
        writer.boolField(6, supportCallLogHistory);
    }
    if (supportBotUserAgentChatHistory !== undefined) {
        writer.boolField(7, supportBotUserAgentChatHistory);
    }
    if (supportCagReactionsAndPolls !== undefined) {
        writer.boolField(8, supportCagReactionsAndPolls);
    }
    if (supportBizHostedMsg !== undefined) {
        writer.boolField(9, supportBizHostedMsg);
    }
    if (supportRecentSyncChunkMessageCountTuning !== undefined) {
        writer.boolField(10, supportRecentSyncChunkMessageCountTuning);
    }
    if (supportHostedGroupMsg !== undefined) {
        writer.boolField(11, supportHostedGroupMsg);
    }
    if (supportFbidBotChatHistory !== undefined) {
        writer.boolField(12, supportFbidBotChatHistory);
    }
    if (supportMessageAssociation !== undefined) {
        writer.boolField(14, supportMessageAssociation);
    }
    if (supportGroupHistory !== undefined) {
        writer.boolField(15, supportGroupHistory);
    }
    return writer.finish();
};
const decodeHistorySyncConfig = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    assertFieldWire(fields, 3, 0, 'bad-client-payload', 'history sync storageQuotaMb has the wrong wire type');
    for (const boolFieldNo of [4, 6, 7, 8, 9, 10, 11, 12, 14, 15]) {
        assertFieldWire(fields, boolFieldNo, 0, 'bad-client-payload', 'history sync flag has the wrong wire type');
    }
    for (const historyFieldNo of [3, 4, 6, 7, 8, 9, 10, 11, 12, 14, 15]) {
        assertSingleField(fields, historyFieldNo, 'bad-client-payload', 'history sync field arrived more than once');
    }
    const config = {};
    const storageQuotaMb = fieldVarint(fields, 3);
    if (storageQuotaMb !== undefined) {
        config.storageQuotaMb = varintToSafeNumber(storageQuotaMb, 'bad-client-payload', 'history sync storageQuotaMb');
    }
    const setBool = (key, fieldNo) => {
        const value = fieldVarint(fields, fieldNo);
        if (value !== undefined) {
            ;
            config[key] = value !== 0n;
        }
    };
    setBool('inlineInitialPayloadInE2EeMsg', 4);
    setBool('supportCallLogHistory', 6);
    setBool('supportBotUserAgentChatHistory', 7);
    setBool('supportCagReactionsAndPolls', 8);
    setBool('supportBizHostedMsg', 9);
    setBool('supportRecentSyncChunkMessageCountTuning', 10);
    setBool('supportHostedGroupMsg', 11);
    setBool('supportFbidBotChatHistory', 12);
    setBool('supportMessageAssociation', 14);
    setBool('supportGroupHistory', 15);
    return config;
};
const encodeDeviceProps = (props) => {
    refuseDefinitiveRecord(props, 'device props');
    const os = hostRead(() => props.os);
    const version = hostRead(() => props.version);
    const platformType = hostRead(() => props.platformType);
    const requireFullSync = hostRead(() => props.requireFullSync);
    const historySyncConfig = hostRead(() => props.historySyncConfig);
    const writer = new ProtoWriter();
    if (os !== undefined) {
        writer.stringField(1, os);
    }
    if (version) {
        writer.bytesField(2, encodeAppVersion(version));
    }
    if (platformType !== undefined) {
        writer.varintField(3, platformType);
    }
    if (requireFullSync !== undefined) {
        writer.boolField(4, requireFullSync);
    }
    if (historySyncConfig) {
        writer.bytesField(5, encodeHistorySyncConfig(historySyncConfig));
    }
    return writer.finish();
};
const decodeDeviceProps = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    assertFieldWire(fields, 1, 2, 'bad-client-payload', 'device props os has the wrong wire type');
    assertFieldWire(fields, 2, 2, 'bad-client-payload', 'device props version has the wrong wire type');
    assertFieldWire(fields, 3, 0, 'bad-client-payload', 'device props platformType has the wrong wire type');
    assertFieldWire(fields, 4, 0, 'bad-client-payload', 'device props requireFullSync has the wrong wire type');
    assertFieldWire(fields, 5, 2, 'bad-client-payload', 'device props historySyncConfig has the wrong wire type');
    for (const propsFieldNo of [1, 2, 3, 4, 5]) {
        assertSingleField(fields, propsFieldNo, 'bad-client-payload', 'device props field arrived more than once');
    }
    const props = {};
    const os = fieldString(fields, 1);
    if (os !== undefined) {
        props.os = os;
    }
    const versionBytes = fieldBytes(fields, 2);
    if (versionBytes) {
        props.version = decodeAppVersion(versionBytes);
    }
    const platformType = fieldVarint(fields, 3);
    if (platformType !== undefined) {
        props.platformType = varintToSafeNumber(platformType, 'bad-client-payload', 'device props platformType');
    }
    const requireFullSync = fieldVarint(fields, 4);
    if (requireFullSync !== undefined) {
        props.requireFullSync = requireFullSync !== 0n;
    }
    const historyBytes = fieldBytes(fields, 5);
    if (historyBytes) {
        props.historySyncConfig = decodeHistorySyncConfig(historyBytes);
    }
    return props;
};
// HB-945 addendum 3: the registration fields carry recorded
// exact lengths (spec/noise-session.md; the composition path
// in client/payload.ts builds them at these widths). The
// proto boundary judged presence only, so an all-empty
// registration encoded and decoded cleanly — a payload no
// server accepts, produced and accepted by this layer.
const DEVICE_PAIRING_FIELD_LENGTHS = {
    eRegid: 4,
    eKeytype: 1,
    eIdent: 33,
    eSkeyId: 3,
    eSkeyVal: 33,
    eSkeySig: 64,
    buildHash: 16
};
const encodeDevicePairingRegistration = (registration) => {
    refuseDefinitiveRecord(registration, 'device pairing registration');
    const eRegid = hostRead(() => registration.eRegid);
    const eKeytype = hostRead(() => registration.eKeytype);
    const eIdent = hostRead(() => registration.eIdent);
    const eSkeyId = hostRead(() => registration.eSkeyId);
    const eSkeyVal = hostRead(() => registration.eSkeyVal);
    const eSkeySig = hostRead(() => registration.eSkeySig);
    const buildHash = hostRead(() => registration.buildHash);
    const deviceProps = hostRead(() => registration.deviceProps);
    for (const [label, value] of [
        ['eRegid', eRegid],
        ['eKeytype', eKeytype],
        ['eIdent', eIdent],
        ['eSkeyId', eSkeyId],
        ['eSkeyVal', eSkeyVal],
        ['eSkeySig', eSkeySig],
        ['buildHash', buildHash]
    ]) {
        const expected = DEVICE_PAIRING_FIELD_LENGTHS[label];
        refuseDefinitiveRecord(value, `device pairing registration field ${label}`);
        if (!isByteArray(value) || intrinsicByteLength(value) !== expected) {
            throw new errors_js_1.SessionError('bad-protobuf-value', `device pairing registration field ${label} must be exactly ${expected} bytes`);
        }
    }
    return new ProtoWriter()
        .bytesField(1, eRegid)
        .bytesField(2, eKeytype)
        .bytesField(3, eIdent)
        .bytesField(4, eSkeyId)
        .bytesField(5, eSkeyVal)
        .bytesField(6, eSkeySig)
        .bytesField(7, buildHash)
        .bytesField(8, encodeDeviceProps(deviceProps))
        .finish();
};
const decodeDevicePairingRegistration = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    for (const bytesFieldNo of [1, 2, 3, 4, 5, 6, 7, 8]) {
        assertFieldWire(fields, bytesFieldNo, 2, 'bad-client-payload', 'device pairing registration field has the wrong wire type');
    }
    for (const regFieldNo of [1, 2, 3, 4, 5, 6, 7, 8]) {
        assertSingleField(fields, regFieldNo, 'bad-client-payload', 'device pairing registration field arrived more than once');
    }
    const eRegid = fieldBytes(fields, 1);
    const eKeytype = fieldBytes(fields, 2);
    const eIdent = fieldBytes(fields, 3);
    const eSkeyId = fieldBytes(fields, 4);
    const eSkeyVal = fieldBytes(fields, 5);
    const eSkeySig = fieldBytes(fields, 6);
    const buildHash = fieldBytes(fields, 7);
    const devicePropsBytes = fieldBytes(fields, 8);
    if (!eRegid || !eKeytype || !eIdent || !eSkeyId || !eSkeyVal || !eSkeySig || !buildHash || !devicePropsBytes) {
        throw new errors_js_1.SessionError('bad-client-payload', 'device pairing registration is missing a required field');
    }
    // HB-945 addendum 3: presence is not the domain — an
    // empty Uint8Array is truthy, so the check above waved
    // zero-length fields through. Each field takes its
    // recorded exact length at this boundary too.
    for (const [label, value] of [
        ['eRegid', eRegid],
        ['eKeytype', eKeytype],
        ['eIdent', eIdent],
        ['eSkeyId', eSkeyId],
        ['eSkeyVal', eSkeyVal],
        ['eSkeySig', eSkeySig],
        ['buildHash', buildHash]
    ]) {
        const expected = DEVICE_PAIRING_FIELD_LENGTHS[label];
        if (intrinsicByteLength(value) !== expected) {
            throw new errors_js_1.SessionError('bad-client-payload', `device pairing registration field ${label} must be exactly ${expected} bytes, got ${intrinsicByteLength(value)}`);
        }
    }
    return {
        eRegid,
        eKeytype,
        eIdent,
        eSkeyId,
        eSkeyVal,
        eSkeySig,
        buildHash,
        deviceProps: decodeDeviceProps(devicePropsBytes)
    };
};
const encodeClientPayload = (payload) => {
    // HB-1004 addendum 252: snapshot every host field once
    // under hostRead before encoding — the direct reads let
    // a throwing username getter escape raw from here and,
    // through the NoiseInitiator constructor, replace the
    // structured construction verdict with a bare Error.
    // Nested payloads snapshot the same way in their own
    // encoders, so a revoked webInfo/userAgent object takes
    // the structured refusal too.
    // fix2268: the payload record and its nested records
    // (userAgent/appVersion/webInfo/devicePairingData, judged
    // in their encoders) refuse before any field is written.
    refuseDefinitiveRecord(payload, 'client payload');
    const username = hostRead(() => payload.username);
    const passive = hostRead(() => payload.passive);
    const userAgent = hostRead(() => payload.userAgent);
    const webInfo = hostRead(() => payload.webInfo);
    const pushName = hostRead(() => payload.pushName);
    const connectType = hostRead(() => payload.connectType);
    const connectReason = hostRead(() => payload.connectReason);
    const device = hostRead(() => payload.device);
    const devicePairingData = hostRead(() => payload.devicePairingData);
    const pull = hostRead(() => payload.pull);
    const lidDbMigrated = hostRead(() => payload.lidDbMigrated);
    const writer = new ProtoWriter();
    if (username !== undefined) {
        writer.varintField(1, username);
    }
    if (passive !== undefined) {
        writer.boolField(3, passive);
    }
    if (userAgent) {
        writer.bytesField(5, encodeUserAgent(userAgent));
    }
    if (webInfo) {
        refuseDefinitiveRecord(webInfo, 'web info');
        const webSubPlatform = hostRead(() => webInfo.webSubPlatform);
        const webWriter = new ProtoWriter();
        if (webSubPlatform !== undefined) {
            webWriter.varintField(4, webSubPlatform);
        }
        writer.bytesField(6, webWriter.finish());
    }
    if (pushName !== undefined) {
        writer.stringField(7, pushName);
    }
    if (connectType !== undefined) {
        writer.varintField(12, connectType);
    }
    if (connectReason !== undefined) {
        writer.varintField(13, connectReason);
    }
    if (device !== undefined) {
        writer.varintField(18, device);
    }
    if (devicePairingData) {
        writer.bytesField(19, encodeDevicePairingRegistration(devicePairingData));
    }
    if (pull !== undefined) {
        writer.boolField(33, pull);
    }
    if (lidDbMigrated !== undefined) {
        writer.boolField(41, lidDbMigrated);
    }
    return writer.finish();
};
exports.encodeClientPayload = encodeClientPayload;
const decodeClientPayload = (data) => {
    // fix2377 (HB-513 addendum 7): lawful payload bytes
    // carrying a definitive field decode to nothing (the
    // readProtoFields judgement, named at this boundary).
    refuseDefinitiveBytes(data, 'bad-protobuf', 'client payload');
    const fields = (0, exports.readProtoFields)(data);
    assertFieldWire(fields, 1, 0, 'bad-client-payload', 'client payload username has the wrong wire type');
    assertFieldWire(fields, 3, 0, 'bad-client-payload', 'client payload passive has the wrong wire type');
    assertFieldWire(fields, 5, 2, 'bad-client-payload', 'client payload userAgent has the wrong wire type');
    assertFieldWire(fields, 6, 2, 'bad-client-payload', 'client payload webInfo has the wrong wire type');
    assertFieldWire(fields, 7, 2, 'bad-client-payload', 'client payload pushName has the wrong wire type');
    assertFieldWire(fields, 12, 0, 'bad-client-payload', 'client payload connectType has the wrong wire type');
    assertFieldWire(fields, 13, 0, 'bad-client-payload', 'client payload connectReason has the wrong wire type');
    assertFieldWire(fields, 18, 0, 'bad-client-payload', 'client payload device has the wrong wire type');
    assertFieldWire(fields, 19, 2, 'bad-client-payload', 'client payload devicePairingData has the wrong wire type');
    assertFieldWire(fields, 33, 0, 'bad-client-payload', 'client payload pull has the wrong wire type');
    assertFieldWire(fields, 41, 0, 'bad-client-payload', 'client payload lidDbMigrated has the wrong wire type');
    for (const payloadFieldNo of [1, 3, 5, 6, 7, 12, 13, 18, 19, 33, 41]) {
        assertSingleField(fields, payloadFieldNo, 'bad-client-payload', 'client payload field arrived more than once');
    }
    const payload = {};
    const username = fieldVarint(fields, 1);
    if (username !== undefined) {
        payload.username = varintToSafeNumber(username, 'bad-client-payload', 'client payload username');
    }
    const passive = fieldVarint(fields, 3);
    if (passive !== undefined) {
        payload.passive = passive !== 0n;
    }
    const uaBytes = fieldBytes(fields, 5);
    if (uaBytes) {
        payload.userAgent = decodeUserAgent(uaBytes);
    }
    const webBytes = fieldBytes(fields, 6);
    if (webBytes) {
        const webFields = (0, exports.readProtoFields)(webBytes);
        assertFieldWire(webFields, 4, 0, 'bad-client-payload', 'web info webSubPlatform has the wrong wire type');
        assertSingleField(webFields, 4, 'bad-client-payload', 'web info webSubPlatform arrived more than once');
        const webSubPlatform = fieldVarint(webFields, 4);
        payload.webInfo =
            webSubPlatform === undefined ? {} : { webSubPlatform: varintToSafeNumber(webSubPlatform, 'bad-client-payload', 'web info webSubPlatform') };
    }
    const pushName = fieldString(fields, 7);
    if (pushName !== undefined) {
        payload.pushName = pushName;
    }
    const connectType = fieldVarint(fields, 12);
    if (connectType !== undefined) {
        payload.connectType = varintToSafeNumber(connectType, 'bad-client-payload', 'client payload connectType');
    }
    const connectReason = fieldVarint(fields, 13);
    if (connectReason !== undefined) {
        payload.connectReason = varintToSafeNumber(connectReason, 'bad-client-payload', 'client payload connectReason');
    }
    const device = fieldVarint(fields, 18);
    if (device !== undefined) {
        payload.device = varintToSafeNumber(device, 'bad-client-payload', 'client payload device');
    }
    const registrationBytes = fieldBytes(fields, 19);
    if (registrationBytes) {
        payload.devicePairingData = decodeDevicePairingRegistration(registrationBytes);
    }
    const pull = fieldVarint(fields, 33);
    if (pull !== undefined) {
        payload.pull = pull !== 0n;
    }
    const lidDbMigrated = fieldVarint(fields, 41);
    if (lidDbMigrated !== undefined) {
        payload.lidDbMigrated = lidDbMigrated !== 0n;
    }
    return payload;
};
exports.decodeClientPayload = decodeClientPayload;
//# sourceMappingURL=proto.js.map