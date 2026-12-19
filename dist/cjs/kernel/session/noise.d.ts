import { SessionError } from '../errors.js';
import { type KeyPairBytes } from './crypto.js';
import { type CertChain, type ClientPayloadData } from './proto.js';
/**
 * Defensive copy of the stream header (HB-988): a typed array cannot
 * be frozen, so the export is a copy and every internal path reads
 * the private bytes — mutating the export cannot poison the intro
 * or the handshake prologue of any session in the process.
 */
export declare const STREAM_HEADER: Uint8Array;
/** Fresh copy of the private stream-header bytes, for internal callers (HB-988). */
export declare const copyStreamHeader: () => Uint8Array;
/**
 * The pinned root as hosts may inspect it (HB-988): the object is
 * frozen and its key bytes are a defensive copy — the verification
 * path reads the private key above, so writing through this export
 * cannot re-anchor certificate verification for the process. A host
 * that wants another root uses the explicit per-client override.
 */
export declare const PINNED_CERT_ROOT: Readonly<{
    serial: 0;
    issuer: "WhatsAppLongTerm1";
    publicKey: Buffer<ArrayBuffer>;
}>;
/** Largest frame payload accepted on the receive path. */
export declare const MAX_FRAME_SIZE: number;
/**
 * Default budget for one frame to finish reassembling once its first
 * bytes have arrived. Without a bound, a peer that sends part of a
 * frame and then only keepalive traffic leaves the partial frame
 * buffered forever and the session wedged open with no error and no
 * progress (HB-527 add.1). The deadline is anchored at the first
 * partial byte: later chunks of the same frame do not extend it, so a
 * drip-feed cannot evade expiry.
 */
export declare const DEFAULT_PARTIAL_FRAME_TIMEOUT_MS = 30000;
export interface FrameReassemblerOptions {
    /** Budget for a partial frame to complete; 0 disables the deadline. Default 30s. */
    partialFrameTimeoutMs?: number;
    /**
     * Called once when a partial frame expires, with a fatal
     * SessionError. The owner is expected to close/reset the session,
     * mirroring the fatal framing-error path. When no callback is
     * registered, the same error is thrown by the next push() instead.
     */
    onPartialFrameTimeout?: (error: SessionError) => void;
}
/** Build the stream intro: the plain header, or the routed variant when routing info exists. */
export declare const buildStreamIntro: (routingInfo?: Uint8Array) => Uint8Array;
/** Prefix a payload with its 3-byte big-endian frame length. */
export declare const frameMessage: (payload: Uint8Array) => Uint8Array;
/**
 * Reassembles length-prefixed frames from arbitrary transport chunks.
 * A zero length header is skipped (it can never be a real frame, and
 * leaving it in place would wedge the stream); an oversize header is a
 * fatal session error.
 *
 * Storage is a segment list plus one scratch accumulator, never a
 * re-copied pending buffer: the previous design merged the whole
 * pending buffer into every push, so a peer that segmented one frame
 * into many small chunks imposed quadratic copying (SCAN-T2). Here
 * every received byte is copied O(1) times — small arrivals land in
 * the scratch, large arrivals are kept as their own segment, and a
 * completed frame is copied out exactly once, into an array it owns
 * outright (a frame never retains a larger stream buffer, SCAN-T3).
 */
export declare class FrameReassembler {
    private segments;
    private headOffset;
    private scratch;
    private scratchStart;
    private scratchLength;
    private buffered;
    private readonly partialTimeoutMs;
    private readonly onPartialFrameTimeout;
    private partialTimer;
    private expiredError;
    /** HB-527 addendum 6: frames completed by the push that surfaced a parked expiry — that push throws, so its frames wait here for the next push instead of vanishing with the throw. Bounded by MAX_FRAMES_PER_PUSH like one push's output. */
    private parkedFrames;
    private disposed;
    /** HB-1023 addendum 1: consecutive zero-length headers dropped since the last complete frame. */
    private zeroHeaders;
    constructor(options?: FrameReassemblerOptions);
    push(chunk: Uint8Array): Uint8Array[];
    private pushChunk;
    get bufferedBytes(): number;
    /** Whether the partial-frame deadline timer is currently armed (lifecycle assertions in tests). */
    get partialTimeoutPending(): boolean;
    reset(): void;
    private clearBuffer;
    /**
     * Release the deadline timer this instance owns and drop any
     * buffered partial frame (HB-698 addendum 21: dispose kept up
     * to a full frame cap of bytes with no path to release them —
     * reset() after dispose throws). Idempotent; no timer may
     * outlive it.
     */
    dispose(): void;
    /**
     * Maintain the reassembly deadline after a push: no buffered bytes
     * means no deadline; bytes left over after a completed frame are a
     * NEW partial frame and start a fresh deadline; bytes of a frame
     * already under deadline keep the original one.
     */
    private updatePartialDeadline;
    private clearPartialTimer;
    /** Drop a partial frame that outlived its deadline and report it as a fatal session error. */
    private expirePartialFrame;
    /** Append one arrival, preserving byte order across the segment list and the scratch tail. */
    private absorb;
    /** Move the scratch's live bytes into the segment list (ownership transfer, no copy). */
    private sealScratch;
    /** Compact/grow the scratch so `needed` live bytes fit; live bytes are copied at most once per doubling. */
    private growScratch;
    /** Read the 3-byte length prefix across segment boundaries. Callers guarantee at least 3 buffered bytes. */
    private peekLength;
    /** Drop `count` bytes from the front of the stream. */
    private drop;
    /** Take `count` bytes from the front as one freshly-owned array. */
    private take;
}
/** Post-handshake frame cipher: per-direction keys and counters, no AAD. */
export declare class TransportCipher {
    private sendCounter;
    private recvCounter;
    private readonly sendKey;
    private readonly recvKey;
    constructor(sendKey: Buffer, recvKey: Buffer, initialCounters?: {
        send?: number;
        receive?: number;
    });
    encrypt(plaintext: Uint8Array): Buffer;
    decrypt(ciphertext: Uint8Array): Buffer;
    /** The receive counter the next in-order frame must carry. */
    recvCounterValue(): number;
    /**
     * Probe whether a frame that failed the in-order decrypt is
     * authenticated at a counter AHEAD of the receive counter
     * (HB-899 add. 2, 3.0.29 regression): a frame the client
     * dropped locally — ghost data refused by the detached-
     * transport guard — leaves the receive counter one step
     * behind the peer's send counter, so the next genuine frame
     * fails authentication although the session itself is
     * healthy. A frame that authenticates at counter+gap is
     * proven peer output at that counter; the caller buffers it
     * until the missing counters arrive instead of failure-
     * closing a live session over a local drop. A frame that
     * authenticates nowhere in the window is garbage and the
     * caller keeps the HB-813 failure close. The probe never
     * advances the counter and answers undefined for input the
     * in-order decrypt would refuse outright.
     */
    decryptAhead(ciphertext: Uint8Array, maxGap: number): {
        counter: number;
        plaintext: Buffer;
    } | undefined;
    /**
     * Consume the current receive counter without decrypting:
     * the caller already holds plaintext authenticated at this
     * counter by decryptAhead and routes it now that every
     * earlier counter has been consumed in order.
     */
    advanceRecvCounter(): void;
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
    private readonly core;
    private readonly ephemeral;
    private readonly identity;
    private readonly clientPayloadBytes;
    private readonly certRootPublicKey;
    private readonly certRootSerial;
    private readonly certNowSeconds;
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
    private readonly core;
    private readonly ephemeral;
    private readonly identity;
    private readonly certChainBytes;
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