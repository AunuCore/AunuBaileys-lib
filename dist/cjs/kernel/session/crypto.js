"use strict";
// Cryptographic primitives over node:crypto — no third-party crypto code.
//
// X25519 provides key agreement for the Noise handshake, Ed25519 provides
// the certificate signatures, AES-256-GCM the handshake/transport cipher,
// SHA-256 the handshake hash, HKDF-SHA256 the key schedule. Raw key
// material is exchanged as 32-byte buffers throughout the kernel.
Object.defineProperty(exports, "__esModule", { value: true });
exports.counterIv = exports.hkdfSha256 = exports.sha256 = exports.aesGcmDecrypt = exports.aesGcmEncrypt = exports.ed25519Verify = exports.ed25519Sign = exports.x25519SharedSecret = exports.generateEd25519KeyPair = exports.generateX25519KeyPair = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../errors.js");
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
const privateKeyObject = (crv, pair) => {
    return (0, node_crypto_1.createPrivateKey)({ key: jwkFromRaw(crv, pair.publicKey, pair.privateKey), format: 'jwk' });
};
const publicKeyObject = (crv, pub) => {
    return (0, node_crypto_1.createPublicKey)({ key: jwkFromRaw(crv, pub), format: 'jwk' });
};
/** X25519 Diffie-Hellman: 32-byte shared secret. */
const x25519SharedSecret = (own, peerPublic) => {
    if (peerPublic.length !== 32) {
        throw new errors_js_1.SessionError('bad-peer-key', `X25519 peer key must be 32 bytes, got ${peerPublic.length}`);
    }
    try {
        return (0, node_crypto_1.diffieHellman)({
            privateKey: privateKeyObject('X25519', own),
            publicKey: publicKeyObject('X25519', Buffer.from(peerPublic))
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
        return (0, node_crypto_1.sign)(null, data, privateKeyObject('Ed25519', pair));
    }
    catch {
        throw new errors_js_1.SessionError('sign-failed', 'Ed25519 signing failed — the signing key pair is malformed');
    }
};
exports.ed25519Sign = ed25519Sign;
const ed25519Verify = (pub, data, signature) => {
    if (pub.length !== 32 || signature.length !== 64) {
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
    if (key.length !== 32) {
        throw new errors_js_1.SessionError('bad-cipher-key', `AES-256-GCM key must be 32 bytes, got ${key.length}`);
    }
    if (iv.length !== 12) {
        throw new errors_js_1.SessionError('bad-cipher-iv', `AES-GCM IV must be 12 bytes, got ${iv.length}`);
    }
};
/** AES-256-GCM encrypt; output is ciphertext with the 16-byte tag appended. */
const aesGcmEncrypt = (key, iv, plaintext, aad) => {
    requireCipherParams(key, iv);
    try {
        const cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH });
        if (aad && aad.length > 0) {
            cipher.setAAD(Buffer.from(aad));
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
    requireCipherParams(key, iv);
    if (ciphertext.length < GCM_TAG_LENGTH) {
        throw new errors_js_1.SessionError('gcm-too-short', 'AES-GCM ciphertext is shorter than its authentication tag');
    }
    const body = ciphertext.subarray(0, ciphertext.length - GCM_TAG_LENGTH);
    const tag = ciphertext.subarray(ciphertext.length - GCM_TAG_LENGTH);
    try {
        const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH });
        decipher.setAuthTag(Buffer.from(tag));
        if (aad && aad.length > 0) {
            decipher.setAAD(Buffer.from(aad));
        }
        return Buffer.concat([decipher.update(body), decipher.final()]);
    }
    catch {
        throw new errors_js_1.SessionError('gcm-auth-failed', 'AES-GCM authentication failed — ciphertext, key, or associated data mismatch');
    }
};
exports.aesGcmDecrypt = aesGcmDecrypt;
const sha256 = (data) => {
    return (0, node_crypto_1.createHash)('sha256').update(data).digest();
};
exports.sha256 = sha256;
/** HKDF-SHA256 with the given salt and info; returns `length` bytes. */
const hkdfSha256 = (ikm, salt, info, length = 64) => {
    // RFC 5869 caps the output at 255 hash outputs; node:crypto enforces the
    // same bound with a raw error, so the range is checked here first.
    if (!Number.isInteger(length) || length < 1 || length > 255 * 32) {
        throw new errors_js_1.SessionError('bad-hkdf-length', `HKDF output length must be an integer in [1, ${255 * 32}], got ${String(length)}`);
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
        throw new errors_js_1.SessionError('bad-counter', `frame counter must be an integer in [0, 4294967295], got ${String(counter)}`);
    }
    const iv = Buffer.alloc(12);
    iv.writeUInt32BE(counter, 8);
    return iv;
};
exports.counterIv = counterIv;
//# sourceMappingURL=crypto.js.map