export interface KeyPairBytes {
    publicKey: Buffer;
    privateKey: Buffer;
}
export declare const generateX25519KeyPair: () => KeyPairBytes;
export declare const generateEd25519KeyPair: () => KeyPairBytes;
export declare const deriveX25519PublicKey: (privateKey: Uint8Array) => Buffer;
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
export declare const isPubliclyDerivableX25519PrivateKey: (privateKey: Uint8Array) => boolean;
export declare const isBlacklistedCurvePoint: (uCoordinate: Uint8Array) => boolean;
/** X25519 Diffie-Hellman: 32-byte shared secret. */
export declare const x25519SharedSecret: (own: KeyPairBytes, peerPublic: Uint8Array) => Buffer;
export declare const ed25519Sign: (pair: KeyPairBytes, data: Uint8Array) => Buffer;
export declare const ed25519Verify: (pub: Uint8Array, data: Uint8Array, signature: Uint8Array) => boolean;
/** AES-256-GCM encrypt; output is ciphertext with the 16-byte tag appended. */
export declare const aesGcmEncrypt: (key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array) => Buffer;
/** AES-256-GCM decrypt of ciphertext with appended tag. Throws SessionError on authentication failure. */
export declare const aesGcmDecrypt: (key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, aad?: Uint8Array) => Buffer;
export declare const sha256: (data: Uint8Array) => Buffer;
/** HKDF-SHA256 with the given salt and info; returns `length` bytes. */
export declare const hkdfSha256: (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length?: number) => Buffer;
/** The 12-byte GCM IV for a frame counter: zero-filled, counter big-endian in the last 4 bytes. */
export declare const counterIv: (counter: number) => Buffer;
/**
 * Verify an XEdDSA signature: `publicKey` is the 32-byte Curve25519
 * (Montgomery) public key, `signature` the 64-byte signature whose
 * top bit carries the Edwards sign bit.
 */
export declare const xeddsaVerify: (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean;
/** Produce an XEdDSA signature with an X25519 key pair (offline rig / tests). */
export declare const xeddsaSign: (pair: KeyPairBytes, message: Uint8Array) => Buffer;
//# sourceMappingURL=crypto.d.ts.map