export interface EngineKeyPair {
    pubKey: Buffer;
    privKey: Buffer;
}
/** One live session entry inside a record, as the engine returns it. */
export interface EngineSessionEntry {
    indexInfo: {
        baseKey: Buffer;
        remoteIdentityKey: Buffer;
        used?: number;
        closed?: number;
    };
}
export interface EngineSessionRecord {
    serialize(): unknown;
    haveOpenSession(): boolean;
    getSessions(): EngineSessionEntry[];
    isClosed(session: EngineSessionEntry): boolean;
}
/** Storage shape the engine classes call; every method may be async. */
export interface EngineStorage {
    loadSession(id: string): Promise<EngineSessionRecord | null | undefined>;
    storeSession(id: string, session: EngineSessionRecord): Promise<void>;
    isTrustedIdentity(identifier: string, identityKey: Uint8Array, direction?: number): Promise<boolean>;
    loadPreKey(id: number | string): Promise<{
        privKey: Buffer;
        pubKey: Buffer;
    } | undefined>;
    removePreKey(id: number): Promise<void>;
    loadSignedPreKey(id?: number): Promise<{
        privKey: Buffer;
        pubKey: Buffer;
    }>;
    getOurRegistrationId(): Promise<number>;
    getOurIdentity(): Promise<{
        privKey: Buffer;
        pubKey: Buffer;
    }>;
}
export interface EngineProtocolAddress {
    readonly id: string;
    readonly deviceId: number;
    toString(): string;
}
export interface EnginePeerBundle {
    registrationId: number;
    identityKey: Uint8Array;
    signedPreKey: {
        keyId: number;
        publicKey: Uint8Array;
        signature: Uint8Array;
    };
    preKey?: {
        keyId: number;
        publicKey: Uint8Array;
    };
}
interface EngineModuleShape {
    ProtocolAddress: new (name: string, deviceId: number) => EngineProtocolAddress;
    SessionBuilder: new (storage: EngineStorage, remoteAddress: EngineProtocolAddress) => {
        initOutgoing(bundle: EnginePeerBundle): Promise<void>;
    };
    SessionCipher: new (storage: EngineStorage, remoteAddress: EngineProtocolAddress) => {
        encrypt(data: Buffer): Promise<{
            type: number;
            body: Buffer;
        }>;
        decryptWhisperMessage(ciphertext: Buffer): Promise<Buffer>;
        decryptPreKeyWhisperMessage(ciphertext: Buffer): Promise<Buffer>;
        getRecord(): Promise<EngineSessionRecord | null | undefined>;
        storeRecord(record: EngineSessionRecord): Promise<void>;
        decryptWithSessions(data: Buffer, sessions: EngineSessionEntry[]): Promise<{
            session: EngineSessionEntry;
            plaintext: Buffer;
        }>;
        readonly storage: EngineStorage;
    };
    SessionRecord: {
        deserialize(serialized: unknown): EngineSessionRecord;
        createEntry(): object;
        prototype: object;
    };
    keyhelper: {
        generateIdentityKeyPair(): EngineKeyPair;
        generateRegistrationId(): number;
        generatePreKey(keyId: number): {
            keyId: number;
            keyPair: EngineKeyPair;
        };
        generateSignedPreKey(identityKeyPair: EngineKeyPair, signedKeyId: number): {
            keyId: number;
            keyPair: EngineKeyPair;
            signature: Buffer;
        };
    };
    curve: {
        generateKeyPair(): EngineKeyPair;
        calculateAgreement(publicKey: Uint8Array, privateKey: Uint8Array): Buffer;
        calculateSignature(privateKey: Uint8Array, message: Uint8Array): Buffer;
        verifySignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
    };
    crypto: {
        encrypt(key: Buffer, plaintext: Buffer, iv: Buffer): Buffer;
        decrypt(key: Buffer, ciphertext: Buffer, iv: Buffer): Buffer;
        deriveSecrets(input: Buffer, salt: Buffer, info: Buffer): [Buffer, Buffer, Buffer];
        calculateMAC(key: Buffer, data: Buffer): Buffer;
    };
}
export declare const engine: EngineModuleShape;
export {};
//# sourceMappingURL=engine-api.d.ts.map