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
            throw new errors_js_1.SessionError('bad-protobuf-value', `protobuf field number ${field} is outside the 1..${MAX_FIELD_NUMBER} range`);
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
        return this.varintField(field, value ? 1 : 0);
    }
    bytesField(field, data) {
        if (data.length > MAX_BYTES_FIELD_LENGTH) {
            throw new errors_js_1.SessionError('bad-protobuf-value', `bytes field ${field} carries ${data.length} bytes, above the ${MAX_BYTES_FIELD_LENGTH}-byte cap`);
        }
        this.tag(field, 2);
        this.varint(data.length);
        for (const b of data) {
            this.parts.push(b);
        }
        return this;
    }
    stringField(field, value) {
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
    if (!(data instanceof Uint8Array)) {
        throw new errors_js_1.SessionError('bad-protobuf', 'a protobuf payload must be a Uint8Array of wire bytes', {
            received: data === null ? 'null' : typeof data
        });
    }
    const fields = [];
    let cursor = 0;
    const readVarint = () => {
        let result = 0n;
        let shift = 0n;
        for (let i = 0; i < 10; i++) {
            if (cursor >= data.length) {
                throw new errors_js_1.SessionError('bad-protobuf', 'truncated varint in protobuf payload');
            }
            const byte = data[cursor++];
            result |= BigInt(byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) {
                return result;
            }
            shift += 7n;
        }
        throw new errors_js_1.SessionError('bad-protobuf', 'varint longer than 10 bytes in protobuf payload');
    };
    while (cursor < data.length) {
        if (fields.length >= exports.MAX_PROTO_FIELDS) {
            throw new errors_js_1.SessionError('bad-protobuf', `protobuf payload carries more than ${exports.MAX_PROTO_FIELDS} fields`, {
                limit: exports.MAX_PROTO_FIELDS
            });
        }
        const tag = readVarint();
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
            fields.push({ field, wire, varint: readVarint() });
        }
        else if (wire === 2) {
            const lengthBig = readVarint();
            if (lengthBig > BigInt(data.length - cursor)) {
                throw new errors_js_1.SessionError('bad-protobuf', 'length-delimited field overruns the payload');
            }
            const length = Number(lengthBig);
            fields.push({ field, wire, bytes: data.subarray(cursor, cursor + length) });
            cursor += length;
        }
        else if (wire === 1) {
            if (cursor + 8 > data.length) {
                throw new errors_js_1.SessionError('bad-protobuf', 'truncated 64-bit field in protobuf payload');
            }
            fields.push({ field, wire, bytes: data.subarray(cursor, cursor + 8) });
            cursor += 8;
        }
        else if (wire === 5) {
            if (cursor + 4 > data.length) {
                throw new errors_js_1.SessionError('bad-protobuf', 'truncated 32-bit field in protobuf payload');
            }
            fields.push({ field, wire, bytes: data.subarray(cursor, cursor + 4) });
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
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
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
const encodeClientHello = (ephemeral) => {
    const hello = new ProtoWriter().bytesField(1, ephemeral).finish();
    return new ProtoWriter().bytesField(1, hello).finish();
};
exports.encodeClientHello = encodeClientHello;
const encodeServerHello = (hello) => {
    const body = new ProtoWriter()
        .bytesField(1, hello.ephemeral)
        .bytesField(2, hello.encryptedStatic)
        .bytesField(3, hello.encryptedPayload)
        .finish();
    return new ProtoWriter().bytesField(2, body).finish();
};
exports.encodeServerHello = encodeServerHello;
const encodeClientFinish = (finish) => {
    const body = new ProtoWriter().bytesField(1, finish.encryptedStatic).bytesField(2, finish.encryptedPayload).finish();
    return new ProtoWriter().bytesField(3, body).finish();
};
exports.encodeClientFinish = encodeClientFinish;
const decodeHandshakeMessage = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    const helloBytes = fieldBytes(fields, 1);
    if (helloBytes) {
        const ephemeral = fieldBytes((0, exports.readProtoFields)(helloBytes), 1);
        if (!ephemeral) {
            throw new errors_js_1.SessionError('bad-handshake', 'client hello without an ephemeral key');
        }
        return { kind: 'clientHello', ephemeral };
    }
    const serverBytes = fieldBytes(fields, 2);
    if (serverBytes) {
        const inner = (0, exports.readProtoFields)(serverBytes);
        const ephemeral = fieldBytes(inner, 1);
        const encryptedStatic = fieldBytes(inner, 2);
        const encryptedPayload = fieldBytes(inner, 3);
        if (!ephemeral || !encryptedStatic || !encryptedPayload) {
            throw new errors_js_1.SessionError('bad-handshake', 'server hello is missing one of its three parts');
        }
        return { kind: 'serverHello', hello: { ephemeral, encryptedStatic, encryptedPayload } };
    }
    const finishBytes = fieldBytes(fields, 3);
    if (finishBytes) {
        const inner = (0, exports.readProtoFields)(finishBytes);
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
    return new ProtoWriter().bytesField(1, cert.details).bytesField(2, cert.signature).finish();
};
const decodeCertificate = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    const details = fieldBytes(fields, 1);
    const signature = fieldBytes(fields, 2);
    if (!details || !signature) {
        throw new errors_js_1.SessionError('bad-certificate', 'noise certificate is missing details or signature');
    }
    return { details, signature };
};
const encodeCertChain = (chain) => {
    return new ProtoWriter().bytesField(1, encodeCertificate(chain.leaf)).bytesField(2, encodeCertificate(chain.intermediate)).finish();
};
exports.encodeCertChain = encodeCertChain;
const decodeCertChain = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    const leaf = fieldBytes(fields, 1);
    const intermediate = fieldBytes(fields, 2);
    if (!leaf || !intermediate) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate chain is missing its leaf or intermediate');
    }
    return { leaf: decodeCertificate(leaf), intermediate: decodeCertificate(intermediate) };
};
exports.decodeCertChain = decodeCertChain;
const encodeCertificateDetails = (details) => {
    const writer = new ProtoWriter()
        .varintField(1, details.serial)
        .stringField(2, details.issuer)
        .varintField(3, details.expires)
        .stringField(4, details.subject)
        .bytesField(5, details.key);
    if (details.issuerSerial !== undefined) {
        writer.varintField(6, details.issuerSerial);
    }
    return writer.finish();
};
exports.encodeCertificateDetails = encodeCertificateDetails;
const decodeCertificateDetails = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    assertFieldWire(fields, 1, 0, 'bad-certificate', 'certificate details serial has the wrong wire type');
    assertFieldWire(fields, 2, 2, 'bad-certificate', 'certificate details issuer has the wrong wire type');
    assertFieldWire(fields, 3, 0, 'bad-certificate', 'certificate details expires has the wrong wire type');
    assertFieldWire(fields, 4, 2, 'bad-certificate', 'certificate details subject has the wrong wire type');
    assertFieldWire(fields, 5, 2, 'bad-certificate', 'certificate details key has the wrong wire type');
    assertFieldWire(fields, 6, 0, 'bad-certificate', 'certificate details issuerSerial has the wrong wire type');
    const serial = fieldVarint(fields, 1);
    const issuer = fieldString(fields, 2);
    const expires = fieldVarint(fields, 3);
    const subject = fieldString(fields, 4);
    const key = fieldBytes(fields, 5);
    if (serial === undefined || issuer === undefined || expires === undefined || subject === undefined || !key) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate details are missing a required field');
    }
    const details = {
        serial: varintToSafeNumber(serial, 'bad-certificate', 'certificate details serial'),
        issuer,
        expires: varintToSafeNumber(expires, 'bad-certificate', 'certificate details expires'),
        subject,
        key
    };
    const issuerSerial = fieldVarint(fields, 6);
    if (issuerSerial !== undefined) {
        details.issuerSerial = varintToSafeNumber(issuerSerial, 'bad-certificate', 'certificate details issuerSerial');
    }
    return details;
};
exports.decodeCertificateDetails = decodeCertificateDetails;
const encodeClientPayload = (payload) => {
    const writer = new ProtoWriter();
    if (payload.username !== undefined) {
        writer.varintField(1, payload.username);
    }
    if (payload.passive !== undefined) {
        writer.boolField(2, payload.passive);
    }
    if (payload.userAgent) {
        const ua = payload.userAgent;
        const uaWriter = new ProtoWriter();
        if (ua.platform !== undefined) {
            uaWriter.varintField(1, ua.platform);
        }
        if (ua.appVersion) {
            const av = ua.appVersion;
            const avWriter = new ProtoWriter().varintField(1, av.primary).varintField(2, av.secondary).varintField(3, av.tertiary);
            if (av.quaternary !== undefined) {
                avWriter.varintField(4, av.quaternary);
            }
            uaWriter.bytesField(2, avWriter.finish());
        }
        if (ua.mcc !== undefined) {
            uaWriter.stringField(3, ua.mcc);
        }
        if (ua.mnc !== undefined) {
            uaWriter.stringField(4, ua.mnc);
        }
        if (ua.osVersion !== undefined) {
            uaWriter.stringField(5, ua.osVersion);
        }
        if (ua.manufacturer !== undefined) {
            uaWriter.stringField(6, ua.manufacturer);
        }
        if (ua.device !== undefined) {
            uaWriter.stringField(7, ua.device);
        }
        if (ua.osBuildNumber !== undefined) {
            uaWriter.stringField(8, ua.osBuildNumber);
        }
        writer.bytesField(3, uaWriter.finish());
    }
    if (payload.webInfo) {
        const webWriter = new ProtoWriter();
        if (payload.webInfo.webSubPlatform !== undefined) {
            webWriter.varintField(1, payload.webInfo.webSubPlatform);
        }
        writer.bytesField(5, webWriter.finish());
    }
    return writer.finish();
};
exports.encodeClientPayload = encodeClientPayload;
const decodeClientPayload = (data) => {
    const fields = (0, exports.readProtoFields)(data);
    assertFieldWire(fields, 1, 0, 'bad-client-payload', 'client payload username has the wrong wire type');
    assertFieldWire(fields, 2, 0, 'bad-client-payload', 'client payload passive has the wrong wire type');
    assertFieldWire(fields, 3, 2, 'bad-client-payload', 'client payload userAgent has the wrong wire type');
    assertFieldWire(fields, 5, 2, 'bad-client-payload', 'client payload webInfo has the wrong wire type');
    const payload = {};
    const username = fieldVarint(fields, 1);
    if (username !== undefined) {
        payload.username = varintToSafeNumber(username, 'bad-client-payload', 'client payload username');
    }
    const passive = fieldVarint(fields, 2);
    if (passive !== undefined) {
        payload.passive = passive !== 0n;
    }
    const uaBytes = fieldBytes(fields, 3);
    if (uaBytes) {
        const uaFields = (0, exports.readProtoFields)(uaBytes);
        assertFieldWire(uaFields, 1, 0, 'bad-client-payload', 'user agent platform has the wrong wire type');
        assertFieldWire(uaFields, 2, 2, 'bad-client-payload', 'user agent appVersion has the wrong wire type');
        for (const stringFieldNo of [3, 4, 5, 6, 7, 8]) {
            assertFieldWire(uaFields, stringFieldNo, 2, 'bad-client-payload', 'user agent string field has the wrong wire type');
        }
        const ua = {};
        const platform = fieldVarint(uaFields, 1);
        if (platform !== undefined) {
            ua.platform = varintToSafeNumber(platform, 'bad-client-payload', 'user agent platform');
        }
        const avBytes = fieldBytes(uaFields, 2);
        if (avBytes) {
            const avFields = (0, exports.readProtoFields)(avBytes);
            for (const versionFieldNo of [1, 2, 3, 4]) {
                assertFieldWire(avFields, versionFieldNo, 0, 'bad-client-payload', 'app version field has the wrong wire type');
            }
            const av = {
                primary: varintToSafeNumber(fieldVarint(avFields, 1) ?? 0n, 'bad-client-payload', 'app version primary'),
                secondary: varintToSafeNumber(fieldVarint(avFields, 2) ?? 0n, 'bad-client-payload', 'app version secondary'),
                tertiary: varintToSafeNumber(fieldVarint(avFields, 3) ?? 0n, 'bad-client-payload', 'app version tertiary')
            };
            const quaternary = fieldVarint(avFields, 4);
            if (quaternary !== undefined) {
                av.quaternary = varintToSafeNumber(quaternary, 'bad-client-payload', 'app version quaternary');
            }
            ua.appVersion = av;
        }
        const setIf = (key, value) => {
            if (value !== undefined) {
                ua[key] = value;
            }
        };
        setIf('mcc', fieldString(uaFields, 3));
        setIf('mnc', fieldString(uaFields, 4));
        setIf('osVersion', fieldString(uaFields, 5));
        setIf('manufacturer', fieldString(uaFields, 6));
        setIf('device', fieldString(uaFields, 7));
        setIf('osBuildNumber', fieldString(uaFields, 8));
        payload.userAgent = ua;
    }
    const webBytes = fieldBytes(fields, 5);
    if (webBytes) {
        const webFields = (0, exports.readProtoFields)(webBytes);
        assertFieldWire(webFields, 1, 0, 'bad-client-payload', 'web info webSubPlatform has the wrong wire type');
        const webSubPlatform = fieldVarint(webFields, 1);
        payload.webInfo =
            webSubPlatform === undefined ? {} : { webSubPlatform: varintToSafeNumber(webSubPlatform, 'bad-client-payload', 'web info webSubPlatform') };
    }
    return payload;
};
exports.decodeClientPayload = decodeClientPayload;
//# sourceMappingURL=proto.js.map