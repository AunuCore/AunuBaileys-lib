"use strict";
// Noise XX session: handshake state machine and the post-handshake
// transport cipher. Written from spec/noise-session.md.
//
// Both roles are implemented over one shared core because the test rig
// needs a responder; the responder is also what a future relay/test
// server would use. The core tracks the transcript hash, the HKDF salt,
// the shared handshake cipher key, and one handshake counter — exactly
// the moving parts the XX pattern defines, nothing more.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NoiseResponder = exports.NoiseInitiator = exports.verifyCertChain = exports.TransportCipher = exports.FrameReassembler = exports.frameMessage = exports.buildStreamIntro = exports.DEFAULT_PARTIAL_FRAME_TIMEOUT_MS = exports.MAX_FRAME_SIZE = exports.PINNED_CERT_ROOT = exports.STREAM_HEADER = void 0;
const errors_js_1 = require("../errors.js");
const crypto_js_1 = require("./crypto.js");
const proto_js_1 = require("./proto.js");
/** Protocol name of the handshake suite, NUL-padded to the 32-byte hash width. Wire fact. */
const PROTOCOL_NAME = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0', 'utf8');
/** Stream header prepended to the first frame: 'WA', protocol 6, dictionary 3. Wire fact. */
exports.STREAM_HEADER = Uint8Array.of(87, 65, 6, 3);
/** Pinned certificate root the server chain must anchor to. Wire fact — see spec/protocol-strings-audit.md. */
exports.PINNED_CERT_ROOT = {
    serial: 0,
    issuer: 'WhatsAppLongTerm1',
    publicKey: Buffer.from('142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b', 'hex')
};
/** Largest frame payload accepted on the receive path. */
exports.MAX_FRAME_SIZE = 10 * 1024 * 1024;
const MAX_WIRE_LENGTH = 0xffffff;
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * Default budget for one frame to finish reassembling once its first
 * bytes have arrived. Without a bound, a peer that sends part of a
 * frame and then only keepalive traffic leaves the partial frame
 * buffered forever and the session wedged open with no error and no
 * progress (HB-527 add.1). The deadline is anchored at the first
 * partial byte: later chunks of the same frame do not extend it, so a
 * drip-feed cannot evade expiry.
 */
exports.DEFAULT_PARTIAL_FRAME_TIMEOUT_MS = 30_000;
const sanitizePartialFrameTimeoutMs = (value) => {
    if (value === undefined) {
        return exports.DEFAULT_PARTIAL_FRAME_TIMEOUT_MS;
    }
    // Host-supplied, so sanitized at this boundary: a non-finite or
    // negative value degrades to the default, an explicit 0 disables
    // the deadline, and anything positive is clamped to the timer
    // range so it cannot overflow into an immediate expiry.
    if (!Number.isFinite(value) || value < 0) {
        return exports.DEFAULT_PARTIAL_FRAME_TIMEOUT_MS;
    }
    return Math.min(Math.round(value), MAX_TIMER_MS);
};
/** Build the stream intro: the plain header, or the routed variant when routing info exists. */
const buildStreamIntro = (routingInfo) => {
    if (!routingInfo || routingInfo.length === 0) {
        return Uint8Array.from(exports.STREAM_HEADER);
    }
    // The routed intro declares the routing length in 3 bytes; a longer
    // blob would have its length silently truncated by the shifts below
    // while the full blob is still written, corrupting the stream head.
    if (routingInfo.length > MAX_WIRE_LENGTH) {
        throw new errors_js_1.SessionError('bad-routing-info', `routing info of ${routingInfo.length} bytes exceeds the 24-bit stream intro length`);
    }
    const intro = new Uint8Array(2 + 1 + 1 + 3 + routingInfo.length + exports.STREAM_HEADER.length);
    let offset = 0;
    intro[offset++] = 0x45; // 'E'
    intro[offset++] = 0x44; // 'D'
    intro[offset++] = 0;
    intro[offset++] = 1;
    intro[offset++] = (routingInfo.length >> 16) & 0xff;
    intro[offset++] = (routingInfo.length >> 8) & 0xff;
    intro[offset++] = routingInfo.length & 0xff;
    intro.set(routingInfo, offset);
    offset += routingInfo.length;
    intro.set(exports.STREAM_HEADER, offset);
    return intro;
};
exports.buildStreamIntro = buildStreamIntro;
/** Prefix a payload with its 3-byte big-endian frame length. */
const frameMessage = (payload) => {
    if (payload.length > MAX_WIRE_LENGTH) {
        throw new errors_js_1.SessionError('frame-too-large', `frame payload of ${payload.length} bytes exceeds the 24-bit wire length`);
    }
    const framed = new Uint8Array(3 + payload.length);
    framed[0] = (payload.length >> 16) & 0xff;
    framed[1] = (payload.length >> 8) & 0xff;
    framed[2] = payload.length & 0xff;
    framed.set(payload, 3);
    return framed;
};
exports.frameMessage = frameMessage;
/** Arrivals at least this large are kept as their own segment instead of being copied into the scratch buffer. */
const REASSEMBLER_DIRECT_SEGMENT_BYTES = 8192;
/** First scratch capacity; doubles as needed up to the frame cap. */
const REASSEMBLER_INITIAL_SCRATCH_BYTES = 8192;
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
class FrameReassembler {
    segments = [];
    headOffset = 0;
    scratch = new Uint8Array(0);
    scratchStart = 0;
    scratchLength = 0;
    buffered = 0;
    partialTimeoutMs;
    onPartialFrameTimeout;
    partialTimer;
    expiredError;
    disposed = false;
    constructor(options = {}) {
        if (!options || typeof options !== 'object') {
            // The `= {}` default only covers undefined; a null options
            // object from a JS host is a structured failure (S-1850).
            throw new errors_js_1.SessionError('bad-frame-options', 'FrameReassembler options must be an object');
        }
        this.partialTimeoutMs = sanitizePartialFrameTimeoutMs(options.partialFrameTimeoutMs);
        this.onPartialFrameTimeout = options.onPartialFrameTimeout;
    }
    push(chunk) {
        // An expiry that fired with no callback registered surfaces
        // here, once, as the same structured error the callback would
        // have received; the buffer was already dropped at expiry, so
        // the pushes after this one start from a clean stream.
        if (this.expiredError) {
            const error = this.expiredError;
            this.expiredError = undefined;
            throw error;
        }
        // A non-byte chunk from a JS host must fail structured: reading
        // `.length` off null throws a raw TypeError, and a string would be
        // silently treated as zero bytes and drop wire data.
        if (!(chunk instanceof Uint8Array)) {
            throw new errors_js_1.SessionError('bad-frame', 'a frame chunk must be a Uint8Array of wire bytes', {
                received: chunk === null ? 'null' : typeof chunk
            });
        }
        if (chunk.length > 0) {
            this.absorb(chunk);
            this.buffered += chunk.length;
        }
        const frames = [];
        for (;;) {
            if (this.buffered < 3) {
                break;
            }
            const size = this.peekLength();
            if (size === 0) {
                this.drop(3);
                continue;
            }
            if (size > exports.MAX_FRAME_SIZE) {
                // Fatal: drop the bad header instead of retaining it.
                // Retaining it would make every later push throw again
                // against the same bytes and let pending grow without
                // bound on a session that is already dead.
                this.reset();
                throw new errors_js_1.SessionError('frame-too-large', `incoming frame declares ${size} bytes, above the ${exports.MAX_FRAME_SIZE}-byte cap`, {
                    fatal: true
                });
            }
            if (this.buffered < size + 3) {
                break;
            }
            this.drop(3);
            frames.push(this.take(size));
        }
        this.updatePartialDeadline(frames.length > 0);
        return frames;
    }
    get bufferedBytes() {
        return this.buffered;
    }
    /** Whether the partial-frame deadline timer is currently armed (lifecycle assertions in tests). */
    get partialTimeoutPending() {
        return this.partialTimer !== undefined;
    }
    reset() {
        this.clearPartialTimer();
        this.segments = [];
        this.headOffset = 0;
        this.scratchStart = 0;
        this.scratchLength = 0;
        this.buffered = 0;
    }
    /** Release the deadline timer this instance owns. Idempotent; no timer may outlive it. */
    dispose() {
        this.disposed = true;
        this.clearPartialTimer();
    }
    /**
     * Maintain the reassembly deadline after a push: no buffered bytes
     * means no deadline; bytes left over after a completed frame are a
     * NEW partial frame and start a fresh deadline; bytes of a frame
     * already under deadline keep the original one.
     */
    updatePartialDeadline(frameCompleted) {
        if (this.buffered === 0) {
            this.clearPartialTimer();
            return;
        }
        if (frameCompleted) {
            this.clearPartialTimer();
        }
        if (this.partialTimer === undefined && !this.disposed && this.partialTimeoutMs > 0) {
            this.partialTimer = setTimeout(() => {
                this.partialTimer = undefined;
                this.expirePartialFrame();
            }, this.partialTimeoutMs);
            this.partialTimer.unref?.();
        }
    }
    clearPartialTimer() {
        if (this.partialTimer !== undefined) {
            clearTimeout(this.partialTimer);
            this.partialTimer = undefined;
        }
    }
    /** Drop a partial frame that outlived its deadline and report it as a fatal session error. */
    expirePartialFrame() {
        if (this.buffered === 0 || this.disposed) {
            return;
        }
        this.reset();
        const error = new errors_js_1.SessionError('frame-reassembly-timeout', `incoming frame was still incomplete after ${this.partialTimeoutMs}ms; the partial frame was dropped`, { fatal: true });
        if (this.onPartialFrameTimeout) {
            try {
                this.onPartialFrameTimeout(error);
            }
            catch {
                // The timeout callback must not take the process down as
                // an uncaught exception from a timer; the owner surfaces
                // the failure through its own error channel.
            }
        }
        else {
            this.expiredError = error;
        }
    }
    /** Append one arrival, preserving byte order across the segment list and the scratch tail. */
    absorb(chunk) {
        if (chunk.length >= REASSEMBLER_DIRECT_SEGMENT_BYTES) {
            // A large arrival is kept whole; pending scratch bytes came
            // first, so the scratch is sealed into the list ahead of it.
            this.sealScratch();
            this.segments.push(chunk);
            return;
        }
        if (this.scratchLength + chunk.length > this.scratch.length) {
            this.growScratch(this.scratchLength - this.scratchStart + chunk.length);
        }
        this.scratch.set(chunk, this.scratchLength);
        this.scratchLength += chunk.length;
    }
    /** Move the scratch's live bytes into the segment list (ownership transfer, no copy). */
    sealScratch() {
        if (this.scratchLength > this.scratchStart) {
            this.segments.push(this.scratch.subarray(this.scratchStart, this.scratchLength));
        }
        this.scratch = new Uint8Array(0);
        this.scratchStart = 0;
        this.scratchLength = 0;
    }
    /** Compact/grow the scratch so `needed` live bytes fit; live bytes are copied at most once per doubling. */
    growScratch(needed) {
        const live = this.scratchLength - this.scratchStart;
        let capacity = Math.max(this.scratch.length * 2, REASSEMBLER_INITIAL_SCRATCH_BYTES);
        while (capacity < needed) {
            capacity *= 2;
        }
        const next = new Uint8Array(capacity);
        next.set(this.scratch.subarray(this.scratchStart, this.scratchLength));
        this.scratch = next;
        this.scratchStart = 0;
        this.scratchLength = live;
    }
    /** Read the 3-byte length prefix across segment boundaries. Callers guarantee at least 3 buffered bytes. */
    peekLength() {
        let size = 0;
        let needed = 3;
        for (let i = 0; i < this.segments.length && needed > 0; i += 1) {
            const segment = this.segments[i];
            const start = i === 0 ? this.headOffset : 0;
            const available = Math.min(segment.length - start, needed);
            for (let j = 0; j < available; j += 1) {
                size = (size << 8) | segment[start + j];
            }
            needed -= available;
        }
        if (needed > 0) {
            const available = Math.min(this.scratchLength - this.scratchStart, needed);
            for (let j = 0; j < available; j += 1) {
                size = (size << 8) | this.scratch[this.scratchStart + j];
            }
        }
        return size;
    }
    /** Drop `count` bytes from the front of the stream. */
    drop(count) {
        this.buffered -= count;
        let remaining = count;
        while (remaining > 0 && this.segments.length > 0) {
            const head = this.segments[0];
            const available = head.length - this.headOffset;
            if (available <= remaining) {
                remaining -= available;
                this.segments.shift();
                this.headOffset = 0;
            }
            else {
                this.headOffset += remaining;
                remaining = 0;
            }
        }
        if (remaining > 0) {
            this.scratchStart += remaining;
            if (this.scratchStart === this.scratchLength) {
                this.scratchStart = 0;
                this.scratchLength = 0;
            }
        }
    }
    /** Take `count` bytes from the front as one freshly-owned array. */
    take(count) {
        const frame = new Uint8Array(count);
        let written = 0;
        while (written < count && this.segments.length > 0) {
            const head = this.segments[0];
            const available = Math.min(head.length - this.headOffset, count - written);
            frame.set(head.subarray(this.headOffset, this.headOffset + available), written);
            written += available;
            this.drop(available);
        }
        if (written < count) {
            const available = Math.min(this.scratchLength - this.scratchStart, count - written);
            frame.set(this.scratch.subarray(this.scratchStart, this.scratchStart + available), written);
            written += available;
            this.drop(available);
        }
        return frame;
    }
}
exports.FrameReassembler = FrameReassembler;
const MAX_FRAME_COUNTER = 0xffffffff;
const requireCounterStart = (value, direction) => {
    if (!Number.isInteger(value) || value < 0 || value > MAX_FRAME_COUNTER) {
        throw new errors_js_1.SessionError('bad-counter', `transport ${direction} counter must start as an integer in [0, 4294967295], got ${String(value)}`);
    }
    return value;
};
/** Post-handshake frame cipher: per-direction keys and counters, no AAD. */
class TransportCipher {
    sendKey;
    recvKey;
    sendCounter;
    recvCounter;
    constructor(sendKey, recvKey, initialCounters = {}) {
        this.sendKey = sendKey;
        this.recvKey = recvKey;
        // The `= {}` default only covers undefined: a null (or
        // otherwise non-object) counters value from a JS host would
        // dereference into a raw TypeError here (sweep fix, session).
        if (!initialCounters || typeof initialCounters !== 'object') {
            throw new errors_js_1.SessionError('bad-counter', 'transport initial counters must be an object when supplied', {
                received: initialCounters === null ? 'null' : typeof initialCounters
            });
        }
        this.sendCounter = requireCounterStart(initialCounters.send ?? 0, 'send');
        this.recvCounter = requireCounterStart(initialCounters.receive ?? 0, 'receive');
    }
    encrypt(plaintext) {
        // Spec Bagian 9: a direction counter must never wrap into nonce reuse;
        // exhaustion is a structured failure demanding a fresh session.
        if (this.sendCounter > MAX_FRAME_COUNTER) {
            throw new errors_js_1.SessionError('counter-exhausted', 'transport send counter is exhausted — negotiate a new session instead of reusing a nonce');
        }
        return (0, crypto_js_1.aesGcmEncrypt)(this.sendKey, (0, crypto_js_1.counterIv)(this.sendCounter++), plaintext);
    }
    decrypt(ciphertext) {
        if (this.recvCounter > MAX_FRAME_COUNTER) {
            throw new errors_js_1.SessionError('counter-exhausted', 'transport receive counter is exhausted — negotiate a new session instead of reusing a nonce');
        }
        return (0, crypto_js_1.aesGcmDecrypt)(this.recvKey, (0, crypto_js_1.counterIv)(this.recvCounter++), ciphertext);
    }
}
exports.TransportCipher = TransportCipher;
class NoiseCore {
    hash;
    salt;
    cipherKey;
    counter = 0;
    constructor(prologue) {
        this.hash = Buffer.from(PROTOCOL_NAME);
        this.salt = Buffer.from(PROTOCOL_NAME);
        this.cipherKey = Buffer.from(PROTOCOL_NAME);
        this.authenticate(prologue);
    }
    authenticate(data) {
        this.hash = (0, crypto_js_1.sha256)(Buffer.concat([this.hash, Buffer.from(data)]));
    }
    mixKey(dhOutput) {
        const derived = (0, crypto_js_1.hkdfSha256)(dhOutput, this.salt, new Uint8Array(0), 64);
        this.salt = derived.subarray(0, 32);
        this.cipherKey = derived.subarray(32);
        this.counter = 0;
    }
    encrypt(plaintext) {
        const ciphertext = (0, crypto_js_1.aesGcmEncrypt)(this.cipherKey, (0, crypto_js_1.counterIv)(this.counter++), plaintext, this.hash);
        this.authenticate(ciphertext);
        return ciphertext;
    }
    decrypt(ciphertext) {
        const plaintext = (0, crypto_js_1.aesGcmDecrypt)(this.cipherKey, (0, crypto_js_1.counterIv)(this.counter++), ciphertext, this.hash);
        this.authenticate(ciphertext);
        return plaintext;
    }
    /** Final key split. The initiator sends with the first half; the responder swaps. */
    finishTransport(isInitiator) {
        const derived = (0, crypto_js_1.hkdfSha256)(new Uint8Array(0), this.salt, new Uint8Array(0), 64);
        const first = derived.subarray(0, 32);
        const second = derived.subarray(32);
        return isInitiator ? new TransportCipher(first, second) : new TransportCipher(second, first);
    }
}
const requireKey32 = (value, what) => {
    if (value.length !== 32) {
        throw new errors_js_1.SessionError('malformed-handshake', `${what} must be a 32-byte key, got ${value.length} bytes`);
    }
};
/**
 * Verify a server certificate chain against a pinned root. Returns the leaf's
 * certified key. Throws SessionError on any mismatch. `nowSeconds` is the
 * verification clock in epoch seconds (spec Bagian 7.3 check 5); it is
 * injectable for tests and defaults to the wall clock.
 */
const verifyCertChain = (chain, rootPublicKey, rootSerial, nowSeconds = Math.floor(Date.now() / 1000)) => {
    // The chain normally arrives via decodeCertChain, which guarantees
    // the shape; a direct caller handing in anything else must get the
    // structured certificate error, not a raw TypeError from a deref.
    if (!chain ||
        typeof chain !== 'object' ||
        !(chain.leaf?.details instanceof Uint8Array) ||
        !(chain.leaf?.signature instanceof Uint8Array) ||
        !(chain.intermediate?.details instanceof Uint8Array) ||
        !(chain.intermediate?.signature instanceof Uint8Array) ||
        !(rootPublicKey instanceof Uint8Array)) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate chain must carry leaf and intermediate certificates with byte details and signatures');
    }
    const now = Number.isFinite(nowSeconds) ? Math.floor(nowSeconds) : Math.floor(Date.now() / 1000);
    const leafDetails = (0, proto_js_1.decodeCertificateDetails)(chain.leaf.details);
    const intermediateDetails = (0, proto_js_1.decodeCertificateDetails)(chain.intermediate.details);
    if (leafDetails.key.length !== 32 || intermediateDetails.key.length !== 32) {
        throw new errors_js_1.SessionError('cert-bad-key', 'certificate details carry a non-32-byte key');
    }
    if (!(0, crypto_js_1.ed25519Verify)(intermediateDetails.key, chain.leaf.details, chain.leaf.signature)) {
        throw new errors_js_1.SessionError('cert-leaf-signature', 'noise leaf certificate signature is invalid');
    }
    if (!(0, crypto_js_1.ed25519Verify)(rootPublicKey, chain.intermediate.details, chain.intermediate.signature)) {
        throw new errors_js_1.SessionError('cert-intermediate-signature', 'noise intermediate certificate signature is invalid');
    }
    if (intermediateDetails.issuerSerial !== rootSerial) {
        throw new errors_js_1.SessionError('cert-issuer-serial', 'intermediate certificate was not issued by the pinned root', {
            expected: rootSerial,
            actual: intermediateDetails.issuerSerial
        });
    }
    if (leafDetails.expires <= now) {
        throw new errors_js_1.SessionError('cert-expired', 'noise leaf certificate has expired', { expires: leafDetails.expires, now });
    }
    if (intermediateDetails.expires <= now) {
        throw new errors_js_1.SessionError('cert-expired', 'noise intermediate certificate has expired', { expires: intermediateDetails.expires, now });
    }
    return Buffer.from(leafDetails.key);
};
exports.verifyCertChain = verifyCertChain;
/**
 * Shape of one required key-pair field (HB-901): an object whose
 * public and private halves are both 32-byte arrays. The handshake
 * dereferences these deep inside the flights, so a malformed pair
 * from a JS host must be refused at the constructor boundary.
 */
const isKeyPairShape = (value) => {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const pair = value;
    return (pair.publicKey instanceof Uint8Array &&
        pair.publicKey.length === 32 &&
        pair.privateKey instanceof Uint8Array &&
        pair.privateKey.length === 32);
};
/** Shape of the responder's certificate chain (HB-901): the same leaf/intermediate byte-carrier shape verifyCertChain demands. */
const isCertChainShape = (value) => {
    if (!value || typeof value !== 'object') {
        return false;
    }
    const chain = value;
    return (chain.leaf?.details instanceof Uint8Array &&
        chain.leaf?.signature instanceof Uint8Array &&
        chain.intermediate?.details instanceof Uint8Array &&
        chain.intermediate?.signature instanceof Uint8Array);
};
/** Client side of the XX handshake. One instance per connection attempt. */
class NoiseInitiator {
    options;
    core;
    ephemeral;
    serverIdentity;
    stage = 'start';
    constructor(options) {
        this.options = options;
        if (!options || typeof options !== 'object') {
            // A null options object from a JS host is a structured
            // failure, not a raw TypeError (S-1850).
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseInitiator requires an options object with identity, prologue and clientPayload');
        }
        // The guard above names the required fields but never checked
        // them (HB-901): a JS host handing in a malformed field got a
        // raw TypeError from deep inside the handshake instead —
        // Buffer.from on an undefined prologue in the NoiseCore
        // constructor, a deref of identity.publicKey in
        // acceptServerHello, payload.username in the payload encoder —
        // and a STRING prologue was silently coerced into UTF-8 bytes
        // it never meant, surfacing later as an inexplicable MAC
        // failure. Every required field is shape-checked here, at
        // the boundary, before any of it is touched.
        if (!isKeyPairShape(options.identity) ||
            (options.ephemeral !== undefined && !isKeyPairShape(options.ephemeral)) ||
            !(options.prologue instanceof Uint8Array) ||
            !options.clientPayload ||
            typeof options.clientPayload !== 'object') {
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseInitiator requires an options object with identity, prologue and clientPayload');
        }
        this.ephemeral = options.ephemeral ?? (0, crypto_js_1.generateX25519KeyPair)();
        this.core = new NoiseCore(options.prologue);
        this.core.authenticate(this.ephemeral.publicKey);
    }
    requireStage(expected, action) {
        if (this.stage !== expected) {
            throw new errors_js_1.SessionError('handshake-state', `${action} is not valid while the initiator handshake is in stage '${this.stage}'`);
        }
    }
    /** First handshake flight: the client hello message bytes (unframed). */
    clientHello() {
        this.requireStage('start', 'clientHello');
        this.stage = 'hello-sent';
        return (0, proto_js_1.encodeClientHello)(this.ephemeral.publicKey);
    }
    /**
     * Consume the server hello, verify its certificate chain, and produce
     * the client finish message bytes (unframed).
     */
    acceptServerHello(messageBytes) {
        this.requireStage('hello-sent', 'acceptServerHello');
        try {
            return this.acceptServerHelloInner(messageBytes);
        }
        catch (err) {
            // The transcript state is half-mixed after a failed flight; the
            // instance is dead and any retry must use a fresh handshake.
            this.stage = 'failed';
            throw err;
        }
    }
    acceptServerHelloInner(messageBytes) {
        const message = (0, proto_js_1.decodeHandshakeMessage)(messageBytes);
        if (message.kind !== 'serverHello') {
            throw new errors_js_1.SessionError('malformed-handshake', `expected a server hello, got ${message.kind}`);
        }
        const { ephemeral, encryptedStatic, encryptedPayload } = message.hello;
        requireKey32(ephemeral, 'serverHello.ephemeral');
        if (encryptedStatic.length !== 48) {
            throw new errors_js_1.SessionError('malformed-handshake', `serverHello.static must be 48 bytes (32-byte key + 16-byte GCM tag), got ${encryptedStatic.length} bytes`);
        }
        if (encryptedPayload.length === 0) {
            throw new errors_js_1.SessionError('malformed-handshake', 'serverHello.payload is empty');
        }
        this.core.authenticate(ephemeral);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.ephemeral, ephemeral));
        const serverStatic = this.core.decrypt(encryptedStatic);
        requireKey32(serverStatic, 'decrypted server static');
        this.serverIdentity = Buffer.from(serverStatic);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.ephemeral, serverStatic));
        const certBytes = this.core.decrypt(encryptedPayload);
        const chain = (0, proto_js_1.decodeCertChain)(certBytes);
        const certifiedKey = (0, exports.verifyCertChain)(chain, this.options.certRootPublicKey ?? exports.PINNED_CERT_ROOT.publicKey, this.options.certRootSerial ?? exports.PINNED_CERT_ROOT.serial, this.options.certNowSeconds ?? Math.floor(Date.now() / 1000));
        if (!certifiedKey.equals(this.serverIdentity)) {
            throw new errors_js_1.SessionError('cert-key-mismatch', 'the decrypted server static key does not match the key certified by the leaf certificate');
        }
        const encryptedStaticOut = this.core.encrypt(this.options.identity.publicKey);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.options.identity, ephemeral));
        const encryptedPayloadOut = this.core.encrypt((0, proto_js_1.encodeClientPayload)(this.options.clientPayload));
        this.stage = 'finished';
        return (0, proto_js_1.encodeClientFinish)({ encryptedStatic: encryptedStaticOut, encryptedPayload: encryptedPayloadOut });
    }
    /** The server's static identity key, known after a successful server hello. */
    get serverIdentityKey() {
        return this.serverIdentity;
    }
    /** Switch to the encrypted transport. Call once, after the finish flight is sent. */
    transport() {
        this.requireStage('finished', 'transport');
        this.stage = 'transport-taken';
        return this.core.finishTransport(true);
    }
}
exports.NoiseInitiator = NoiseInitiator;
/** Server side of the XX handshake — used by the offline test rig. */
class NoiseResponder {
    options;
    core;
    ephemeral;
    clientIdentity;
    clientPayloadBytes;
    stage = 'start';
    constructor(options) {
        this.options = options;
        if (!options || typeof options !== 'object') {
            // A null options object from a JS host is a structured
            // failure, not a raw TypeError (S-1850).
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseResponder requires an options object with identity, prologue and certChain');
        }
        // Field-level validation, mirroring the initiator (HB-901):
        // an undefined identity used to surface as a raw TypeError
        // inside acceptClientHello, and a malformed certChain only
        // failed when the chain encoder dereferenced it mid-flight.
        if (!isKeyPairShape(options.identity) ||
            (options.ephemeral !== undefined && !isKeyPairShape(options.ephemeral)) ||
            !(options.prologue instanceof Uint8Array) ||
            !isCertChainShape(options.certChain)) {
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseResponder requires an options object with identity, prologue and certChain');
        }
        this.ephemeral = options.ephemeral ?? (0, crypto_js_1.generateX25519KeyPair)();
        this.core = new NoiseCore(options.prologue);
    }
    requireStage(expected, action) {
        if (this.stage !== expected) {
            throw new errors_js_1.SessionError('handshake-state', `${action} is not valid while the responder handshake is in stage '${this.stage}'`);
        }
    }
    acceptClientHello(messageBytes) {
        this.requireStage('start', 'acceptClientHello');
        try {
            return this.acceptClientHelloInner(messageBytes);
        }
        catch (err) {
            this.stage = 'failed';
            throw err;
        }
    }
    acceptClientHelloInner(messageBytes) {
        const message = (0, proto_js_1.decodeHandshakeMessage)(messageBytes);
        if (message.kind !== 'clientHello') {
            throw new errors_js_1.SessionError('malformed-handshake', `expected a client hello, got ${message.kind}`);
        }
        requireKey32(message.ephemeral, 'clientHello.ephemeral');
        this.core.authenticate(message.ephemeral);
        this.core.authenticate(this.ephemeral.publicKey);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.ephemeral, message.ephemeral));
        const encryptedStatic = this.core.encrypt(this.options.identity.publicKey);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.options.identity, message.ephemeral));
        const encryptedPayload = this.core.encrypt((0, proto_js_1.encodeCertChain)(this.options.certChain));
        this.stage = 'hello-accepted';
        return (0, proto_js_1.encodeServerHello)({ ephemeral: this.ephemeral.publicKey, encryptedStatic, encryptedPayload });
    }
    acceptClientFinish(messageBytes) {
        this.requireStage('hello-accepted', 'acceptClientFinish');
        try {
            return this.acceptClientFinishInner(messageBytes);
        }
        catch (err) {
            this.stage = 'failed';
            throw err;
        }
    }
    acceptClientFinishInner(messageBytes) {
        const message = (0, proto_js_1.decodeHandshakeMessage)(messageBytes);
        if (message.kind !== 'clientFinish') {
            throw new errors_js_1.SessionError('malformed-handshake', `expected a client finish, got ${message.kind}`);
        }
        const clientStatic = this.core.decrypt(message.finish.encryptedStatic);
        requireKey32(clientStatic, 'decrypted client static');
        this.clientIdentity = Buffer.from(clientStatic);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.ephemeral, clientStatic));
        this.clientPayloadBytes = this.core.decrypt(message.finish.encryptedPayload);
        this.stage = 'finished';
        return { clientIdentity: this.clientIdentity, clientPayload: this.clientPayloadBytes };
    }
    get peerIdentityKey() {
        return this.clientIdentity;
    }
    transport() {
        this.requireStage('finished', 'transport');
        this.stage = 'transport-taken';
        return this.core.finishTransport(false);
    }
}
exports.NoiseResponder = NoiseResponder;
//# sourceMappingURL=noise.js.map