import { type KeyPairBytes } from './crypto.js';
import { type CertChain, type ClientPayloadData } from './proto.js';
/** Stream header prepended to the first frame: 'WA', protocol 6, dictionary 3. Wire fact. */
export declare const STREAM_HEADER: Uint8Array;
/** Pinned certificate root the server chain must anchor to. Wire fact — see spec/protocol-strings-audit.md. */
export declare const PINNED_CERT_ROOT: {
    readonly serial: 0;
    readonly issuer: "WhatsAppLongTerm1";
    readonly publicKey: Buffer<ArrayBuffer>;
};
/** Largest frame payload accepted on the receive path. */
export declare const MAX_FRAME_SIZE: number;
/** Build the stream intro: the plain header, or the routed variant when routing info exists. */
export declare const buildStreamIntro: (routingInfo?: Uint8Array) => Uint8Array;
/** Prefix a payload with its 3-byte big-endian frame length. */
export declare const frameMessage: (payload: Uint8Array) => Uint8Array;
/**
 * Reassembles length-prefixed frames from arbitrary transport chunks.
 * A zero length header is skipped (it can never be a real frame, and
 * leaving it in place would wedge the stream); an oversize header is a
 * fatal session error.
 */
export declare class FrameReassembler {
    private pending;
    push(chunk: Uint8Array): Uint8Array[];
    get bufferedBytes(): number;
    reset(): void;
}
/** Post-handshake frame cipher: per-direction keys and counters, no AAD. */
export declare class TransportCipher {
    private readonly sendKey;
    private readonly recvKey;
    private sendCounter;
    private recvCounter;
    constructor(sendKey: Buffer, recvKey: Buffer, initialCounters?: {
        send?: number;
        receive?: number;
    });
    encrypt(plaintext: Uint8Array): Buffer;
    decrypt(ciphertext: Uint8Array): Buffer;
}
/**
 * Verify a server certificate chain against a pinned root. Returns the leaf's
 * certified key. Throws SessionError on any mismatch. `nowSeconds` is the
 * verification clock in epoch seconds (spec Bagian 7.3 check 5); it is
 * injectable for tests and defaults to the wall clock.
 */
export declare const verifyCertChain: (chain: CertChain, rootPublicKey: Uint8Array, rootSerial: number, nowSeconds?: number) => Buffer;
export interface InitiatorOptions {
    identity: KeyPairBytes;
    ephemeral?: KeyPairBytes;
    /** The stream intro bytes that precede the first frame on this connection. */
    prologue: Uint8Array;
    /** Payload sent encrypted in the client finish. */
    clientPayload: ClientPayloadData;
    /** Certificate root override — for tests against a private rig. Defaults to the pinned wire root. */
    certRootPublicKey?: Uint8Array;
    certRootSerial?: number;
    /** Verification clock (epoch seconds) for certificate expiry. Defaults to the wall clock. */
    certNowSeconds?: number;
}
/** Client side of the XX handshake. One instance per connection attempt. */
export declare class NoiseInitiator {
    private readonly options;
    private readonly core;
    private readonly ephemeral;
    private serverIdentity;
    private stage;
    constructor(options: InitiatorOptions);
    private requireStage;
    /** First handshake flight: the client hello message bytes (unframed). */
    clientHello(): Uint8Array;
    /**
     * Consume the server hello, verify its certificate chain, and produce
     * the client finish message bytes (unframed).
     */
    acceptServerHello(messageBytes: Uint8Array): Uint8Array;
    private acceptServerHelloInner;
    /** The server's static identity key, known after a successful server hello. */
    get serverIdentityKey(): Buffer | undefined;
    /** Switch to the encrypted transport. Call once, after the finish flight is sent. */
    transport(): TransportCipher;
}
export interface ResponderOptions {
    identity: KeyPairBytes;
    ephemeral?: KeyPairBytes;
    prologue: Uint8Array;
    certChain: CertChain;
}
/** Server side of the XX handshake — used by the offline test rig. */
export declare class NoiseResponder {
    private readonly options;
    private readonly core;
    private readonly ephemeral;
    private clientIdentity;
    private clientPayloadBytes;
    private stage;
    constructor(options: ResponderOptions);
    private requireStage;
    acceptClientHello(messageBytes: Uint8Array): Uint8Array;
    private acceptClientHelloInner;
    acceptClientFinish(messageBytes: Uint8Array): {
        clientIdentity: Buffer;
        clientPayload: Buffer;
    };
    private acceptClientFinishInner;
    get peerIdentityKey(): Buffer | undefined;
    transport(): TransportCipher;
}
//# sourceMappingURL=noise.d.ts.map