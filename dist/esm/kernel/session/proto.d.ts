/**
 * Largest field count readProtoFields will decode from one payload.
 * Every legitimate handshake message carries well under 10 fields; an
 * unbounded count lets a peer fill a frame with two-byte varint fields
 * and stall the event loop for seconds in BigInt parsing before the
 * certificate is ever verified. 1024 is a loose cap, far above any
 * real message, that bounds the parse cost of a hostile frame.
 */
export declare const MAX_PROTO_FIELDS = 1024;
export declare class ProtoWriter {
    private readonly parts;
    varint(value: number | bigint): this;
    private tag;
    varintField(field: number, value: number | bigint): this;
    boolField(field: number, value: boolean): this;
    bytesField(field: number, data: Uint8Array): this;
    stringField(field: number, value: string): this;
    finish(): Uint8Array;
}
export interface ProtoField {
    field: number;
    wire: 0 | 1 | 2 | 5;
    varint?: bigint;
    bytes?: Uint8Array;
    /**
     * HB-609 addendum 102: the wire byte length of this
     * field's tag varint, and of its value varint (wire
     * 0) or length varint (wire 2). The signal mirror
     * judges bodies against the engine decoder's
     * uint32 varint domain (at most 5 bytes); without
     * the lengths an overlong re-encoding is invisible
     * to it.
     */
    tagBytes?: number;
    valueBytes?: number;
}
export declare const readProtoFields: (data: Uint8Array) => ProtoField[];
export interface ServerHello {
    ephemeral: Uint8Array;
    encryptedStatic: Uint8Array;
    encryptedPayload: Uint8Array;
}
export interface ClientFinish {
    encryptedStatic: Uint8Array;
    encryptedPayload: Uint8Array;
}
export type HandshakeMessage = {
    kind: 'clientHello';
    ephemeral: Uint8Array;
} | {
    kind: 'serverHello';
    hello: ServerHello;
} | {
    kind: 'clientFinish';
    finish: ClientFinish;
};
export declare const encodeClientHello: (ephemeral: Uint8Array) => Uint8Array;
export declare const encodeServerHello: (hello: ServerHello) => Uint8Array;
export declare const encodeClientFinish: (finish: ClientFinish) => Uint8Array;
export declare const decodeHandshakeMessage: (data: Uint8Array) => HandshakeMessage;
export interface NoiseCertificate {
    /** Serialized CertificateDetails protobuf bytes. */
    details: Uint8Array;
    signature: Uint8Array;
}
export interface CertChain {
    leaf: NoiseCertificate;
    intermediate: NoiseCertificate;
}
export declare const encodeCertChain: (chain: CertChain) => Uint8Array;
export declare const decodeCertChain: (data: Uint8Array) => CertChain;
export interface CertificateDetails {
    serial: number;
    issuerSerial?: number;
    /** Ed25519 public key this certificate certifies. */
    key: Uint8Array;
    notBefore?: number;
    /** Expiry, epoch seconds. */
    notAfter: number;
}
export declare const encodeCertificateDetails: (details: CertificateDetails) => Uint8Array;
export declare const decodeCertificateDetails: (data: Uint8Array) => CertificateDetails;
export interface AppVersionData {
    primary: number;
    secondary: number;
    tertiary: number;
    quaternary?: number;
    quinary?: number;
}
export interface UserAgentData {
    platform?: number;
    appVersion?: AppVersionData;
    mcc?: string;
    mnc?: string;
    osVersion?: string;
    manufacturer?: string;
    device?: string;
    osBuildNumber?: string;
    phoneId?: string;
    releaseChannel?: number;
    localeLanguageIso6391?: string;
    localeCountryIso31661Alpha2?: string;
}
export interface WebInfoData {
    webSubPlatform?: number;
}
export interface HistorySyncConfigData {
    storageQuotaMb?: number;
    inlineInitialPayloadInE2EeMsg?: boolean;
    supportCallLogHistory?: boolean;
    supportBotUserAgentChatHistory?: boolean;
    supportCagReactionsAndPolls?: boolean;
    supportBizHostedMsg?: boolean;
    supportRecentSyncChunkMessageCountTuning?: boolean;
    supportHostedGroupMsg?: boolean;
    supportFbidBotChatHistory?: boolean;
    supportMessageAssociation?: boolean;
    supportGroupHistory?: boolean;
}
export interface DevicePropsData {
    os?: string;
    version?: AppVersionData;
    platformType?: number;
    requireFullSync?: boolean;
    historySyncConfig?: HistorySyncConfigData;
}
export interface DevicePairingRegistrationData {
    eRegid: Uint8Array;
    eKeytype: Uint8Array;
    eIdent: Uint8Array;
    eSkeyId: Uint8Array;
    eSkeyVal: Uint8Array;
    eSkeySig: Uint8Array;
    buildHash: Uint8Array;
    deviceProps: DevicePropsData;
}
export interface ClientPayloadData {
    username?: number;
    passive?: boolean;
    userAgent?: UserAgentData;
    webInfo?: WebInfoData;
    pushName?: string;
    connectType?: number;
    connectReason?: number;
    device?: number;
    devicePairingData?: DevicePairingRegistrationData;
    pull?: boolean;
    lidDbMigrated?: boolean;
}
export declare const encodeClientPayload: (payload: ClientPayloadData) => Uint8Array;
export declare const decodeClientPayload: (data: Uint8Array) => ClientPayloadData;
//# sourceMappingURL=proto.d.ts.map