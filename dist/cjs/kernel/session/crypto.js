"use strict";
// Cryptographic primitives over node:crypto — no third-party crypto code.
//
// X25519 provides key agreement for the Noise handshake, Ed25519 provides
// the certificate signatures, AES-256-GCM the handshake/transport cipher,
// SHA-256 the handshake hash, HKDF-SHA256 the key schedule. Raw key
// material is exchanged as 32-byte buffers throughout the kernel.
Object.defineProperty(exports, "__esModule", { value: true });
exports.xeddsaSign = exports.xeddsaVerify = exports.counterIv = exports.hkdfSha256 = exports.sha256 = exports.aesGcmDecrypt = exports.aesGcmEncrypt = exports.ed25519Verify = exports.ed25519Sign = exports.x25519SharedSecret = exports.isBlacklistedCurvePoint = exports.isPubliclyDerivableX25519PrivateKey = exports.deriveX25519PublicKey = exports.generateEd25519KeyPair = exports.generateX25519KeyPair = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../errors.js");
// fix2276 (HB-1004 addendum 398): the definitive-refusal
// judgement the signal boundaries apply, mirrored for key
// material — acknowledged === false, or a non-empty
// error/errors field beside lawful bytes or a lawful pair
// record, is material the caller declared failed. The
// empty domain matches the signal predicate exactly (0,
// '' and [] are not refusals), and a throwing field getter
// proves nothing and is guarded; the shape guards below
// still judge whatever material remains.
const hasDefinitiveRefusalFields = (value) => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    try {
        const record = value;
        const error = record.error;
        const errors = record.errors;
        return (record.acknowledged === false ||
            (error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 150: byte lengths at this boundary are
// measured through the intrinsic TypedArray getter, never the
// shadowable `length` property — a 5-byte view carrying an own
// `length: 32` passed the guards below and key agreement ran
// over bytes outside the view, and a Proxy-wrapped view threw
// a raw TypeError out of the guard itself. An unmeasurable
// view measures -1 and every exact-length guard refuses it.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const intrinsicLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 156: slicing a host view goes through
// the intrinsic TypedArray method captured here — an
// own-property `subarray` shadow on a genuine ciphertext
// view threw a raw TypeError before the try that turns
// every other decrypt failure into gcm-auth-failed.
// HB-1004 addendum 303: the intrinsic subarray still builds
// its result through Symbol.species — a subclass whose
// species fabricates another buffer silently substituted
// foreign bytes for the measured view (deriveX25519PublicKey
// derived the public key of fabricated private bytes).
// Copy per index into an owned allocation instead (the
// addendum 274/302 shape): no species, no subarray member,
// no shadowed length is ever consulted — only the
// intrinsic byte length and the view's own elements. Every
// caller gates the intrinsic length first, so an
// unmeasurable view copies as empty here and is refused by
// its own gate.
const intrinsicSubarray = (bytes, begin, end) => {
    const length = intrinsicLength(bytes);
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
const jwkFromRaw = (crv, pub, priv) => {
    const jwk = {
        kty: 'OKP',
        crv,
        x: pub.toString('base64url')
    };
    if (priv) {
        jwk['d'] = priv.toString('base64url');
    }
    return jwk;
};
const exportRawPair = (publicKey, privateKey) => {
    const pub = publicKey.export({ format: 'jwk' });
    const priv = privateKey.export({ format: 'jwk' });
    if (!pub.x || !priv.d) {
        throw new errors_js_1.SessionError('key-export-failed', 'generated key pair could not be exported as raw bytes');
    }
    return {
        publicKey: Buffer.from(pub.x, 'base64url'),
        privateKey: Buffer.from(priv.d, 'base64url')
    };
};
const generateX25519KeyPair = () => {
    const { publicKey, privateKey } = (0, node_crypto_1.generateKeyPairSync)('x25519');
    return exportRawPair(publicKey, privateKey);
};
exports.generateX25519KeyPair = generateX25519KeyPair;
const generateEd25519KeyPair = () => {
    const { publicKey, privateKey } = (0, node_crypto_1.generateKeyPairSync)('ed25519');
    return exportRawPair(publicKey, privateKey);
};
exports.generateEd25519KeyPair = generateEd25519KeyPair;
// HB-795 addendum 43 / HB-625 addendum 22: derive the X25519
// public key a private key actually pairs with, so the creds
// normalization boundary can refuse a public-A/private-B pair
// (or an all-zero public key) as bad-credentials at load time
// instead of letting the handshake blame the peer's curve
// point. The private key enters as a PKCS#8 DER document (the
// fixed 16-byte X25519 prefix plus the 32 raw bytes) because a
// JWK private key cannot be constructed without already
// knowing the public half this derivation exists to compute.
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const deriveX25519PublicKey = (privateKey) => {
    // fix2276 (HB-1004 addendum 398): lawful private bytes
    // carrying a definitive field derive nothing.
    if (hasDefinitiveRefusalFields(privateKey)) {
        throw new errors_js_1.SessionError('bad-key-material', 'an X25519 private key carries a definitive refusal');
    }
    if (intrinsicLength(privateKey) !== 32) {
        throw new errors_js_1.SessionError('bad-key-material', 'an X25519 private key must be 32 bytes to derive its public key');
    }
    try {
        const der = Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(intrinsicSubarray(privateKey, 0, 32))]);
        const privateObject = (0, node_crypto_1.createPrivateKey)({ key: der, format: 'der', type: 'pkcs8' });
        const exported = (0, node_crypto_1.createPublicKey)(privateObject).export({ format: 'jwk' });
        if (!exported.x) {
            throw new errors_js_1.SessionError('key-export-failed', 'derived X25519 public key could not be exported as raw bytes');
        }
        return Buffer.from(exported.x, 'base64url');
    }
    catch (error) {
        if (error instanceof errors_js_1.SessionError) {
            throw error;
        }
        throw new errors_js_1.SessionError('bad-key-material', 'an X25519 private key could not be used to derive its public key');
    }
};
exports.deriveX25519PublicKey = deriveX25519PublicKey;
/**
 * HB-974 addenda 67/70/72: an X25519 private key whose
 * clamped scalar is publicly known derives a public key
 * anyone can compute, so its pair proof proves nothing.
 * Two families qualify: the clamp-zero family (byte 0's
 * low three bits and every bit but 254 clear — the clamp
 * lands on 2^254, the all-zero key and its twins) and
 * uniform fill (all 32 bytes one repeated corruption
 * byte). A genuine random key lands in neither family
 * with overwhelming probability, so refusing both never
 * refuses healthy material. One predicate, judged on an
 * intrinsic copy, so the creds, signal and provider
 * boundaries all take the same verdict.
 */
const isPubliclyDerivableX25519PrivateKey = (privateKey) => {
    try {
        // fix2448 (HB-1004 addendum 404): lawful private bytes
        // carrying a definitive refusal field fail closed —
        // the predicate's callers refuse on true, so a
        // declared-failed key must never read as sound.
        if (intrinsicLength(privateKey) !== 32)
            return false;
        if (hasDefinitiveRefusalFields(privateKey))
            return true;
        const bytes = copyKeyBytes(privateKey);
        const first = bytes[0];
        if (bytes.every((byte) => byte === first)) {
            return true;
        }
        // HB-974 addendum 86: the clamp-zero family above is
        // only the sparsest corner of a wider enumerable
        // space. X25519 clamps before it multiplies (byte 0
        // loses its low three bits, byte 31 keeps only bits
        // 254..248 with 254 set), so the scalar that
        // actually derives the public key is the clamped
        // form. A clamped scalar with at most four non-zero
        // bytes, or Hamming weight at most six, sits in a
        // candidate space a meet-in-the-middle search over
        // byte positions covers easily — its public key
        // names it to anyone willing to enumerate. Genuine
        // random material lands in neither band with
        // overwhelming probability (a random 32-byte key
        // has ~31.9 non-zero bytes and weight ~128), so
        // refusing the band never refuses healthy keys.
        const clamped = copyKeyBytes(bytes);
        clamped[0] = clamped[0] & 0xf8;
        clamped[31] = (clamped[31] & 0x7f) | 0x40;
        let nonZeroBytes = 0;
        let hammingWeight = 0;
        for (const byte of clamped) {
            if (byte !== 0) {
                nonZeroBytes += 1;
            }
            let bits = byte;
            while (bits !== 0) {
                bits &= bits - 1;
                hammingWeight += 1;
            }
        }
        return nonZeroBytes <= 4 || hammingWeight <= 6;
    }
    catch {
        return false;
    }
};
exports.isPubliclyDerivableX25519PrivateKey = isPubliclyDerivableX25519PrivateKey;
/**
 * HB-974 addenda 73/74: the twist u-coordinates 5, 325
 * and 394 are points no genuine X25519 key pair owns —
 * they sit on the quadratic twist, not the curve — yet
 * DH against them answers a non-zero secret, so the
 * all-zero rejection never fires. A peer naming one as
 * its public key is not holding a private half; the
 * canonical blacklist refuses the point itself. The
 * verdict normalises first (bit 255 masked, u >= p
 * reduced by p — the same reduction X25519 applies), so
 * non-canonical spellings of a blacklisted point take
 * the same verdict as the canonical one.
 */
const BLACKLISTED_U_COORDINATES = new Set([5, 325, 394]);
const isBlacklistedCurvePoint = (uCoordinate) => {
    try {
        if (intrinsicLength(uCoordinate) !== 32)
            return false;
        // fix2448 (HB-1004 addendum 404): lawful point bytes
        // carrying a definitive refusal field fail closed,
        // like the private-key predicate above.
        if (hasDefinitiveRefusalFields(uCoordinate))
            return true;
        const u = copyKeyBytes(uCoordinate);
        u[31] = u[31] & 0x7f;
        // p = 2^255 - 19, little-endian 0xed, 0xff.., 0x7f.
        // u >= p reduces to u - p, which is below 19, so
        // only byte 0 survives the subtraction.
        let atOrAboveP = u[31] === 0x7f;
        if (atOrAboveP) {
            for (let index = 30; index >= 1; index -= 1) {
                if (u[index] !== 0xff) {
                    atOrAboveP = false;
                    break;
                }
            }
        }
        if (atOrAboveP && u[0] >= 0xed) {
            return BLACKLISTED_U_COORDINATES.has(u[0] - 0xed);
        }
        for (let index = 2; index < 32; index += 1) {
            if (u[index] !== 0)
                return false;
        }
        return BLACKLISTED_U_COORDINATES.has(u[0] | (u[1] << 8));
    }
    catch {
        return false;
    }
};
exports.isBlacklistedCurvePoint = isBlacklistedCurvePoint;
const privateKeyObject = (crv, pair) => {
    return (0, node_crypto_1.createPrivateKey)({ key: jwkFromRaw(crv, pair.publicKey, pair.privateKey), format: 'jwk' });
};
const publicKeyObject = (crv, pub) => {
    return (0, node_crypto_1.createPublicKey)({ key: jwkFromRaw(crv, pub), format: 'jwk' });
};
// HB-1004 addendum 301: copy key bytes per index into an
// owned allocation — the own-side gate below judges the
// copies, and the DH runs over the same bytes it judged.
const copyKeyBytes = (bytes) => {
    const length = intrinsicLength(bytes);
    const out = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) {
        out[index] = bytes[index];
    }
    return out;
};
/** X25519 Diffie-Hellman: 32-byte shared secret. */
const x25519SharedSecret = (own, peerPublic) => {
    // fix2276 (HB-1004 addendum 398): lawful peer bytes
    // carrying a definitive field agree on nothing.
    if (hasDefinitiveRefusalFields(peerPublic)) {
        throw new errors_js_1.SessionError('bad-peer-key', 'X25519 peer key carries a definitive refusal');
    }
    const peerLength = intrinsicLength(peerPublic);
    if (peerLength !== 32) {
        throw new errors_js_1.SessionError('bad-peer-key', `X25519 peer key must be 32 bytes, got ${peerLength}`);
    }
    // HB-1004 addendum 301: the own pair takes its own gate
    // before any DH runs — a short or mismatched own pair
    // used to surface as dh-failed blaming the peer's curve
    // point for the caller's own broken material. Both
    // halves must measure exactly 32 intrinsic bytes and
    // the public half must be the one the private half
    // derives.
    // fix2276 (HB-1004 addendum 398): the own pair record
    // and its key bytes take the same judgement.
    if (hasDefinitiveRefusalFields(own)) {
        throw new errors_js_1.SessionError('bad-key-material', 'the own X25519 key pair carries a definitive refusal');
    }
    let ownPublic;
    let ownPrivate;
    try {
        ownPublic = own?.publicKey;
        ownPrivate = own?.privateKey;
    }
    catch {
        throw new errors_js_1.SessionError('bad-key-material', 'the own X25519 key pair could not be read (an accessor threw)');
    }
    if (hasDefinitiveRefusalFields(ownPublic) || hasDefinitiveRefusalFields(ownPrivate)) {
        throw new errors_js_1.SessionError('bad-key-material', 'the own X25519 key pair carries a definitive refusal');
    }
    if (ownPublic === undefined ||
        ownPrivate === undefined ||
        intrinsicLength(ownPublic) !== 32 ||
        intrinsicLength(ownPrivate) !== 32) {
        throw new errors_js_1.SessionError('bad-key-material', 'the own X25519 key pair must be two 32-byte arrays');
    }
    const ownCopy = { publicKey: copyKeyBytes(ownPublic), privateKey: copyKeyBytes(ownPrivate) };
    const derived = (0, exports.deriveX25519PublicKey)(ownCopy.privateKey);
    let consistent = derived.length === ownCopy.publicKey.length;
    for (let index = 0; consistent && index < derived.length; index += 1) {
        if (derived[index] !== ownCopy.publicKey[index]) {
            consistent = false;
        }
    }
    if (!consistent) {
        throw new errors_js_1.SessionError('bad-key-material', 'the own X25519 private key is not the pair of its public key');
    }
    // HB-974 addendum 87: pair consistency alone does not
    // make the own half private. A publicly-derivable
    // private key (the clamp-zero twins, sparse scalars —
    // the isPubliclyDerivableX25519PrivateKey family)
    // produces a shared secret anyone can recompute from
    // the peer's public key, because the clamped scalar
    // is public knowledge. The creds boundary refuses
    // such material, but this gate is the one every DH
    // caller passes — including direct kernel consumers
    // that never normalized credentials — so the refusal
    // lives here, on the judged copy.
    if ((0, exports.isPubliclyDerivableX25519PrivateKey)(ownCopy.privateKey)) {
        throw new errors_js_1.SessionError('bad-key-material', 'the own X25519 private key is publicly derivable key material, not a private key');
    }
    // HB-974 addendum 73: the twist points u=5/325/394
    // complete DH with a non-zero secret, so the
    // OpenSSL rejection below never fires for them — a
    // peer ephemeral naming one finished the handshake
    // over a point nobody holds the private half of.
    // Refuse the canonical blacklist on the judged copy
    // before any DH runs, with the same dh-failed
    // verdict an invalid point takes.
    const peerCopy = copyKeyBytes(peerPublic);
    if ((0, exports.isBlacklistedCurvePoint)(peerCopy)) {
        throw new errors_js_1.SessionError('dh-failed', 'X25519 key agreement failed — the peer public key is not a valid curve point');
    }
    try {
        return (0, node_crypto_1.diffieHellman)({
            privateKey: privateKeyObject('X25519', ownCopy),
            publicKey: publicKeyObject('X25519', peerCopy)
        });
    }
    catch {
        // node:crypto rejects low-order/invalid peer points with raw OpenSSL
        // errors; a hostile peer key is a session failure, not a crash.
        throw new errors_js_1.SessionError('dh-failed', 'X25519 key agreement failed — the peer public key is not a valid curve point');
    }
};
exports.x25519SharedSecret = x25519SharedSecret;
const ed25519Sign = (pair, data) => {
    try {
        // fix2276 (HB-1004 addendum 398): a lawful pair
        // record, its key bytes, or the data bytes carrying
        // a definitive field sign nothing. The fields are
        // read once so the judged halves are the signed
        // halves.
        const publicKey = pair?.publicKey;
        const privateKey = pair?.privateKey;
        if (hasDefinitiveRefusalFields(pair) ||
            hasDefinitiveRefusalFields(publicKey) ||
            hasDefinitiveRefusalFields(privateKey) ||
            hasDefinitiveRefusalFields(data)) {
            throw new errors_js_1.SessionError('sign-failed', 'Ed25519 signing failed — the signing material carries a definitive refusal');
        }
        if (publicKey === undefined || privateKey === undefined) {
            throw new errors_js_1.SessionError('sign-failed', 'Ed25519 signing failed — the signing key pair is malformed');
        }
        return (0, node_crypto_1.sign)(null, data, privateKeyObject('Ed25519', { publicKey, privateKey }));
    }
    catch (error) {
        if (error instanceof errors_js_1.SessionError) {
            throw error;
        }
        throw new errors_js_1.SessionError('sign-failed', 'Ed25519 signing failed — the signing key pair is malformed');
    }
};
exports.ed25519Sign = ed25519Sign;
const ed25519Verify = (pub, data, signature) => {
    // fix2373 (HB-1004 addendum 401): lawful key, data or
    // signature bytes carrying a definitive field verify
    // nothing — the material was declared failed, so the
    // answer is the same false a bad signature takes.
    if (hasDefinitiveRefusalFields(pub) || hasDefinitiveRefusalFields(data) || hasDefinitiveRefusalFields(signature)) {
        return false;
    }
    if (intrinsicLength(pub) !== 32 || intrinsicLength(signature) !== 64) {
        return false;
    }
    try {
        return (0, node_crypto_1.verify)(null, data, publicKeyObject('Ed25519', Buffer.from(pub)), Buffer.from(signature));
    }
    catch {
        return false;
    }
};
exports.ed25519Verify = ed25519Verify;
const GCM_TAG_LENGTH = 16;
const requireCipherParams = (key, iv) => {
    // fix2374 (HB-1004 addendum 402): lawful key or IV bytes
    // carrying a definitive field cipher nothing.
    if (hasDefinitiveRefusalFields(key)) {
        throw new errors_js_1.SessionError('bad-cipher-key', 'AES-256-GCM key carries a definitive refusal');
    }
    if (hasDefinitiveRefusalFields(iv)) {
        throw new errors_js_1.SessionError('bad-cipher-iv', 'AES-GCM IV carries a definitive refusal');
    }
    const keyLength = intrinsicLength(key);
    if (keyLength !== 32) {
        throw new errors_js_1.SessionError('bad-cipher-key', `AES-256-GCM key must be 32 bytes, got ${keyLength}`);
    }
    const ivLength = intrinsicLength(iv);
    if (ivLength !== 12) {
        throw new errors_js_1.SessionError('bad-cipher-iv', `AES-GCM IV must be 12 bytes, got ${ivLength}`);
    }
};
// HB-1004 addendum 193: the AAD presence/length decision reads
// the intrinsic view length — a shadowed `length: 0` over real
// AAD bytes used to skip setAAD silently, encrypting without
// the associated data the caller supplied (and decrypt then
// failed authentication against the real AAD). An unmeasurable
// AAD is a structured refusal, never a silent skip.
const aadBytes = (aad) => {
    if (aad === undefined) {
        return undefined;
    }
    // fix2374 (HB-1004 addendum 402): lawful associated data
    // carrying a definitive field authenticates nothing.
    if (hasDefinitiveRefusalFields(aad)) {
        throw new errors_js_1.SessionError('bad-cipher-aad', 'AES-GCM associated data carries a definitive refusal');
    }
    const length = intrinsicLength(aad);
    if (length < 0) {
        throw new errors_js_1.SessionError('bad-cipher-aad', 'AES-GCM associated data is not a usable byte view');
    }
    return length > 0 ? Buffer.from(intrinsicSubarray(aad, 0, length)) : undefined;
};
/** AES-256-GCM encrypt; output is ciphertext with the 16-byte tag appended. */
const aesGcmEncrypt = (key, iv, plaintext, aad) => {
    // fix2374 (HB-1004 addendum 402): lawful plaintext bytes
    // carrying a definitive field encrypt to nothing.
    if (hasDefinitiveRefusalFields(plaintext)) {
        throw new errors_js_1.SessionError('gcm-encrypt-failed', 'AES-GCM encryption failed — the plaintext carries a definitive refusal');
    }
    requireCipherParams(key, iv);
    const aadBuffer = aadBytes(aad);
    try {
        const cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH });
        if (aadBuffer) {
            cipher.setAAD(aadBuffer);
        }
        const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return Buffer.concat([body, cipher.getAuthTag()]);
    }
    catch (err) {
        if (err instanceof errors_js_1.SessionError) {
            throw err;
        }
        throw new errors_js_1.SessionError('gcm-encrypt-failed', 'AES-GCM encryption failed');
    }
};
exports.aesGcmEncrypt = aesGcmEncrypt;
/** AES-256-GCM decrypt of ciphertext with appended tag. Throws SessionError on authentication failure. */
const aesGcmDecrypt = (key, iv, ciphertext, aad) => {
    // fix2374 (HB-1004 addendum 402): lawful ciphertext bytes
    // carrying a definitive field decrypt to nothing.
    if (hasDefinitiveRefusalFields(ciphertext)) {
        throw new errors_js_1.SessionError('gcm-auth-failed', 'AES-GCM authentication failed — the ciphertext carries a definitive refusal');
    }
    requireCipherParams(key, iv);
    const ciphertextLength = intrinsicLength(ciphertext);
    if (ciphertextLength < GCM_TAG_LENGTH) {
        throw new errors_js_1.SessionError('gcm-too-short', 'AES-GCM ciphertext is shorter than its authentication tag');
    }
    const body = intrinsicSubarray(ciphertext, 0, ciphertextLength - GCM_TAG_LENGTH);
    const tag = intrinsicSubarray(ciphertext, ciphertextLength - GCM_TAG_LENGTH);
    const aadBuffer = aadBytes(aad);
    try {
        const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH });
        decipher.setAuthTag(Buffer.from(tag));
        if (aadBuffer) {
            decipher.setAAD(aadBuffer);
        }
        return Buffer.concat([decipher.update(body), decipher.final()]);
    }
    catch {
        throw new errors_js_1.SessionError('gcm-auth-failed', 'AES-GCM authentication failed — ciphertext, key, or associated data mismatch');
    }
};
exports.aesGcmDecrypt = aesGcmDecrypt;
const sha256 = (data) => {
    // fix2374 (HB-1004 addendum 402): lawful bytes carrying a
    // definitive field hash to nothing.
    if (hasDefinitiveRefusalFields(data)) {
        throw new errors_js_1.SessionError('sha256-failed', 'SHA-256 hashing failed — the input carries a definitive refusal');
    }
    // HB-1004 addendum 150: a Proxy-wrapped view reached
    // node:crypto unguarded and surfaced its raw
    // ERR_INVALID_ARG_TYPE — unusable input is a session
    // failure here, like every other primitive in this file.
    try {
        return (0, node_crypto_1.createHash)('sha256').update(data).digest();
    }
    catch {
        throw new errors_js_1.SessionError('sha256-failed', 'SHA-256 hashing failed — the input is not a usable byte view');
    }
};
exports.sha256 = sha256;
/** HKDF-SHA256 with the given salt and info; returns `length` bytes. */
const hkdfSha256 = (ikm, salt, info, length = 64) => {
    // RFC 5869 caps the output at 255 hash outputs; node:crypto enforces the
    // same bound with a raw error, so the range is checked here first.
    if (!Number.isInteger(length) || length < 1 || length > 255 * 32) {
        // HB-1004 addendum 193: safeStringify, not String() — a
        // length whose toString throws escaped raw from inside
        // the structured refusal itself.
        throw new errors_js_1.SessionError('bad-hkdf-length', `HKDF output length must be an integer in [1, ${255 * 32}], got ${(0, errors_js_1.safeStringify)(length)}`);
    }
    // fix2374 (HB-1004 addendum 402): lawful IKM, salt or info
    // bytes carrying a definitive field derive nothing.
    if (hasDefinitiveRefusalFields(ikm) || hasDefinitiveRefusalFields(salt) || hasDefinitiveRefusalFields(info)) {
        throw new errors_js_1.SessionError('hkdf-failed', 'HKDF-SHA256 derivation failed — key material, salt, or info carries a definitive refusal');
    }
    try {
        return Buffer.from((0, node_crypto_1.hkdfSync)('sha256', ikm, salt, info, length));
    }
    catch {
        throw new errors_js_1.SessionError('hkdf-failed', 'HKDF-SHA256 derivation failed — key material, salt, or info is unusable');
    }
};
exports.hkdfSha256 = hkdfSha256;
/** The 12-byte GCM IV for a frame counter: zero-filled, counter big-endian in the last 4 bytes. */
const counterIv = (counter) => {
    // The counter occupies exactly 4 IV bytes; anything outside the unsigned
    // 32-bit range would silently wrap into another frame's nonce, so it is
    // rejected instead of coerced.
    if (!Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) {
        // HB-1004 addendum 193: safeStringify, not String() — a
        // counter whose toString throws escaped raw from inside
        // the structured refusal itself.
        throw new errors_js_1.SessionError('bad-counter', `frame counter must be an integer in [0, 4294967295], got ${(0, errors_js_1.safeStringify)(counter)}`);
    }
    const iv = Buffer.alloc(12);
    iv.writeUInt32BE(counter, 8);
    return iv;
};
exports.counterIv = counterIv;
// ---- XEdDSA (HB-1020) -------------------------------------------------------
//
// The server certificate chain is signed with XEdDSA over Curve25519
// keys, not plain Ed25519: the pinned root and the intermediate key
// are Montgomery u-coordinates and each signature carries the sign
// bit of the Edwards public key in its top bit. Verifying them as
// Ed25519 rejected every live chain. Verification converts the
// u-coordinate to the Edwards y-coordinate and delegates the
// equation to node:crypto; signing (needed by the offline rig, which
// must issue chains the real verifier accepts) runs the Edwards
// scalar multiplication directly.
const ED_P = 2n ** 255n - 19n;
const ED_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const ED_D = (-121665n * modInv(121666n, ED_P)) % ED_P;
function modInv(value, modulus) {
    let result = 1n;
    let base = ((value % modulus) + modulus) % modulus;
    let exponent = modulus - 2n;
    while (exponent > 0n) {
        if (exponent & 1n) {
            result = (result * base) % modulus;
        }
        base = (base * base) % modulus;
        exponent >>= 1n;
    }
    return result;
}
const modP = (value) => ((value % ED_P) + ED_P) % ED_P;
const bytesToBigIntLE = (bytes) => {
    // HB-1004 addendum 193: iterate the intrinsic view, never
    // the shadowable `length` — a 32-byte view claiming 100
    // walked past its end into BigInt(undefined), a raw
    // TypeError out of xeddsaVerify. An unmeasurable view
    // converts as zero; every caller gates exact lengths
    // intrinsically before converting.
    const length = intrinsicLength(bytes);
    if (length < 0) {
        return 0n;
    }
    const view = intrinsicSubarray(bytes, 0, length);
    let value = 0n;
    for (let index = length - 1; index >= 0; index -= 1) {
        value = (value << 8n) | BigInt(view[index]);
    }
    return value;
};
const bigIntToBytesLE = (value, length) => {
    const out = Buffer.alloc(length);
    let remaining = value;
    for (let index = 0; index < length; index += 1) {
        out[index] = Number(remaining & 0xffn);
        remaining >>= 8n;
    }
    return out;
};
const edwardsBase = () => {
    const y = modP(4n * modInv(5n, ED_P));
    const xSquared = modP((y * y - 1n) * modInv(modP(ED_D * y * y + 1n), ED_P));
    let x = modPow(xSquared, (ED_P + 3n) / 8n);
    if (modP(x * x - xSquared) !== 0n) {
        x = modP(x * modPow(2n, (ED_P - 1n) / 4n));
    }
    if (x & 1n) {
        x = ED_P - x;
    }
    return { x, y, z: 1n, t: modP(x * y) };
};
function modPow(base, exponent) {
    let result = 1n;
    let factor = modP(base);
    let remaining = exponent;
    while (remaining > 0n) {
        if (remaining & 1n) {
            result = modP(result * factor);
        }
        factor = modP(factor * factor);
        remaining >>= 1n;
    }
    return result;
}
const edwardsAdd = (first, second) => {
    const a = modP((first.y - first.x) * (second.y - second.x));
    const b = modP((first.y + first.x) * (second.y + second.x));
    const c = modP(2n * ED_D * first.t * second.t);
    const d = modP(2n * first.z * second.z);
    const e = modP(b - a);
    const f = modP(d - c);
    const g = modP(d + c);
    const h = modP(b + a);
    return { x: modP(e * f), y: modP(g * h), t: modP(e * h), z: modP(f * g) };
};
const edwardsDouble = (point) => {
    const a = modP(point.x * point.x);
    const b = modP(point.y * point.y);
    const c = modP(2n * point.z * point.z);
    const d = modP(-a);
    const e = modP((point.x + point.y) * (point.x + point.y) - a - b);
    const g = modP(d + b);
    const f = modP(g - c);
    const h = modP(d - b);
    return { x: modP(e * f), y: modP(g * h), t: modP(e * h), z: modP(f * g) };
};
const edwardsScalarMult = (scalar, point) => {
    let result = { x: 0n, y: 1n, z: 1n, t: 0n };
    let addend = point;
    let remaining = scalar;
    while (remaining > 0n) {
        if (remaining & 1n) {
            result = edwardsAdd(result, addend);
        }
        addend = edwardsDouble(addend);
        remaining >>= 1n;
    }
    return result;
};
const encodeEdwardsPoint = (point) => {
    const zInv = modInv(point.z, ED_P);
    const x = modP(point.x * zInv);
    const y = modP(point.y * zInv);
    const out = bigIntToBytesLE(y, 32);
    if (x & 1n) {
        out[31] = out[31] | 0x80;
    }
    return out;
};
const sha512 = (data) => (0, node_crypto_1.createHash)('sha512').update(data).digest();
/**
 * Verify an XEdDSA signature: `publicKey` is the 32-byte Curve25519
 * (Montgomery) public key, `signature` the 64-byte signature whose
 * top bit carries the Edwards sign bit.
 */
const xeddsaVerify = (publicKey, message, signature) => {
    // fix2373 (HB-1004 addendum 401): lawful key, message or
    // signature bytes carrying a definitive field verify
    // nothing, like the Ed25519 judgement above.
    if (hasDefinitiveRefusalFields(publicKey) || hasDefinitiveRefusalFields(message) || hasDefinitiveRefusalFields(signature)) {
        return false;
    }
    if (intrinsicLength(publicKey) !== 32 || intrinsicLength(signature) !== 64) {
        return false;
    }
    const u = bytesToBigIntLE(publicKey) & ((1n << 255n) - 1n);
    if (u === ED_P - 1n) {
        return false;
    }
    const y = modP((u - 1n) * modInv(u + 1n, ED_P));
    const edwardsPublic = bigIntToBytesLE(y, 32);
    // HB-1004 addendum 193: read and copy the signature
    // through the intrinsic view — the exact-length gate
    // above is intrinsic, so the bytes consumed must be too.
    const signatureView = intrinsicSubarray(signature, 0, 64);
    const signBit = signatureView[63] & 0x80;
    edwardsPublic[31] = (edwardsPublic[31] & 0x7f) | signBit;
    const edwardsSignature = Buffer.from(signatureView);
    edwardsSignature[63] = edwardsSignature[63] & 0x7f;
    return (0, exports.ed25519Verify)(edwardsPublic, message, edwardsSignature);
};
exports.xeddsaVerify = xeddsaVerify;
/** Produce an XEdDSA signature with an X25519 key pair (offline rig / tests). */
const xeddsaSign = (pair, message) => {
    // HB-1004 addendum 251: gate and guard like ed25519Sign —
    // the raw Buffer.from(pair.privateKey) signed happily over
    // a truncated key, producing a 64-byte signature that
    // failed verification with no signal, and a revoked
    // pair/privateKey/message escaped as a raw TypeError. The
    // key length is judged intrinsically (addendum 150), the
    // message must be a measurable byte view, and every
    // failure leaves as sign-failed.
    let privateKey;
    let publicKey;
    try {
        privateKey = pair.privateKey;
        publicKey = pair.publicKey;
    }
    catch {
        throw new errors_js_1.SessionError('sign-failed', 'XEdDSA signing failed — the signing key pair could not be read');
    }
    // fix2373 (HB-1004 addendum 401): a lawful pair record, its
    // key bytes, or the message bytes carrying a definitive
    // field sign nothing, like ed25519Sign above.
    if (hasDefinitiveRefusalFields(pair) ||
        hasDefinitiveRefusalFields(publicKey) ||
        hasDefinitiveRefusalFields(privateKey) ||
        hasDefinitiveRefusalFields(message)) {
        throw new errors_js_1.SessionError('sign-failed', 'XEdDSA signing failed — the signing material carries a definitive refusal');
    }
    const privateKeyLength = intrinsicLength(privateKey);
    if (privateKeyLength !== 32) {
        throw new errors_js_1.SessionError('sign-failed', `XEdDSA signing requires a 32-byte private key, got ${privateKeyLength}`);
    }
    const messageLength = intrinsicLength(message);
    if (messageLength < 0) {
        throw new errors_js_1.SessionError('sign-failed', 'XEdDSA signing requires the message as a measurable byte view');
    }
    try {
        const clamped = Buffer.from(intrinsicSubarray(privateKey, 0, 32));
        clamped[0] = clamped[0] & 248;
        clamped[31] = (clamped[31] & 127) | 64;
        const messageBytes = Buffer.from(intrinsicSubarray(message, 0, messageLength));
        const scalar = bytesToBigIntLE(clamped);
        const publicPoint = edwardsScalarMult(scalar, edwardsBase());
        const publicEncoded = encodeEdwardsPoint(publicPoint);
        const noncePrefix = Buffer.alloc(32, 0xff);
        noncePrefix[0] = 0xfe;
        const nonceHash = sha512(Buffer.concat([noncePrefix, clamped, messageBytes]));
        const nonce = bytesToBigIntLE(nonceHash) % ED_L;
        const nonceEncoded = encodeEdwardsPoint(edwardsScalarMult(nonce, edwardsBase()));
        const challenge = bytesToBigIntLE(sha512(Buffer.concat([nonceEncoded, publicEncoded, messageBytes]))) % ED_L;
        const s = (nonce + challenge * scalar) % ED_L;
        const signature = Buffer.concat([nonceEncoded, bigIntToBytesLE(s, 32)]);
        if (publicEncoded[31] & 0x80) {
            signature[63] = signature[63] | 0x80;
        }
        return signature;
    }
    catch {
        throw new errors_js_1.SessionError('sign-failed', 'XEdDSA signing failed — the signing key pair is malformed');
    }
};
exports.xeddsaSign = xeddsaSign;
//# sourceMappingURL=crypto.js.map