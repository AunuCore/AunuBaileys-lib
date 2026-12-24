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
exports.NoiseResponder = exports.NoiseInitiator = exports.verifyCertChain = exports.TransportCipher = exports.FrameReassembler = exports.frameMessage = exports.buildStreamIntro = exports.DEFAULT_PARTIAL_FRAME_TIMEOUT_MS = exports.MAX_FRAME_SIZE = exports.PINNED_CERT_ROOT = exports.copyStreamHeader = exports.STREAM_HEADER = void 0;
const errors_js_1 = require("../errors.js");
const safe_render_js_1 = require("../safe-render.js");
const thenable_js_1 = require("../thenable.js");
const crypto_js_1 = require("./crypto.js");
const proto_js_1 = require("./proto.js");
// HB-1004 addendum 83: an own 'length'/'byteLength' property
// shadows the typed-array accessors, so a 5-byte key claiming 32
// passed the cipher gate and a 4-byte payload claiming 0 reached
// a raw RangeError in framing. Read the prototype getter.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
// HB-1004 addendum 149: the intrinsic getter throws a raw
// TypeError on a Proxy-wrapped view (incompatible receiver).
// An unmeasurable view reports -1 — a length no exact-length
// gate accepts — so every caller refuses it with its own
// structured error instead of leaking the raw throw.
const intrinsicByteLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 156: slicing a host view goes through the
// intrinsic TypedArray method captured here, never through
// the view's own `subarray` member — an own-property shadow
// on a genuine view passed the intrinsic length gates and
// then threw a raw TypeError out of framing and the
// transport cipher constructor.
// HB-1004 addendum 303: the intrinsic subarray still builds
// its result through Symbol.species — a subclass whose
// species fabricates another buffer silently substituted
// foreign bytes for the measured view (frameMessage wrote a
// sound header over a fabricated body, the transport cipher
// keyed itself on fabricated key bytes). Copy per index
// into an owned allocation instead (the addendum 274/302
// shape): no species, no subarray member, no shadowed
// length is ever consulted — only the intrinsic byte length
// and the view's own elements. Every caller gates the
// intrinsic length first, so an unmeasurable view copies as
// empty here and is refused by its own gate.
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
// HB-1004 addenda 247-250 (batch 3.0.24): shape and error probes
// must survive a revoked Proxy — `Array.isArray` and `instanceof`
// run the proxy's getPrototypeOf trap, which throws a raw
// TypeError once the proxy is revoked, replacing the structured
// verdict the probe exists to produce. A value that cannot answer
// its own shape is simply not that shape.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isSessionErrorValue = (value) => {
    try {
        return value instanceof errors_js_1.SessionError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 250: `typeof` alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — the
// verdict accepted a dead expiry callback as live, so an expired
// partial frame was dropped with no signal anywhere. A function
// that cannot answer its own prototype is not callable in any
// usable sense.
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 141: read one host-supplied value, converting a
// throwing getter into the structured refusal for that boundary.
const hostRead = (read, code, message) => {
    try {
        return read();
    }
    catch (error) {
        // HB-1004 addendum 249: the classification probe runs
        // guarded — a getter that throws a revoked Proxy made
        // the catch's own `instanceof` throw raw out of the
        // error path, replacing the structured refusal.
        if (isSessionErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.SessionError(code, message);
    }
};
// fix2209/2210 (HB-1004 addenda 394/395): material carrying a definitive refusal
// field — acknowledged:false or a non-empty error — is a
// failed read in record form, however lawful the material
// beside it looks; accepting it ran on values their own
// source declared failed. Only those definitive fields
// judge, matching the ack predicate elsewhere in the tree;
// a throwing field getter propagates to the caller's
// structured refusal, like every other material read here.
const hasDefinitiveRefusalField = (value) => {
    const record = value;
    if (record['acknowledged'] === false) {
        return true;
    }
    const error = record['error'];
    if (error === undefined || error === null || error === false || error === '') {
        return false;
    }
    if (typeof error === 'object') {
        return !(isArrayValue(error) && error.length === 0);
    }
    return error !== 0;
};
const isDefinitiveMaterial = (value) => value !== null && typeof value === 'object' && hasDefinitiveRefusalField(value);
// fix2321 (HB-1004 addendum 400): the same definitive fields
// riding on lawful handshake flight bytes state those bytes
// failed, so no flight may run over them. This is the
// hasDefinitiveRefusalField judgement above (acknowledged
// false, or a non-empty error/errors; this file's legacy
// error: 0 / [] no-data reading stays lawful) applied at the
// three accept boundaries, before the flight is decoded. A
// throwing field getter proves nothing and is guarded; the
// decoder still judges whatever bytes remain.
const hasDefinitiveFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        if (error !== undefined &&
            error !== null &&
            error !== false &&
            error !== '' &&
            error !== 0 &&
            !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record.errors;
        return (errors !== undefined &&
            errors !== null &&
            errors !== false &&
            errors !== '' &&
            errors !== 0 &&
            !(isArrayValue(errors) && errors.length === 0));
    }
    catch {
        return false;
    }
};
// HB-729 addendum 27: the Noise surfaces read their known
// option keys and dropped the rest in silence — a typo'd
// partial-frame deadline fell back to 30 s, a typo'd cert
// clock pin fell back to the wall clock, a typo'd transport
// counter resumed at zero. Unknown keys refuse with the
// surface's structured verdict; the enumeration itself is
// guarded against a throwing ownKeys trap (the addendum 23
// shape).
const rejectUnknownNoiseKeys = (record, known, code, what) => {
    const keys = hostRead(() => Object.keys(record), code, `${what} could not be read (an accessor threw)`);
    if (keys.length > 64) {
        throw new errors_js_1.SessionError(code, `${what} carries too many keys`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            // HB-982 addendum 176: the message echo is capped at 512
            // well-formed units like every sibling refusal; HB-1018
            // addendum 122: the 64-unit context cap drops a dangling
            // surrogate half instead of manufacturing U+FFFD.
            throw new errors_js_1.SessionError(code, `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(key), 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 64) });
        }
    }
};
/** Protocol name of the handshake suite, NUL-padded to the 32-byte hash width. Wire fact. */
const PROTOCOL_NAME = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0', 'utf8');
/** Stream header prepended to the first frame: 'WA', protocol 6, dictionary 3. Wire fact. */
const STREAM_HEADER_BYTES = Uint8Array.of(87, 65, 6, 3);
/**
 * Defensive copy of the stream header (HB-988): a typed array cannot
 * be frozen, so the export is a copy and every internal path reads
 * the private bytes — mutating the export cannot poison the intro
 * or the handshake prologue of any session in the process.
 */
exports.STREAM_HEADER = Uint8Array.from(STREAM_HEADER_BYTES);
/** Fresh copy of the private stream-header bytes, for internal callers (HB-988). */
const copyStreamHeader = () => Uint8Array.from(STREAM_HEADER_BYTES);
exports.copyStreamHeader = copyStreamHeader;
/** Pinned certificate root the server chain must anchor to. Wire fact — see spec/protocol-strings-audit.md. */
const PINNED_CERT_ROOT_SERIAL = 0;
const PINNED_CERT_ROOT_PUBLIC_KEY = Buffer.from('142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b', 'hex');
/**
 * The pinned root as hosts may inspect it (HB-988): the object is
 * frozen and its key bytes are a defensive copy — the verification
 * path reads the private key above, so writing through this export
 * cannot re-anchor certificate verification for the process. A host
 * that wants another root uses the explicit per-client override.
 */
exports.PINNED_CERT_ROOT = Object.freeze({
    serial: PINNED_CERT_ROOT_SERIAL,
    issuer: 'WhatsAppLongTerm1',
    publicKey: Buffer.from(PINNED_CERT_ROOT_PUBLIC_KEY)
});
/** Largest frame payload accepted on the receive path. */
exports.MAX_FRAME_SIZE = 10 * 1024 * 1024;
/** HB-1023 addendum 1: zero-length headers tolerated in a row before the stream counts as broken framing. */
const MAX_CONSECUTIVE_ZERO_HEADERS = 8;
/**
 * HB-515 addendum 1: largest frame count one push() may
 * complete. The byte caps bound bytes, not frame count or
 * CPU: a single 16 MiB message tiled with [0, 0, 1, X]
 * patterns completed ~4 million one-byte frames in one
 * push, allocating every one before the client loop could
 * stop at the first decryption failure. A genuine peer
 * never pipelines anywhere near this many frames into one
 * transport chunk; past the cap the stream is a framing
 * failure, like the zero-header bound above.
 */
const MAX_FRAMES_PER_PUSH = 1024;
/** HB-974 addendum 53: epoch-seconds ceiling (year 2100) for the certificate verification clock. */
const MAX_CERT_EPOCH_SECONDS = 4_102_444_800;
/** HB-1085: clock-skew tolerance on the certificate notBefore edge, in seconds. */
const CERT_NOT_BEFORE_SKEW_SECONDS = 300;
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
    // HB-547 add. 3: a positive fraction below 0.5 must not round
    // to 0 — that silently disabled the deadline. Explicit 0 above
    // remains the documented disable.
    return value > 0 ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS) : 0;
};
/** Build the stream intro: the plain header, or the routed variant when routing info exists. */
const buildStreamIntro = (routingInfo) => {
    // HB-975 add. 4: a string routingInfo used to be coerced into
    // zero bytes by Uint8Array.set; only real bytes (or absence) pass.
    if (routingInfo !== undefined && !isByteArray(routingInfo)) {
        throw new errors_js_1.SessionError('bad-routing-info', 'routing info must be a Uint8Array of wire bytes');
    }
    // fix2265 (HB-527 addendum 10): lawful bytes beside a
    // definitive refusal field are material declared failed —
    // intro/frame/reassembly refuse like the error-only shapes.
    if (routingInfo !== undefined && hostRead(() => isDefinitiveMaterial(routingInfo), 'bad-routing-info', 'routing info could not be read (an accessor threw)')) {
        throw new errors_js_1.SessionError('bad-routing-info', 'routing info carries a definitive refusal field');
    }
    const routingLength = routingInfo === undefined ? 0 : intrinsicByteLength(routingInfo);
    // HB-1004 addendum 149: an unmeasurable (Proxy-wrapped)
    // routing blob is malformed input, not an absent one.
    if (routingLength < 0) {
        throw new errors_js_1.SessionError('bad-routing-info', 'routing info could not be measured (not a genuine byte view)');
    }
    if (!routingInfo || routingLength === 0) {
        return Uint8Array.from(STREAM_HEADER_BYTES);
    }
    // The routed intro declares the routing length in 3 bytes; a longer
    // blob would have its length silently truncated by the shifts below
    // while the full blob is still written, corrupting the stream head.
    if (routingLength > MAX_WIRE_LENGTH) {
        throw new errors_js_1.SessionError('bad-routing-info', `routing info of ${routingLength} bytes exceeds the 24-bit stream intro length`);
    }
    const intro = new Uint8Array(2 + 1 + 1 + 3 + routingLength + STREAM_HEADER_BYTES.length);
    let offset = 0;
    intro[offset++] = 0x45; // 'E'
    intro[offset++] = 0x44; // 'D'
    intro[offset++] = 0;
    intro[offset++] = 1;
    intro[offset++] = (routingLength >> 16) & 0xff;
    intro[offset++] = (routingLength >> 8) & 0xff;
    intro[offset++] = routingLength & 0xff;
    intro.set(intrinsicSubarray(routingInfo, 0, routingLength), offset);
    offset += routingLength;
    intro.set(STREAM_HEADER_BYTES, offset);
    return intro;
};
exports.buildStreamIntro = buildStreamIntro;
/** Prefix a payload with its 3-byte big-endian frame length. */
const frameMessage = (payload) => {
    if (!isByteArray(payload)) {
        throw new errors_js_1.SessionError('bad-frame', 'a frame payload must be a Uint8Array of wire bytes');
    }
    // fix2265: see buildStreamIntro.
    if (hostRead(() => isDefinitiveMaterial(payload), 'bad-frame', 'a frame payload could not be read (an accessor threw)')) {
        throw new errors_js_1.SessionError('bad-frame', 'a frame payload carries a definitive refusal field');
    }
    const payloadLength = intrinsicByteLength(payload);
    // HB-1004 addendum 149: an unmeasurable (Proxy-wrapped)
    // payload must fail structured, never reach the framing
    // copy below as a raw TypeError.
    if (payloadLength < 0) {
        throw new errors_js_1.SessionError('bad-frame', 'a frame payload could not be measured (not a genuine byte view)');
    }
    // fix2106 (HB-982 addendum 248): cap at the receive cap,
    // not only the 24-bit wire length — a 10-16 MiB payload
    // framed and sent cleanly, yet this tree's own
    // FrameReassembler declares that frame fatal
    // frame-too-large, so the sender produced a frame its
    // own receive surface cannot accept.
    if (payloadLength > exports.MAX_FRAME_SIZE) {
        throw new errors_js_1.SessionError('frame-too-large', `frame payload of ${payloadLength} bytes exceeds the ${exports.MAX_FRAME_SIZE}-byte frame cap`);
    }
    const framed = new Uint8Array(3 + payloadLength);
    framed[0] = (payloadLength >> 16) & 0xff;
    framed[1] = (payloadLength >> 8) & 0xff;
    framed[2] = payloadLength & 0xff;
    framed.set(intrinsicSubarray(payload, 0, payloadLength), 3);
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
    /** HB-527 addendum 6: frames completed by the push that surfaced a parked expiry — that push throws, so its frames wait here for the next push instead of vanishing with the throw. Bounded by MAX_FRAMES_PER_PUSH like one push's output. */
    parkedFrames = [];
    disposed = false;
    /** HB-1023 addendum 1: consecutive zero-length headers dropped since the last complete frame. */
    zeroHeaders = 0;
    constructor(options = {}) {
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            // The `= {}` default only covers undefined; a null options
            // object from a JS host is a structured failure (S-1850).
            throw new errors_js_1.SessionError('bad-frame-options', 'FrameReassembler options must be an object');
        }
        rejectUnknownNoiseKeys(options, new Set(['partialFrameTimeoutMs', 'onPartialFrameTimeout']), 'bad-frame-options', 'FrameReassembler options');
        // HB-1004 addendum 149: a throwing options getter is a
        // malformed options record, refused structured like
        // every other host boundary in this module.
        const partialFrameTimeoutMs = hostRead(() => options.partialFrameTimeoutMs, 'bad-frame-options', 'FrameReassembler options could not be read (an accessor threw)');
        const onPartialFrameTimeout = hostRead(() => options.onPartialFrameTimeout, 'bad-frame-options', 'FrameReassembler options could not be read (an accessor threw)');
        if (onPartialFrameTimeout !== undefined && !isLiveFunction(onPartialFrameTimeout)) {
            throw new errors_js_1.SessionError('bad-frame-options', 'onPartialFrameTimeout must be a function when supplied');
        }
        // fix2380 (HB-527 addendum 11): a lawful expiry callback
        // carrying a definitive field is a foundation declared
        // failed — it must not be bound as the expiry handler.
        if (onPartialFrameTimeout !== undefined && hasDefinitiveFields(onPartialFrameTimeout)) {
            throw new errors_js_1.SessionError('bad-frame-options', 'onPartialFrameTimeout carries a definitive refusal field');
        }
        this.partialTimeoutMs = sanitizePartialFrameTimeoutMs(partialFrameTimeoutMs);
        // HB-775 addendum 22 (fix1850): bind the callback to
        // the options it was read from — a method callback
        // keeping its counter on `this` wrote to this
        // reassembler, where the host could never read it.
        try {
            this.onPartialFrameTimeout = onPartialFrameTimeout === undefined ? undefined : onPartialFrameTimeout.bind(options);
        }
        catch {
            throw new errors_js_1.SessionError('bad-frame-options', 'onPartialFrameTimeout could not be bound to its options');
        }
    }
    push(chunk) {
        // HB-989 add. 1: a disposed reassembler must not revive —
        // push after dispose parked a partial frame with no deadline
        // timer (the disposed flag suppresses arming) and wedged it.
        if (this.disposed) {
            throw new errors_js_1.SessionError('client-closed', 'the frame reassembler has been disposed', { reason: 'disposed' });
        }
        // An expiry that fired with no callback registered surfaces
        // here, once, as the same structured error the callback would
        // have received; the buffer was already dropped at expiry, so
        // the pushes after this one start from a clean stream.
        // HB-527 addendum 6: this push's chunk is absorbed and
        // processed BEFORE the parked error surfaces — throwing
        // first discarded the very bytes that arrived on the
        // clean stream, desyncing every later frame. Frames
        // this chunk completes wait in parkedFrames for the
        // next push, which returns them ahead of its own.
        if (this.expiredError) {
            const error = this.expiredError;
            this.expiredError = undefined;
            const frames = this.pushChunk(chunk);
            if (this.parkedFrames.length + frames.length > MAX_FRAMES_PER_PUSH) {
                const awaiting = this.parkedFrames.length + frames.length;
                this.clearBuffer();
                throw new errors_js_1.SessionError('bad-frame', `incoming stream completed more than ${MAX_FRAMES_PER_PUSH} frames awaiting delivery`, {
                    fatal: true,
                    frames: awaiting
                });
            }
            this.parkedFrames.push(...frames);
            throw error;
        }
        const frames = this.pushChunk(chunk);
        if (this.parkedFrames.length === 0) {
            return frames;
        }
        const parked = this.parkedFrames;
        this.parkedFrames = [];
        return [...parked, ...frames];
    }
    pushChunk(chunk) {
        // A non-byte chunk from a JS host must fail structured: reading
        // `.length` off null throws a raw TypeError, and a string would be
        // silently treated as zero bytes and drop wire data.
        if (!isByteArray(chunk)) {
            throw new errors_js_1.SessionError('bad-frame', 'a frame chunk must be a Uint8Array of wire bytes', {
                received: chunk === null ? 'null' : typeof chunk
            });
        }
        // fix2265: see buildStreamIntro — judged before the
        // chunk is absorbed, so nothing of it enters the stream.
        if (hostRead(() => isDefinitiveMaterial(chunk), 'bad-frame', 'a frame chunk could not be read (an accessor threw)')) {
            throw new errors_js_1.SessionError('bad-frame', 'a frame chunk carries a definitive refusal field');
        }
        // HB-1004 addendum 90: count the intrinsic length — a
        // shadowed claim of 0 dropped a real chunk silently, and
        // an inflated claim corrupted the buffered count into a
        // raw RangeError on the next push.
        const chunkLength = intrinsicByteLength(chunk);
        // HB-1004 addendum 149: an unmeasurable (Proxy-wrapped)
        // chunk must fail structured — silently treating it as
        // zero bytes would drop wire data without a trace.
        if (chunkLength < 0) {
            throw new errors_js_1.SessionError('bad-frame', 'a frame chunk could not be measured (not a genuine byte view)');
        }
        if (chunkLength > 0) {
            this.absorb(chunk);
            this.buffered += chunkLength;
        }
        const frames = [];
        for (;;) {
            if (this.buffered < 3) {
                break;
            }
            const size = this.peekLength();
            if (size === 0) {
                // HB-1023 addendum 1: a zero-length header is
                // not a frame and earns no liveness — dropping
                // it used to leave buffered at 0, so no
                // partial deadline ever armed and a peer
                // dripping [0,0,0] pinned the session open
                // forever. A bounded run of them is a framing
                // failure; a complete frame re-arms the bound.
                this.drop(3);
                this.zeroHeaders += 1;
                if (this.zeroHeaders > MAX_CONSECUTIVE_ZERO_HEADERS) {
                    // HB-1023 addendum 2: capture the count
                    // before clearBuffer() resets it — the
                    // message used to report "0 consecutive"
                    // for the flood that tripped the bound.
                    const zeroHeaders = this.zeroHeaders;
                    this.clearBuffer();
                    throw new errors_js_1.SessionError('bad-frame', `incoming stream carried ${zeroHeaders} consecutive zero-length frame headers without a frame`, {
                        fatal: true,
                        zeroHeaders
                    });
                }
                continue;
            }
            if (size > exports.MAX_FRAME_SIZE) {
                // Fatal: drop the bad header instead of retaining it.
                // Retaining it would make every later push throw again
                // against the same bytes and let pending grow without
                // bound on a session that is already dead.
                this.clearBuffer();
                throw new errors_js_1.SessionError('frame-too-large', `incoming frame declares ${size} bytes, above the ${exports.MAX_FRAME_SIZE}-byte cap`, {
                    fatal: true
                });
            }
            if (this.buffered < size + 3) {
                break;
            }
            this.drop(3);
            frames.push(this.take(size));
            this.zeroHeaders = 0;
            // HB-515 addendum 1: bound the frames one push
            // completes (see MAX_FRAMES_PER_PUSH). Fatal,
            // like the oversize header: the buffer is
            // dropped so the failure cannot re-fire against
            // the same bytes on every later push.
            if (frames.length > MAX_FRAMES_PER_PUSH) {
                this.clearBuffer();
                throw new errors_js_1.SessionError('bad-frame', `incoming stream completed more than ${MAX_FRAMES_PER_PUSH} frames in one push`, {
                    fatal: true,
                    frames: frames.length
                });
            }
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
        if (this.disposed) {
            throw new errors_js_1.SessionError('client-closed', 'the frame reassembler has been disposed', { reason: 'disposed' });
        }
        // HB-527 addendum 4: reset starts a clean stream, so a
        // parked expiry error must not survive it — the first
        // push after a post-expiry reset used to throw the stale
        // frame-reassembly-timeout and drop that frame.
        this.expiredError = undefined;
        this.clearBuffer();
    }
    clearBuffer() {
        this.clearPartialTimer();
        this.segments = [];
        this.headOffset = 0;
        this.scratchStart = 0;
        this.scratchLength = 0;
        this.buffered = 0;
        this.zeroHeaders = 0;
        this.parkedFrames = [];
    }
    /**
     * Release the deadline timer this instance owns and drop any
     * buffered partial frame (HB-698 addendum 21: dispose kept up
     * to a full frame cap of bytes with no path to release them —
     * reset() after dispose throws). Idempotent; no timer may
     * outlive it.
     */
    dispose() {
        this.disposed = true;
        this.clearBuffer();
        this.scratch = new Uint8Array(0);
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
        // HB-527 addendum 6: frames parked by an earlier
        // expiry push completed before this partial frame
        // began — dropping the partial must not drop them.
        const parked = this.parkedFrames;
        this.clearBuffer();
        this.parkedFrames = parked;
        const error = new errors_js_1.SessionError('frame-reassembly-timeout', `incoming frame was still incomplete after ${this.partialTimeoutMs}ms; the partial frame was dropped`, { fatal: true });
        if (this.onPartialFrameTimeout) {
            try {
                const result = this.onPartialFrameTimeout(error);
                // An async callback is legal for a void type; its
                // rejection must not orphan from the timer
                // (HB-676 add. 25).
                // HB-676 addendum 68: settle whatever then()
                // returns as well as the callback result.
                // HB-676 addendum 145: settle directly, with
                // no pre-read of `then` — the pre-read
                // consumed a flipping getter's one function
                // answer and the helper's own read then saw
                // a non-thenable, so the callback's then()
                // was never called and its rejection
                // orphaned. The helper's single read is the
                // only read; plain results settle trivially.
                (0, thenable_js_1.settleThenable)(result);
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
        // HB-1004 addendum 90: every length decision below uses
        // the intrinsic view length, never a shadowable claim.
        const chunkLength = intrinsicByteLength(chunk);
        if (chunkLength >= REASSEMBLER_DIRECT_SEGMENT_BYTES) {
            // A large arrival is kept whole; pending scratch bytes came
            // first, so the scratch is sealed into the list ahead of it.
            // HB-1004 addendum 65: copy it — holding the caller's chunk
            // live let a post-push mutation rewrite the buffered frame
            // (the small-chunk path already copies into scratch).
            this.sealScratch();
            this.segments.push(new Uint8Array(chunk));
            return;
        }
        if (this.scratchLength + chunkLength > this.scratch.length) {
            this.growScratch(this.scratchLength - this.scratchStart + chunkLength);
        }
        this.scratch.set(intrinsicSubarray(chunk, 0, chunkLength), this.scratchLength);
        this.scratchLength += chunkLength;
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
        throw new errors_js_1.SessionError('bad-counter', `transport ${direction} counter must start as an integer in [0, 4294967295], got ${(0, errors_js_1.safeStringify)(value)}`);
    }
    return value;
};
/** Post-handshake frame cipher: per-direction keys and counters, no AAD. */
class TransportCipher {
    sendCounter;
    recvCounter;
    sendKey;
    recvKey;
    constructor(sendKey, recvKey, initialCounters = {}) {
        if (!isByteArray(sendKey) ||
            intrinsicByteLength(sendKey) !== 32 ||
            !isByteArray(recvKey) ||
            intrinsicByteLength(recvKey) !== 32) {
            throw new errors_js_1.SessionError('bad-counter', 'transport cipher keys must be 32-byte arrays');
        }
        // fix2266 (HB-1004 addendum 397): lawful key/plaintext/
        // ciphertext bytes beside a definitive refusal field
        // are material declared failed — they refuse like the
        // error-only shapes, before any counter moves.
        if (hostRead(() => isDefinitiveMaterial(sendKey) || isDefinitiveMaterial(recvKey), 'bad-counter', 'transport cipher keys could not be read (an accessor threw)')) {
            throw new errors_js_1.SessionError('bad-counter', 'transport cipher keys carry a definitive refusal field');
        }
        this.sendKey = Buffer.from(intrinsicSubarray(sendKey, 0, intrinsicByteLength(sendKey)));
        this.recvKey = Buffer.from(intrinsicSubarray(recvKey, 0, intrinsicByteLength(recvKey)));
        // fix1782 (HB-975 addendum 94): equal direction keys share
        // one GCM keystream at counter 0 in both directions — the
        // XOR of two ciphertexts is the XOR of the plaintexts and
        // nonce reuse exposes the auth key. Refuse the collapse at
        // this public boundary, like the role-collapse refusals.
        if (this.sendKey.equals(this.recvKey)) {
            throw new errors_js_1.SessionError('bad-counter', 'transport cipher send and receive keys must differ');
        }
        // The `= {}` default only covers undefined: a null (or
        // otherwise non-object) counters value from a JS host would
        // dereference into a raw TypeError here (sweep fix, session).
        if (!initialCounters || typeof initialCounters !== 'object' || isArrayValue(initialCounters)) {
            throw new errors_js_1.SessionError('bad-counter', 'transport initial counters must be an object when supplied', {
                received: initialCounters === null ? 'null' : isArrayValue(initialCounters) ? 'array' : typeof initialCounters
            });
        }
        rejectUnknownNoiseKeys(initialCounters, new Set(['send', 'receive']), 'bad-counter', 'transport initial counters');
        const sendStart = hostRead(() => initialCounters.send, 'bad-counter', 'transport initial counters could not be read (an accessor threw)');
        const receiveStart = hostRead(() => initialCounters.receive, 'bad-counter', 'transport initial counters could not be read (an accessor threw)');
        // HB-974 addendum 69: only an omitted counter defaults
        // to 0 — `?? 0` also coerced an explicit null, so a
        // host passing null silently reused nonce 0. A present
        // null (or any other non-integer) takes the structured
        // bad-counter refusal like every other bad shape.
        this.sendCounter = requireCounterStart(sendStart === undefined ? 0 : sendStart, 'send');
        this.recvCounter = requireCounterStart(receiveStart === undefined ? 0 : receiveStart, 'receive');
    }
    encrypt(plaintext) {
        // Spec Bagian 9: a direction counter must never wrap into nonce reuse;
        // exhaustion is a structured failure demanding a fresh session.
        if (this.sendCounter > MAX_FRAME_COUNTER) {
            throw new errors_js_1.SessionError('counter-exhausted', 'transport send counter is exhausted — negotiate a new session instead of reusing a nonce');
        }
        // HB-975 add. 4: validate before the counter moves, and only
        // advance it after a successful encrypt — a failed encrypt
        // used to consume a nonce, so the next valid frame failed
        // authentication at the peer.
        if (!isByteArray(plaintext) || intrinsicByteLength(plaintext) < 0) {
            throw new errors_js_1.SessionError('bad-frame', 'transport plaintext must be a Uint8Array of wire bytes');
        }
        // fix2266: see the constructor judgement.
        if (hostRead(() => isDefinitiveMaterial(plaintext), 'bad-frame', 'transport plaintext could not be read (an accessor threw)')) {
            throw new errors_js_1.SessionError('bad-frame', 'transport plaintext carries a definitive refusal field');
        }
        const ciphertext = (0, crypto_js_1.aesGcmEncrypt)(this.sendKey, (0, crypto_js_1.counterIv)(this.sendCounter), plaintext);
        this.sendCounter += 1;
        return ciphertext;
    }
    decrypt(ciphertext) {
        if (!isByteArray(ciphertext) || intrinsicByteLength(ciphertext) < 0) {
            throw new errors_js_1.SessionError('bad-frame', 'transport ciphertext must be a Uint8Array of wire bytes');
        }
        // fix2266: see the constructor judgement.
        if (hostRead(() => isDefinitiveMaterial(ciphertext), 'bad-frame', 'transport ciphertext could not be read (an accessor threw)')) {
            throw new errors_js_1.SessionError('bad-frame', 'transport ciphertext carries a definitive refusal field');
        }
        if (this.recvCounter > MAX_FRAME_COUNTER) {
            throw new errors_js_1.SessionError('counter-exhausted', 'transport receive counter is exhausted — negotiate a new session instead of reusing a nonce');
        }
        // HB-975 addendum 68: the receive counter advances
        // only after a successful decrypt (the encrypt leg's
        // HB-975 add. 4 discipline). The post-increment burned
        // a counter value on every failed decrypt, so one
        // garbage frame desynchronized the session past
        // recovery and repeated failures walked the counter
        // unbounded toward exhaustion. A fresh cipher per
        // session resets both counters.
        const plaintext = (0, crypto_js_1.aesGcmDecrypt)(this.recvKey, (0, crypto_js_1.counterIv)(this.recvCounter), ciphertext);
        this.recvCounter += 1;
        return plaintext;
    }
    /** The receive counter the next in-order frame must carry. */
    recvCounterValue() {
        return this.recvCounter;
    }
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
    decryptAhead(ciphertext, maxGap) {
        if (!isByteArray(ciphertext) || intrinsicByteLength(ciphertext) < 0) {
            return undefined;
        }
        // fix2266: definitive ciphertext answers undefined,
        // like every input the in-order decrypt refuses.
        try {
            if (isDefinitiveMaterial(ciphertext)) {
                return undefined;
            }
        }
        catch {
            return undefined;
        }
        if (!Number.isSafeInteger(maxGap) || maxGap < 1) {
            return undefined;
        }
        if (this.recvCounter > MAX_FRAME_COUNTER) {
            return undefined;
        }
        for (let gap = 1; gap <= maxGap; gap += 1) {
            const counter = this.recvCounter + gap;
            if (counter > MAX_FRAME_COUNTER) {
                return undefined;
            }
            try {
                return { counter, plaintext: (0, crypto_js_1.aesGcmDecrypt)(this.recvKey, (0, crypto_js_1.counterIv)(counter), ciphertext) };
            }
            catch {
                // Not authenticated at this counter; try the next.
            }
        }
        return undefined;
    }
    /**
     * Consume the current receive counter without decrypting:
     * the caller already holds plaintext authenticated at this
     * counter by decryptAhead and routes it now that every
     * earlier counter has been consumed in order.
     */
    advanceRecvCounter() {
        if (this.recvCounter > MAX_FRAME_COUNTER) {
            throw new errors_js_1.SessionError('counter-exhausted', 'transport receive counter is exhausted — negotiate a new session instead of reusing a nonce');
        }
        this.recvCounter += 1;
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
        if (!isByteArray(plaintext)) {
            throw new errors_js_1.SessionError('bad-frame', 'handshake plaintext must be a Uint8Array of wire bytes');
        }
        const ciphertext = (0, crypto_js_1.aesGcmEncrypt)(this.cipherKey, (0, crypto_js_1.counterIv)(this.counter), plaintext, this.hash);
        this.counter += 1;
        this.authenticate(ciphertext);
        return ciphertext;
    }
    decrypt(ciphertext) {
        if (!isByteArray(ciphertext)) {
            throw new errors_js_1.SessionError('bad-frame', 'handshake ciphertext must be a Uint8Array of wire bytes');
        }
        // HB-975 addendum 68: same discipline on the handshake
        // leg — a failed decrypt must not consume the counter
        // (or authenticate a frame that never decrypted).
        const plaintext = (0, crypto_js_1.aesGcmDecrypt)(this.cipherKey, (0, crypto_js_1.counterIv)(this.counter), ciphertext, this.hash);
        this.counter += 1;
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
    // HB-1004 addendum 141: snapshot the chain fields once under a
    // guard — a throwing leaf/intermediate getter escaped raw
    // instead of taking the structured certificate refusal.
    const certFail = 'certificate chain could not be read (an accessor threw)';
    const leaf = hostRead(() => (chain && typeof chain === 'object' && !isArrayValue(chain) ? chain.leaf : undefined), 'bad-certificate', certFail);
    const intermediate = hostRead(() => (chain && typeof chain === 'object' && !isArrayValue(chain) ? chain.intermediate : undefined), 'bad-certificate', certFail);
    const leafDetailsRaw = hostRead(() => (leaf && typeof leaf === 'object' && !isArrayValue(leaf) ? leaf.details : undefined), 'bad-certificate', certFail);
    const leafSignatureRaw = hostRead(() => (leaf && typeof leaf === 'object' && !isArrayValue(leaf) ? leaf.signature : undefined), 'bad-certificate', certFail);
    const intermediateDetailsRaw = hostRead(() => (intermediate && typeof intermediate === 'object' && !isArrayValue(intermediate) ? intermediate.details : undefined), 'bad-certificate', certFail);
    const intermediateSignatureRaw = hostRead(() => (intermediate && typeof intermediate === 'object' && !isArrayValue(intermediate) ? intermediate.signature : undefined), 'bad-certificate', certFail);
    // fix2210 (HB-1004 addendum 395): a definitive refusal
    // field at any level — chain, leaf, intermediate, their
    // byte fields, or the root key bytes — refuses the chain
    // like the error-only answer already did; a certified
    // key must not come from a read declared failed.
    const chainRefused = hostRead(() => isDefinitiveMaterial(chain) ||
        isDefinitiveMaterial(leaf) ||
        isDefinitiveMaterial(intermediate) ||
        isDefinitiveMaterial(leafDetailsRaw) ||
        isDefinitiveMaterial(leafSignatureRaw) ||
        isDefinitiveMaterial(intermediateDetailsRaw) ||
        isDefinitiveMaterial(intermediateSignatureRaw) ||
        isDefinitiveMaterial(rootPublicKey), 'bad-certificate', certFail);
    if (chainRefused) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate chain carries a definitive refusal field');
    }
    if (!chain ||
        typeof chain !== 'object' ||
        isArrayValue(chain) ||
        !isByteArray(leafDetailsRaw) ||
        !isByteArray(leafSignatureRaw) ||
        !isByteArray(intermediateDetailsRaw) ||
        !isByteArray(intermediateSignatureRaw) ||
        !isByteArray(rootPublicKey)) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate chain must carry leaf and intermediate certificates with byte details and signatures');
    }
    // HB-974 addendum 55: the root override takes its domain
    // here too — a fractional/NaN serial or a non-32-byte
    // root key used to surface as cert-issuer-serial /
    // cert-intermediate-signature, blaming the peer's chain
    // for the caller's own root material.
    if (!Number.isSafeInteger(rootSerial) || rootSerial < 0) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate root serial must be a safe integer at or above zero', {
            rootSerial: (0, errors_js_1.safeStringify)(rootSerial)
        });
    }
    if (intrinsicByteLength(rootPublicKey) !== 32) {
        throw new errors_js_1.SessionError('bad-certificate', 'certificate root public key must be exactly 32 bytes');
    }
    // HB-974 addendum 53: the verification clock takes the
    // epoch-seconds domain — 0 or a negative reading made
    // `notAfter <= now` unreachable and silently disabled
    // expiry, and a non-finite reading quietly substituted
    // the wall clock. Out of domain refuses structured.
    if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 1 || nowSeconds > MAX_CERT_EPOCH_SECONDS) {
        throw new errors_js_1.SessionError('bad-certificate', `certificate verification clock must be epoch seconds in [1, ${MAX_CERT_EPOCH_SECONDS}]`, {
            now: (0, errors_js_1.safeStringify)(nowSeconds)
        });
    }
    const now = nowSeconds;
    // HB-1004 addendum 193: copy through the intrinsic view
    // accessors — Buffer.from over a Proxy-wrapped view (which
    // passes the instanceof gate above) escaped as a raw Error
    // instead of the structured certificate refusal. An
    // unmeasurable view takes that refusal here.
    const copyCertBytes = (raw) => {
        const length = intrinsicByteLength(raw);
        if (length < 0) {
            throw new errors_js_1.SessionError('bad-certificate', 'certificate chain bytes could not be measured (not a genuine byte view)');
        }
        return Buffer.from(intrinsicSubarray(raw, 0, length));
    };
    const leafDetailsBytes = copyCertBytes(leafDetailsRaw);
    const leafSignature = copyCertBytes(leafSignatureRaw);
    const intermediateDetailsBytes = copyCertBytes(intermediateDetailsRaw);
    const intermediateSignature = copyCertBytes(intermediateSignatureRaw);
    const rootKey = copyCertBytes(rootPublicKey);
    const leafDetails = (0, proto_js_1.decodeCertificateDetails)(leafDetailsBytes);
    const intermediateDetails = (0, proto_js_1.decodeCertificateDetails)(intermediateDetailsBytes);
    if (leafDetails.key.length !== 32 || intermediateDetails.key.length !== 32) {
        throw new errors_js_1.SessionError('cert-bad-key', 'certificate details carry a non-32-byte key');
    }
    if (!(0, crypto_js_1.xeddsaVerify)(intermediateDetails.key, leafDetailsBytes, leafSignature)) {
        throw new errors_js_1.SessionError('cert-leaf-signature', 'noise leaf certificate signature is invalid');
    }
    if (!(0, crypto_js_1.xeddsaVerify)(rootKey, intermediateDetailsBytes, intermediateSignature)) {
        throw new errors_js_1.SessionError('cert-intermediate-signature', 'noise intermediate certificate signature is invalid');
    }
    if (intermediateDetails.issuerSerial !== rootSerial) {
        throw new errors_js_1.SessionError('cert-issuer-serial', 'intermediate certificate was not issued by the pinned root', {
            expected: rootSerial,
            actual: intermediateDetails.issuerSerial
        });
    }
    // HB-1085: the validity window has two edges. Only
    // notAfter was enforced, so a root-signed certificate
    // whose validity starts in the future verified as
    // current. A small clock-skew tolerance keeps a
    // just-issued certificate acceptable on a client whose
    // clock runs slightly behind the issuer's; anything
    // further out is not yet valid.
    if (leafDetails.notBefore !== undefined && leafDetails.notBefore > now + CERT_NOT_BEFORE_SKEW_SECONDS) {
        throw new errors_js_1.SessionError('cert-not-yet-valid', 'noise leaf certificate is not yet valid', { notBefore: leafDetails.notBefore, now });
    }
    if (intermediateDetails.notBefore !== undefined && intermediateDetails.notBefore > now + CERT_NOT_BEFORE_SKEW_SECONDS) {
        throw new errors_js_1.SessionError('cert-not-yet-valid', 'noise intermediate certificate is not yet valid', { notBefore: intermediateDetails.notBefore, now });
    }
    if (leafDetails.notAfter <= now) {
        throw new errors_js_1.SessionError('cert-expired', 'noise leaf certificate has expired', { expires: leafDetails.notAfter, now });
    }
    if (intermediateDetails.notAfter <= now) {
        throw new errors_js_1.SessionError('cert-expired', 'noise intermediate certificate has expired', { expires: intermediateDetails.notAfter, now });
    }
    return Buffer.from(leafDetails.key);
};
exports.verifyCertChain = verifyCertChain;
/** HB-1004 add. 5/35: copy a validated key pair out of caller reach, reading each half once. */
const snapshotKeyPair = (value) => {
    if (!value || typeof value !== 'object' || isArrayValue(value)) {
        return undefined;
    }
    const pair = value;
    // HB-1004 addendum 141: a throwing key-half getter is a
    // malformed pair, refused by the caller's structured error.
    let publicKey;
    let privateKey;
    try {
        // fix2209 (HB-1004 addendum 394): the pair record and
        // each key half take the definitive judgement — the
        // responder shares this snapshot, so both roles refuse
        // material declared failed at construction.
        if (hasDefinitiveRefusalField(value)) {
            return undefined;
        }
        publicKey = pair.publicKey;
        privateKey = pair.privateKey;
        if (isDefinitiveMaterial(publicKey) || isDefinitiveMaterial(privateKey)) {
            return undefined;
        }
    }
    catch {
        return undefined;
    }
    // HB-1004 addendum 149: judge the intrinsic length, never
    // the shadowable own `length` — a 5-byte public key
    // claiming 32 used to pass construction and fail
    // mid-handshake blaming the peer. A Proxy-wrapped half
    // measures -1 and is refused the same way.
    if (!isByteArray(publicKey) ||
        intrinsicByteLength(publicKey) !== 32 ||
        !isByteArray(privateKey) ||
        intrinsicByteLength(privateKey) !== 32) {
        return undefined;
    }
    // HB-1004 addendum 187: copy through the intrinsic
    // subarray — the view's own member is host-reachable and
    // a throwing shadow escaped raw from construction.
    return { publicKey: Buffer.from(intrinsicSubarray(publicKey, 0, 32)), privateKey: Buffer.from(intrinsicSubarray(privateKey, 0, 32)) };
};
/** HB-1004 add. 42: copy a validated cert chain out of caller reach, reading each field once. */
const snapshotCertChain = (value) => {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const chain = value;
    // HB-1004 addendum 149: a throwing chain getter is a
    // malformed chain, refused by the caller's structured
    // error — and an unmeasurable (Proxy-wrapped) byte field
    // is refused here instead of reaching Buffer.from raw.
    let leafDetails;
    let leafSignature;
    let intermediateDetails;
    let intermediateSignature;
    try {
        const leaf = chain.leaf;
        const intermediate = chain.intermediate;
        // fix2210 (HB-1004 addendum 395): the responder's
        // snapshot takes the same definitive judgement as
        // verifyCertChain, at every level of the chain.
        if (hasDefinitiveRefusalField(value) || isDefinitiveMaterial(leaf) || isDefinitiveMaterial(intermediate)) {
            return undefined;
        }
        leafDetails = leaf && typeof leaf === 'object' ? leaf.details : undefined;
        leafSignature = leaf && typeof leaf === 'object' ? leaf.signature : undefined;
        intermediateDetails = intermediate && typeof intermediate === 'object' ? intermediate.details : undefined;
        intermediateSignature = intermediate && typeof intermediate === 'object' ? intermediate.signature : undefined;
        if (isDefinitiveMaterial(leafDetails) ||
            isDefinitiveMaterial(leafSignature) ||
            isDefinitiveMaterial(intermediateDetails) ||
            isDefinitiveMaterial(intermediateSignature)) {
            return undefined;
        }
    }
    catch {
        return undefined;
    }
    if (!isByteArray(leafDetails) ||
        intrinsicByteLength(leafDetails) < 0 ||
        !isByteArray(leafSignature) ||
        intrinsicByteLength(leafSignature) < 0 ||
        !isByteArray(intermediateDetails) ||
        intrinsicByteLength(intermediateDetails) < 0 ||
        !isByteArray(intermediateSignature) ||
        intrinsicByteLength(intermediateSignature) < 0) {
        return undefined;
    }
    // HB-1004 addendum 187: intrinsic copies, as snapshotKeyPair.
    return {
        leaf: { details: Buffer.from(intrinsicSubarray(leafDetails, 0, intrinsicByteLength(leafDetails))), signature: Buffer.from(intrinsicSubarray(leafSignature, 0, intrinsicByteLength(leafSignature))) },
        intermediate: { details: Buffer.from(intrinsicSubarray(intermediateDetails, 0, intrinsicByteLength(intermediateDetails))), signature: Buffer.from(intrinsicSubarray(intermediateSignature, 0, intrinsicByteLength(intermediateSignature))) }
    };
};
/** Client side of the XX handshake. One instance per connection attempt. */
class NoiseInitiator {
    core;
    ephemeral;
    identity;
    clientPayloadBytes;
    certRootPublicKey;
    certRootSerial;
    certNowSeconds;
    serverIdentity;
    stage = 'start';
    constructor(options) {
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseInitiator requires an options object with identity, prologue and clientPayload');
        }
        rejectUnknownNoiseKeys(options, new Set(['identity', 'ephemeral', 'prologue', 'clientPayload', 'certRootPublicKey', 'certRootSerial', 'certNowSeconds']), 'bad-noise-options', 'NoiseInitiator options');
        // HB-901 + HB-1004 add. 5/35: read every field once and copy
        // the validated value out of caller reach. A getter that
        // answered validly for validation and differently at flight
        // time (identity B / username 999, a shapeless ephemeral, a
        // string prologue) used to rewrite the handshake mid-flight.
        const optFail = 'NoiseInitiator options could not be read (an accessor threw)';
        const identity = snapshotKeyPair(hostRead(() => options.identity, 'bad-noise-options', optFail));
        const ephemeralOption = hostRead(() => options.ephemeral, 'bad-noise-options', optFail);
        const ephemeral = ephemeralOption === undefined ? undefined : snapshotKeyPair(ephemeralOption);
        const prologue = hostRead(() => options.prologue, 'bad-noise-options', optFail);
        const clientPayload = hostRead(() => options.clientPayload, 'bad-noise-options', optFail);
        const certRootPublicKey = hostRead(() => options.certRootPublicKey, 'bad-noise-options', optFail);
        const certRootSerial = hostRead(() => options.certRootSerial, 'bad-noise-options', optFail);
        const certNowSeconds = hostRead(() => options.certNowSeconds, 'bad-noise-options', optFail);
        // fix2209 (HB-1004 addendum 394): the payload record
        // and the prologue / cert-root bytes take the
        // definitive judgement the key pairs take in
        // snapshotKeyPair — construction must not run a
        // handshake over material declared failed.
        const materialRefused = hostRead(() => isDefinitiveMaterial(clientPayload) || isDefinitiveMaterial(prologue) || isDefinitiveMaterial(certRootPublicKey), 'bad-noise-options', optFail);
        // HB-1004 addendum 149: an unmeasurable (Proxy-wrapped)
        // prologue or cert root is refused here, structured,
        // instead of reaching Buffer.from as a raw throw.
        if (materialRefused ||
            !identity ||
            (ephemeralOption !== undefined && !ephemeral) ||
            !isByteArray(prologue) ||
            intrinsicByteLength(prologue) < 0 ||
            !clientPayload ||
            typeof clientPayload !== 'object' ||
            isArrayValue(clientPayload) ||
            (certRootPublicKey !== undefined && (!isByteArray(certRootPublicKey) || intrinsicByteLength(certRootPublicKey) !== 32))) {
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseInitiator requires an options object with identity, prologue and clientPayload');
        }
        // HB-974 addendum 53: the injected cert clock is
        // domain-checked at construction too, so a 0/negative
        // pin fails here instead of disabling expiry at
        // verify time.
        if (certNowSeconds !== undefined && (!Number.isSafeInteger(certNowSeconds) || certNowSeconds < 1 || certNowSeconds > MAX_CERT_EPOCH_SECONDS)) {
            throw new errors_js_1.SessionError('bad-noise-options', `certNowSeconds must be epoch seconds in [1, ${MAX_CERT_EPOCH_SECONDS}] when supplied`);
        }
        // HB-974 addendum 55: the root serial override takes
        // the same construction domain — a fractional serial
        // used to construct cleanly and then refuse every
        // genuine chain as cert-issuer-serial.
        if (certRootSerial !== undefined && (!Number.isSafeInteger(certRootSerial) || certRootSerial < 0)) {
            throw new errors_js_1.SessionError('bad-noise-options', 'certRootSerial must be a safe integer at or above zero when supplied');
        }
        this.identity = identity;
        this.ephemeral = ephemeral ?? (0, crypto_js_1.generateX25519KeyPair)();
        // Encode the payload NOW: the bytes are the snapshot, so a
        // caller mutating the payload object between flights cannot
        // change what the finish flight carries.
        this.clientPayloadBytes = (0, proto_js_1.encodeClientPayload)(clientPayload);
        this.certRootPublicKey = certRootPublicKey === undefined ? undefined : Buffer.from(intrinsicSubarray(certRootPublicKey, 0, intrinsicByteLength(certRootPublicKey)));
        this.certRootSerial = certRootSerial;
        this.certNowSeconds = certNowSeconds;
        this.core = new NoiseCore(Buffer.from(intrinsicSubarray(prologue, 0, intrinsicByteLength(prologue))));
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
        // fix2321: server-hello bytes carrying a definitive
        // failure field are a flight stated failed.
        if (hasDefinitiveFields(messageBytes)) {
            throw new errors_js_1.SessionError('bad-protobuf', 'a server hello flight carries a definitive refusal field');
        }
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
        const certifiedKey = (0, exports.verifyCertChain)(chain, this.certRootPublicKey ?? PINNED_CERT_ROOT_PUBLIC_KEY, this.certRootSerial ?? PINNED_CERT_ROOT_SERIAL, this.certNowSeconds ?? Math.floor(Date.now() / 1000));
        if (!certifiedKey.equals(this.serverIdentity)) {
            throw new errors_js_1.SessionError('cert-key-mismatch', 'the decrypted server static key does not match the key certified by the leaf certificate');
        }
        const encryptedStaticOut = this.core.encrypt(this.identity.publicKey);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.identity, ephemeral));
        const encryptedPayloadOut = this.core.encrypt(this.clientPayloadBytes);
        this.stage = 'finished';
        return (0, proto_js_1.encodeClientFinish)({ encryptedStatic: encryptedStaticOut, encryptedPayload: encryptedPayloadOut });
    }
    /** The server's static identity key, known after a successful server hello. */
    get serverIdentityKey() {
        // HB-1004 addendum 330: hand out a copy — the live
        // buffer let a caller rewrite the handshake's key
        // material by mutating the returned Buffer.
        return this.serverIdentity === undefined ? undefined : Buffer.from(this.serverIdentity);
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
    core;
    ephemeral;
    identity;
    certChainBytes;
    clientIdentity;
    clientPayloadBytes;
    stage = 'start';
    constructor(options) {
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseResponder requires an options object with identity, prologue and certChain');
        }
        rejectUnknownNoiseKeys(options, new Set(['identity', 'ephemeral', 'prologue', 'certChain']), 'bad-noise-options', 'NoiseResponder options');
        // HB-901 + HB-1004 add. 35/42: snapshot identity, ephemeral,
        // prologue and certChain once at construction — a certChain
        // getter answering validly then null used to throw a raw
        // TypeError mid-flight.
        // HB-1004 addendum 149: the snapshot reads themselves are
        // guarded like the initiator's (addendum 141) — a
        // throwing options getter escaped raw from here, and an
        // unmeasurable (Proxy-wrapped) prologue reached
        // Buffer.from unguarded.
        const optFail = 'NoiseResponder options could not be read (an accessor threw)';
        const identity = snapshotKeyPair(hostRead(() => options.identity, 'bad-noise-options', optFail));
        const ephemeralOption = hostRead(() => options.ephemeral, 'bad-noise-options', optFail);
        const ephemeral = ephemeralOption === undefined ? undefined : snapshotKeyPair(ephemeralOption);
        const prologue = hostRead(() => options.prologue, 'bad-noise-options', optFail);
        const certChain = snapshotCertChain(hostRead(() => options.certChain, 'bad-noise-options', optFail));
        // fix2209 (HB-1004 addendum 394): the responder's
        // prologue bytes take the initiator's judgement.
        const prologueRefused = hostRead(() => isDefinitiveMaterial(prologue), 'bad-noise-options', optFail);
        if (prologueRefused || !identity || (ephemeralOption !== undefined && !ephemeral) || !isByteArray(prologue) || intrinsicByteLength(prologue) < 0 || !certChain) {
            throw new errors_js_1.SessionError('bad-noise-options', 'NoiseResponder requires an options object with identity, prologue and certChain');
        }
        this.identity = identity;
        this.ephemeral = ephemeral ?? (0, crypto_js_1.generateX25519KeyPair)();
        this.certChainBytes = (0, proto_js_1.encodeCertChain)(certChain);
        this.core = new NoiseCore(Buffer.from(intrinsicSubarray(prologue, 0, intrinsicByteLength(prologue))));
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
        // fix2321: client-hello bytes carrying a definitive
        // failure field are a flight stated failed.
        if (hasDefinitiveFields(messageBytes)) {
            throw new errors_js_1.SessionError('bad-protobuf', 'a client hello flight carries a definitive refusal field');
        }
        const message = (0, proto_js_1.decodeHandshakeMessage)(messageBytes);
        if (message.kind !== 'clientHello') {
            throw new errors_js_1.SessionError('malformed-handshake', `expected a client hello, got ${message.kind}`);
        }
        requireKey32(message.ephemeral, 'clientHello.ephemeral');
        this.core.authenticate(message.ephemeral);
        this.core.authenticate(this.ephemeral.publicKey);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.ephemeral, message.ephemeral));
        const encryptedStatic = this.core.encrypt(this.identity.publicKey);
        this.core.mixKey((0, crypto_js_1.x25519SharedSecret)(this.identity, message.ephemeral));
        const encryptedPayload = this.core.encrypt(this.certChainBytes);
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
        // fix2321: client-finish bytes carrying a definitive
        // failure field are a flight stated failed.
        if (hasDefinitiveFields(messageBytes)) {
            throw new errors_js_1.SessionError('bad-protobuf', 'a client finish flight carries a definitive refusal field');
        }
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
        // HB-1004 addendum 330: copies, not the live buffers
        // (see serverIdentityKey) — the finish result is host
        // territory from here on.
        return { clientIdentity: Buffer.from(this.clientIdentity), clientPayload: Buffer.from(this.clientPayloadBytes) };
    }
    get peerIdentityKey() {
        return this.clientIdentity === undefined ? undefined : Buffer.from(this.clientIdentity);
    }
    transport() {
        this.requireStage('finished', 'transport');
        this.stage = 'transport-taken';
        return this.core.finishTransport(false);
    }
}
exports.NoiseResponder = NoiseResponder;
//# sourceMappingURL=noise.js.map